// A deployment replaces the files under /assets. A copy of a page in the CDN
// or the browser still names the old ones, and the page then stayed broken
// until that copy ran out. It now opens the current version by itself, once.
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { createElement } from "react";
import { renderToPipeableStream } from "react-dom/server";
import { Writable } from "node:stream";
import ts from "typescript";
import { createServer } from "vite";

import { FRESH_PAGE_PARAM, freshPageScript } from "../src/lib/fresh-page.ts";

const root = new URL("../", import.meta.url);
const site = "https://moneko.io";
const oldVersion = "/assets/index-old.js";
const newPage = '<link rel="modulepreload" href="/assets/index-new.js"/>';
const samePage = `<link rel="modulepreload" href="${oldVersion}"/>`;

/** A browser that shows a page of the old version. */
function openPage(
  address,
  { answer = newPage, styleSheetFailed = false } = {},
) {
  const listeners = {};
  const asked = [];
  const opened = [];
  const location = {
    href: `${site}${address}`,
    origin: site,
    reload: () => opened.push(location.href),
    // Like a browser: the same address with an anchor only scrolls.
    replace: (url) =>
      (url === location.href && url.includes("#")) || opened.push(url),
  };
  let now = 1_000_000;
  class History {
    replaceState(_state, _title, url) {
      location.href = String(url);
    }
  }
  const history = new History();
  // The router's own version of it; the script must not call this one.
  history.replaceState = () => assert.fail("the router heard of the change");
  runInNewContext(freshPageScript, {
    location,
    history,
    History,
    URL,
    Date: { now: () => now },
    document: {
      querySelector: () => ({ getAttribute: () => oldVersion }),
      querySelectorAll: () => [
        {
          href: `${site}/assets/main-old.css`,
          sheet: styleSheetFailed ? null : {},
        },
      ],
    },
    addEventListener: (type, listener) => (listeners[type] = listener),
    fetch: async (url, options) => {
      asked.push({ url, options });
      if (answer instanceof Error) throw answer;
      return { ok: true, text: async () => answer };
    },
  });
  const settle = () => new Promise((done) => setImmediate(done));
  return {
    location,
    asked,
    opened,
    settle,
    later: (ms) => (now += ms),
    answerWith: (next) => (answer = next),
    async chunkFails() {
      listeners["vite:preloadError"]({});
      await settle();
    },
    async fileFails(target) {
      listeners.error({ target });
      await settle();
    },
    async promiseFails(reason) {
      listeners.unhandledrejection({ reason });
      await settle();
    },
  };
}

test("a missing part of an old page opens the current version once", async () => {
  const page = openPage("/pricing?plan=plus#compare");
  await page.chunkFails();
  await page.chunkFails();

  assert.equal(page.asked.length, 1);
  assert.equal(page.asked[0].options.cache, "no-store");
  assert.deepEqual(page.opened, [
    `${site}/pricing?plan=plus&${FRESH_PAGE_PARAM}=1000000#compare`,
  ]);
  // The router's own reload of a page would take the same way.
  assert.equal(page.location.href, page.opened[0]);
});

test("whoever clicked on in the meantime gets the page they chose", async () => {
  const page = openPage("/pricing");
  const failed = page.chunkFails();
  page.location.href = `${site}/blogs`;
  await failed;
  assert.deepEqual(page.opened, [`${site}/blogs?${FRESH_PAGE_PARAM}=1000000`]);
});

test("the reopened page shows its normal address and does not go in circles", async () => {
  const page = openPage(`/pricing?plan=plus&${FRESH_PAGE_PARAM}=1#compare`);
  assert.equal(page.location.href, `${site}/pricing?plan=plus#compare`);
  await page.chunkFails();
  assert.equal(page.asked.length, 0);

  // Another deployment later in the same visit counts again.
  page.later(60_000);
  await page.chunkFails();
  assert.equal(page.opened.length, 1);
});

test("a blocked file or a lost connection reloads nothing", async () => {
  for (const answer of [samePage, new Error("offline")]) {
    const page = openPage("/blogs", { answer });
    await page.chunkFails();
    assert.deepEqual(page.opened, []);
    assert.equal(page.location.href, `${site}/blogs`);
  }
});

test("a check without a connection does not stand in the way of the next one", async () => {
  const page = openPage("/blogs", { answer: new Error("offline") });
  await page.chunkFails();
  page.answerWith(newPage);
  await page.chunkFails();
  assert.equal(page.opened.length, 1);
});

