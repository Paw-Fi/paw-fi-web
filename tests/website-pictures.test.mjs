// The website sent its originals: 2 MB for the cover of an article, 755 kB for
// a portrait of 48 pixels, eight recordings (9 MB) for a phone of which one is
// visible. Pages show copies in a fitting size and load them when needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import { createServer } from "vite";
import { translations } from "./support/i18n.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
let server;

/** The texts of the pages do not matter here. */
const plainTexts = {
  name: "plain-texts",
  enforce: "pre",
  resolveId: (id) => (id.includes("/src/i18n/") ? "\0plain-texts" : undefined),
  load: (id) =>
    id === "\0plain-texts"
      ? `import { createElement } from "react";
         export const useT = () => (key) => key;
         export const useLocalized = (data) => data;
         export const LocalizedAnchor = (props) => createElement("a", props);`
      : undefined,
};

before(async () => {
  server = await createServer({
    root,
    configFile: false,
    cacheDir: "node_modules/.vite-tests",
    plugins: [plainTexts],
    esbuild: { jsx: "automatic" },
    resolve: {
      alias: { "@": `${root}src`, "@assets": `${root}src/assets` },
    },
    server: { middlewareMode: true },
    appType: "custom",
  });
});
after(() => server.close());

const tags = (html, name) => html.match(new RegExp(`<${name}\\b[^>]*>`, "g"));
const fileOf = (address) =>
  root +
  (address.startsWith("/src/")
    ? decodeURI(address.slice(1))
    : `public${decodeURI(address)}`);

test("the copies belong to the pictures of today", () => {
  execFileSync(
    process.execPath,
    ["scripts/make-picture-copies.mjs", "--check"],
    { cwd: root, stdio: "inherit" },
  );
});

test("every article has a small cover and a small portrait", async () => {
  const { loadStaticBlogs, summarizeBlog } = await server.ssrLoadModule(
    "/src/lib/static-blogs.ts",
  );
  for (const blog of await loadStaticBlogs()) {
    if (blog.coverImage.startsWith("/")) {
      const copies = blog.coverSrcSet
        .split(", ")
        .map((copy) => copy.split(" "));
      assert.deepEqual(
        copies.slice(0, 2).map(([, width]) => width),
        ["800w", "1200w"],
        blog.slug,
      );
      for (const [address] of copies) {
        assert.ok(statSync(fileOf(address)).size < 200_000, address);
      }
      // Cards need them too.
      assert.equal(summarizeBlog(blog).coverSrcSet, blog.coverSrcSet);
    }
    if (blog.author.avatar.startsWith("/")) {
      assert.ok(statSync(fileOf(blog.author.avatarSmall)).size < 20_000);
    }
  }
});

test("a picture inside a text loads late, keeps its size and has copies", async () => {
  const { Markdown } = await server.ssrLoadModule(
    "/src/components/ui/markdown.tsx",
  );
  const { pictureCopies } = await server.ssrLoadModule(
    "/src/data/picture-copies.generated.ts",
  );
  const show = (content) =>
    tags(renderToStaticMarkup(createElement(Markdown, { content })), "img")[0];

  const address = "/help/whatsapp-telegram/03.png";
  const { width, height } = await sharp(fileOf(address)).metadata();
  const image = show(`![Receipts](${address})`);
  assert.match(image, /loading="lazy"/);
  assert.match(image, new RegExp(`src="${address}"`));
  assert.match(image, new RegExp(`width="${width}" height="${height}"`));
  assert.match(image, /srcSet="[^"]+\.webp \d+w/);

  // Named with its full address, and with a space in the name.
  assert.match(
    show('<img src="https://www.moneko.io/blogs/settings.png" alt="" />'),
    /srcSet="[^"]+blogs-settings-/,
  );
  assert.match(
    show("![](</help/split-expenses/02 Shared Balance.png>)"),
    /srcSet="[^"]+shared-balance-/,
  );
  // Somebody else's picture stays as it is.
  assert.doesNotMatch(show("![](https://example.com/a.png)"), /srcSet|width/);

  // No help text names a heavy picture without copies.
  const texts = JSON.stringify(translations);
  const named = new Set(texts.match(/\/help\/[^")\\>]+\.(png|jpe?g)/g));
  assert.ok(named.size > 20);
  for (const name of named) {
    if (!existsSync(fileOf(name)) || statSync(fileOf(name)).size < 60_000) {
      continue;
    }
    assert.ok(pictureCopies[encodeURI(decodeURI(name))], `${name} has none`);
  }
});

test("the row of phones loads nothing before the visitor gets near", async () => {
  const { MobileAppPreviewCarousel } = await server.ssrLoadModule(
    "/src/components/shared/mobile-app-preview-carousel.tsx",
  );
  const html = renderToStaticMarkup(createElement(MobileAppPreviewCarousel));
  const videos = tags(html, "video");
  assert.equal(videos.length, 8);
  for (const video of videos) {
    assert.match(video, /preload="none"/);
    assert.doesNotMatch(video, /poster=|autoplay/i);
  }
  const pictures = tags(html, "img").filter((tag) => tag.includes("mockups"));
  assert.equal(pictures.length, 8);
  for (const picture of pictures) assert.match(picture, /loading="lazy"/);
});
