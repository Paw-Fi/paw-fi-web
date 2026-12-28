import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

async function startWebServer(t) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const server = spawn(
    process.execPath,
    ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", "0"],
    {
      cwd: root,
      env: { ...process.env, FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const closed = once(server, "close");
  t.after(async () => {
    server.kill();
    await closed;
  });
  let errors = "";
  server.stderr.setEncoding("utf8").on("data", (chunk) => {
    errors += chunk;
  });
  const output = createInterface({ input: server.stdout });
  for await (const line of output) {
    if (line.includes("Local:")) return line.split("Local:")[1].trim();
  }
  throw new Error(`The web server did not start:\n${errors}`);
}

test(
  "public indexing signals on the web server",
  { timeout: 60_000 },
  async (t) => {
    const origin = new URL(await startWebServer(t)).origin;

    const get = (path, redirect = "follow", headers = {}) =>
      fetch(`${origin}${path}`, {
        redirect,
        signal: AbortSignal.timeout(15_000),
        headers: {
          accept: "text/html",
          "user-agent": "Moneko indexing test crawler",
          ...headers,
        },
      });

    await t.test(
      "unknown content and malformed route templates return 404",
      async () => {
        for (const path of [
          "/blogs/$blogId",
          "/help/%24helpId",
          "/es/help/missing-indexing-test",
          "/resources/$resourceId",
          "/resources/missing-indexing-test",
          "/solutions/$categorySlug/",
          "/solutions/%24categorySlug/%24solutionSlug",
          "/solutions/budgeting-for-couples/missing-indexing-test",
          "/questions/%24questionSlug/questions/investing-during-recession",
          "/download/download",
        ]) {
          const response = await get(path);
          assert.equal(response.status, 404, path);
          await response.text();
        }
      },
    );

    await t.test(
      "historic help and team links reach the equivalent localized pages",
      async () => {
        const bankPath = "/help/is-bank-information-secure-after-syncing";
        for (const prefix of ["", "/es"]) {
          for (const [source, target] of [
            [
              "/help/bank-sync-security-moneko?source=test",
              `${bankPath}?source=test`,
            ],
            ["/team?source=test", "/about?source=test#team"],
          ]) {
            const response = await get(`${prefix}${source}`, "manual");
            assert.equal(response.status, 301);
            const destination = new URL(
              response.headers.get("location"),
              origin,
            );
            assert.equal(destination.href, `${origin}${prefix}${target}`);
            const page = await get(`${prefix}${target}`);
            assert.equal(page.status, 200);
            assert.match(await page.text(), /<h1\b/);
          }
        }
        const balanceGuide = await get(
          "/es/help/opening-balances-wallet-balance-reconciliation-moneko",
        );
        const html = await balanceGuide.text();
        assert.ok(html.includes(`href="/es${bankPath}"`));
        assert.ok(!html.includes("/help/bank-sync-security-moneko"));
      },
    );

    await t.test(
      "download canonicals stay query-free and questions link there directly",
      async () => {
        const response = await get("/it/questions/investing-during-recession");
        assert.equal(response.status, 200);
        const html = await response.text();
        assert.ok(html.includes('href="/it/download"'));
        assert.ok(!html.includes('href="/it/download?q='));
        const download = await get(
          "/it/download?q=Conviene%20investire%20durante%20una%20recessione%3F",
        );
        assert.equal(download.status, 200);
        const landingPage = await download.text();
        assert.ok(
          landingPage.includes(
            'rel="canonical" href="https://moneko.io/it/download"',
          ),
        );
        assert.match(landingPage, /<html\b[^>]*lang="it"/);
        assert.match(landingPage, /<h1\b[^>]*>Scarica\b/);
      },
    );

    await t.test(
      "existing public content preserves its canonical and localization",
      async () => {
        for (const path of [
          "/fr/solutions/budgeting-for-couples/wedding-budget-guide",
          "/fr/resources/liquify",
        ]) {
          const response = await get(path);
          assert.equal(response.status, 200);
          const html = await response.text();
          assert.ok(
            html.includes(`rel="canonical" href="https://moneko.io${path}"`),
          );
          assert.match(html, /<h1\b/);
        }
      },
    );

    await t.test("checkout stays usable and excluded from search", async () => {
      for (const prefix of ["", "/es"]) {
        const response = await get(
          `${prefix}/checkout?plan=lifetime&promo=SAVE20`,
        );
        assert.equal(response.status, 200);
        const html = await response.text();
        assert.match(html, /<meta name="robots" content="noindex, nofollow"/);
        assert.match(html, /<h1\b/);
      }
      const response = await get("/sitemap.xml");
      const sitemap = await response.text();
      for (const path of [
        "/about",
        "/es/help/is-bank-information-secure-after-syncing",
        "/it/download",
      ]) {
        assert.ok(sitemap.includes(`<loc>https://moneko.io${path}</loc>`));
      }
      assert.doesNotMatch(
        sitemap,
        /<loc>[^<]*(?:\/checkout|\/team|bank-sync-security-moneko|\$|%24)/,
      );
    });

    await t.test(
      "only the reported dashboard and login URLs are given crawl exceptions",
      async () => {
        const response = await get("/robots.txt");
        assert.equal(response.status, 200);
        const rules = (await response.text())
          .split("\n")
          .map((line) => line.trim())
          .filter((line) =>
            /^(Allow|Disallow): \/(dashboard|login)/.test(line),
          );
        assert.deepEqual(
          new Set(rules),
          new Set([
            "Allow: /dashboard/$",
            "Allow: /login$",
            "Disallow: /dashboard/",
            "Disallow: /login",
          ]),
        );

        const dashboardRedirect = await get("/dashboard/", "manual", {
          "user-agent": "Googlebot/2.1",
          "accept-language": "es",
        });
        assert.equal(dashboardRedirect.status, 308);
        assert.equal(
          new URL(dashboardRedirect.headers.get("location"), origin).href,
          `${origin}/dashboard`,
        );
        const dashboard = await get("/dashboard", "manual");
        assert.equal(dashboard.status, 200);
        assert.match(
          await dashboard.text(),
          /<meta name="robots" content="noindex, nofollow"/,
        );

        for (const [source, target] of [
          ["/dashboard/?source=test", "/dashboard?source=test"],
          ["/es/dashboard/", "/es/dashboard"],
        ]) {
          const otherRedirect = await get(source, "manual");
          assert.equal(otherRedirect.status, 307);
          assert.equal(
            new URL(otherRedirect.headers.get("location"), origin).href,
            `${origin}${target}`,
          );
        }

        const visitorHeaders = { cookie: "moneko_lang=es" };
        const visitorRedirect = await get(
          "/dashboard/",
          "manual",
          visitorHeaders,
        );
        assert.equal(visitorRedirect.status, 308);
        const visitor = await get("/dashboard", "follow", visitorHeaders);
        assert.equal(visitor.status, 200);
        assert.equal(visitor.url, `${origin}/es/dashboard`);
        await visitor.text();

        const login = await get("/login", "manual");
        assert.equal(login.status, 200);
        assert.match(
          await login.text(),
          /<meta name="robots" content="noindex, nofollow"/,
        );

        const sitemap = await get("/sitemap.xml");
        assert.doesNotMatch(
          await sitemap.text(),
          /<loc>https:\/\/moneko\.io\/(?:dashboard|login)(?:[<?/])/,
        );
      },
    );
  },
);