test("without the file of its moving background a page shows the still one", async (t) => {
  const missing = "Failed to fetch dynamically imported module";
  const server = await createServer({
    root: realpathSync(fileURLToPath(root)),
    configFile: false,
    cacheDir: "node_modules/.vite-tests",
    esbuild: { jsx: "automatic" },
    resolve: {
      alias: { "@": `${realpathSync(fileURLToPath(root))}/src` },
    },
    plugins: [
      {
        name: "missing-background",
        enforce: "pre",
        load(id) {
          if (id.includes("background-beams"))
            return `throw new TypeError(${JSON.stringify(missing)});`;
          // A computer that shows the moving background.
          if (id.includes("use-reduced-visual-effects"))
            return "export const useReducedVisualEffects = () => false;";
        },
      },
    ],
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  t.after(() => server.close());
  const { default: AmbientHalo } = await server.ssrLoadModule(
    "/src/components/ui/ambient-halo.tsx",
  );
  const errors = [];
  let html = "";
  await new Promise((done, failed) => {
    const stream = renderToPipeableStream(createElement(AmbientHalo), {
      onError: (error) => errors.push(error.message),
      onShellError: failed,
      onAllReady: () =>
        stream.pipe(
          new Writable({
            write: (chunk, _encoding, next) => ((html += chunk), next()),
            final: (next) => (next(), done()),
          }),
        ),
    });
  });
  assert.deepEqual(errors, []);
  assert.match(html, /radial-gradient/);
});

test("missing scripts and style sheets of the page itself count, others do not", async () => {
  const own = [
    { tagName: "LINK", href: `${site}/assets/index-old.js`, as: "" },
    { tagName: "SCRIPT", src: `${site}/assets/index-old.js` },
  ];
  for (const target of own) {
    const page = openPage("/");
    await page.fileFails(target);
    assert.equal(page.opened.length, 1);
  }

  const others = [
    { tagName: "LINK", href: `${site}/assets/cover-old.png`, as: "image" },
    { tagName: "IMG", src: `${site}/assets/cover-old.png` },
    { tagName: "SCRIPT", src: "https://www.googletagmanager.com/gtag/js" },
    undefined, // an error thrown by a script, not a file
  ];
  const page = openPage("/");
  for (const target of others) await page.fileFails(target);
  assert.equal(page.asked.length, 0);

  const unstyled = openPage("/", { styleSheetFailed: true });
  await unstyled.settle();
  assert.equal(unstyled.opened.length, 1);
});

test("a page that cannot start counts even if the file's own event came too early", async () => {
  // Behind a slow style sheet the script hears of the missing file only here.
  for (const message of [
    `Failed to fetch dynamically imported module: ${site}/assets/index-old.js`,
    `error loading dynamically imported module: ${site}/assets/index-old.js`,
    "Importing a module script failed.",
  ]) {
    const page = openPage("/");
    await page.promiseFails(new TypeError(message));
    assert.equal(page.opened.length, 1, message);
  }

  const page = openPage("/");
  for (const reason of [new TypeError("Failed to fetch"), "closed", undefined])
    await page.promiseFails(reason);
  assert.equal(page.asked.length, 0);
});

test("the script is part of every page and Rocket Loader leaves it alone", () => {
  const page = readFileSync(new URL("src/routes/__root.tsx", root), "utf8");
  assert.match(
    page,
    /<head>[^]*?data-cfasync="false"\s+dangerouslySetInnerHTML=\{\{ __html: freshPageScript \}\}/,
  );
});

/** The website's request middleware, run without the router behind it. */
async function answerTo(path) {
  const compiled = ts.transpileModule(
    readFileSync(new URL("src/start.ts", root), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } },
  ).outputText;
  const exports = {};
  const modules = {
    "@tanstack/react-start": {
      createMiddleware: () => ({ server: (run) => run }),
      createStart: (options) => options(),
    },
    "@/i18n/request": { resolveLocaleRedirect: () => null },
    "@/i18n/store": { publishedLocales: () => ["en"] },
  };
  runInNewContext(compiled, {
    exports,
    require: (name) => modules[name],
    Response,
    URL,
  });
  const request = new Request(`${site}${path}`);
  for (const run of exports.startInstance.requestMiddleware) {
    let passedOn = false;
    const answer = await run({ request, next: () => (passedOn = true) });
    if (!passedOn) return answer;
  }
  return "the page";
}

test("a file of another version is answered without a page and never remembered", async () => {
  const answer = await answerTo("/assets/index-old.js");
  assert.equal(answer.status, 404);
  assert.equal(answer.headers.get("cache-control"), "no-store");
  assert.equal(await answer.text(), "Not found");
  assert.equal(await answerTo("/pricing"), "the page");
});
