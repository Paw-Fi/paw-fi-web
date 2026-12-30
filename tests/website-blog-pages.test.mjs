// Every article page carried the full text of all articles (995 kB of HTML for
// one article), only to show three related cards, and asked Reddit first.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createServer } from "vite";

const root = new URL("../", import.meta.url);
let server;
let library;
let reddit;

before(async () => {
  server = await createServer({
    configFile: false,
    // Its own cache: sharing node_modules/.vite breaks a running `vite dev`.
    cacheDir: "node_modules/.vite-tests",
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("src", root)),
        "@assets": fileURLToPath(new URL("src/assets", root)),
      },
    },
    server: { middlewareMode: true },
    appType: "custom",
  });
  library = await server.ssrLoadModule("/src/lib/static-blogs.ts");
  reddit = await server.ssrLoadModule("/src/services/reddit-blog-service.ts");
});
after(() => server.close());

/** The options a route file passes to the router. */
function route(path, redditAnswers) {
  const compiled = ts.transpileModule(
    readFileSync(new URL(path, root), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.React,
      },
    },
  ).outputText;
  const exports = {};
  const modules = {
    "@tanstack/react-router": {
      createFileRoute: () => (options) => options,
      lazyRouteComponent: () => null,
      notFound: () => ({ isNotFound: true }),
    },
    react: { lazy: () => null },
    "@/lib/static-blogs": library,
    "@/services/reddit-blog-service": {
      ...reddit,
      fetchSubredditBlogs: redditAnswers,
      fetchSubredditBlogBySlug: async () => null,
    },
  };
  runInNewContext(compiled, {
    exports,
    require: (name) => modules[name] ?? {},
    Response,
  });
  return exports.Route;
}

const noReddit = async () => assert.fail("Reddit was asked");
const article = (blogId, redditAnswers = noReddit) =>
  route("src/routes/blogs/$blogId.tsx", redditAnswers).loader({
    params: { blogId },
  });

test("an article page carries its own text and three cards, without asking Reddit", async () => {
  const all = await library.loadStaticBlogs();
  assert.ok(all.length > 50);
  for (const blog of all) {
    const data = await article(blog.slug);
    assert.equal(data.blog, blog);

    // The same cards the page picked from all articles before.
    const tagIds = blog.tags?.map((tag) => tag.id) || [];
    const related = all
      .filter(
        (candidate) =>
          candidate.id !== blog.id &&
          candidate.tags?.some((tag) => tagIds.includes(tag.id)),
      )
      .slice(0, 3);
    assert.deepEqual(
      data.relatedBlogs.map((card) => [
        card.id,
        card.slug,
        card.title,
        card.excerpt,
        card.coverImage,
      ]),
      related.map((card) => [
        card.id,
        card.slug,
        card.title,
        card.excerpt,
        card.coverImage,
      ]),
    );
    assert.ok(
      JSON.stringify(data.relatedBlogs).length < 6_000,
      `${blog.slug} carries more than its cards`,
    );
  }
});

test("the list of articles does not carry their texts", async () => {
  const all = await library.loadStaticBlogs();
  const { blogs } = await route("src/routes/blogs/index.tsx").loader();
  assert.deepEqual(
    blogs.map((blog) => blog.slug),
    all.map((blog) => blog.slug),
  );
  assert.ok(blogs.every((blog) => !("content" in blog) && blog.excerpt));
  assert.ok(JSON.stringify(blogs).length < JSON.stringify(all).length / 5);
});

test("an article from Reddit still comes from Reddit", async () => {
  const post = {
    id: "reddit-1",
    slug: "reddit-1-hello",
    title: "Hello",
    content: "text",
    tags: [{ id: "subreddit" }],
    seo: {},
  };
  const other = { ...post, id: "reddit-2", slug: "reddit-2-again" };
  const data = await article(post.slug, async () => [post, other]);
  assert.equal(data.blog, post);
  assert.deepEqual(
    data.relatedBlogs.map((card) => card.slug),
    [other.slug],
  );

  // Reddit away or unknown article: "not found", as before.
  const away = async () => {
    throw new Error("403");
  };
  for (const answers of [away, async () => []]) {
    await assert.rejects(article(post.slug, answers), { isNotFound: true });
  }
  await assert.rejects(article("no-such-article"), { isNotFound: true });
  await assert.rejects(article("$blogId"), { isNotFound: true });
});
