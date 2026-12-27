#!/usr/bin/env node

import fs from "fs";
import https from "https";
import path from "path";
import { fileURLToPath } from "url";
import { createServer } from "vite";
import { computeCoverage, groupByNamespace } from "../src/i18n/coverage.mjs";
import { loadTranslationCatalog } from "../src/i18n/catalog.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SITEMAP_URL =
  "https://pbopcsmrcykdzbilpilf.supabase.co/functions/v1/sitemap-generator/sitemap.xml";
const OUTPUT_PATH = path.join(__dirname, "..", "public", "sitemap.xml");
const GEO_DATA_PATH = path.join(
  __dirname,
  "..",
  "src",
  "data",
  "landing-pages",
  "geo-pages.json",
);
const BUDGETING_APP_VARIANTS_PATH = path.join(
  __dirname,
  "..",
  "src",
  "data",
  "home",
  "passive-income-variants.json",
);
const FEATURE_PAGES_PATH = path.join(
  __dirname,
  "..",
  "src",
  "data",
  "features",
  "feature-pages.json",
);
const HELP_ARTICLES_INDEX_PATH = path.join(
  __dirname,
  "..",
  "src",
  "data",
  "help-articles",
  "articles",
  "index.ts",
);

async function updateSitemap() {
  try {
    console.log("🚀 Starting sitemap update process...");

    // Language entries are regenerated from the translations on every run.
    const baseXml = stripLanguageAlternates(
      await loadBaseSitemap(process.argv.includes("--local")),
    );
    const budgetingAppVariants = loadBudgetingAppVariants();

    const sitemapWithGeoPages = mergeGeoLandingPages(baseXml, loadGeoPages());

    const sitemapWithBudgetingVariants = mergeBudgetingAppVariants(
      sitemapWithGeoPages,
      budgetingAppVariants,
    );
    const sitemapWithHelpArticles = mergeRegisteredPages(
      sitemapWithBudgetingVariants,
      loadRegisteredHelpArticlePages(),
    );
    const sitemapWithBlogs = mergeRegisteredPages(
      sitemapWithHelpArticles,
      await loadPublishedBlogPages(),
    );

    const cleanedSitemap = filterNonPublicUrls(sitemapWithBlogs, budgetingAppVariants);

    const englishSitemap = dedupeSitemapUrls(
      mergeFixedPublicUrls(cleanedSitemap),
    );
    const finalSitemap = addLanguageAlternates(
      englishSitemap,
      await loadSitemapLocales(),
    );

    writeSitemap(OUTPUT_PATH, finalSitemap);

    const urlMatches = finalSitemap.match(/<url>/g);
    const urlCount = urlMatches ? urlMatches.length : 0;

    console.log(`🎉 Sitemap update completed successfully!`);
    console.log(`📊 Updated ${urlCount} URLs in sitemap.xml`);
  } catch (error) {
    console.error("❌ Sitemap update failed:", error.message);

    process.exitCode = 1;
  }
}

const XHTML_NAMESPACE = 'xmlns:xhtml="http://www.w3.org/1999/xhtml"';
// Every prefix the site can serve, so stale entries are removed too.
const LANGUAGE_PATH =
  /^https:\/\/moneko\.io\/(de|es|fr|it|ja|ko|nl|ur|ru|th|uk|zh|zh-tw|vi)(\/|$)/;

function stripLanguageAlternates(xmlContent) {
  return xmlContent
    .replace(/<url>[\s\S]*?<\/url>\s*/g, (block) =>
      LANGUAGE_PATH.test(block.match(/<loc>(.*?)<\/loc>/)?.[1] ?? "")
        ? ""
        : block,
    )
    .replace(/\n[ \t]*<xhtml:link [^>]*\/>/g, "")
    .replace(` ${XHTML_NAMESPACE}`, "");
}

/**
 * Languages to advertise: only fully translated ones, so no sitemap entry ever
 * points at a page that declares the English URL as canonical.
 */
async function loadSitemapLocales() {
  const root = path.resolve(__dirname, "..");
  const vite = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, ws: false, watch: null },
    // Only one module is read; do not scan the project for dependencies.
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { LOCALES, isUnlocalizedPath, localizePath } =
      await vite.ssrLoadModule("/src/i18n/locales.ts");
    const translations = loadTranslationCatalog(
      path.join(root, "src/i18n/translations"),
      LOCALES.map(({ code }) => code),
    );
    const coverage = computeCoverage(
      translations,
      LOCALES.map(({ code }) => code),
    );
    const namespaceCount = groupByNamespace(translations).size;
    return {
      isUnlocalizedPath,
      localizePath,
      locales: LOCALES.filter(
        ({ code }) =>
          code === "en" || coverage[code].length === namespaceCount,
      ),
    };
  } finally {
    await vite.close();
  }
}

export function addLanguageAlternates(
  xmlContent,
  { locales, localizePath, isUnlocalizedPath },
) {
  if (locales.length < 2) return xmlContent;

  return xmlContent
    .replace("<urlset", `<urlset ${XHTML_NAMESPACE}`)
    .replace(/<url>[\s\S]*?<\/url>/g, (block) => {
      const location = block.match(/<loc>(.*?)<\/loc>/)?.[1];
      if (!location) return block;
      const pathname = new URL(location).pathname;
      // Blog posts are not translated, so they have one language only.
      if (isUnlocalizedPath(pathname) || /^\/blogs\/./.test(pathname)) {
        return block;
      }
      const urlFor = (code) =>
        `https://moneko.io${localizePath(pathname, code)}`;
      const alternates = [
        ...locales.map(({ code, hreflang }) => [hreflang, urlFor(code)]),
        ["x-default", urlFor("en")],
      ]
        .map(
          ([hreflang, href]) =>
            `\n    <xhtml:link rel="alternate" hreflang="${hreflang}" href="${href}"/>`,
        )
        .join("");
      // Each language is listed as its own page with the full set of links.
      return locales
        .map(({ code }) =>
          block.replace(
            `<loc>${location}</loc>`,
            `<loc>${urlFor(code)}</loc>${alternates}`,
          ),
        )
        .join("\n");
    });
}

function loadRegisteredHelpArticlePages() {
  const source = fs.readFileSync(HELP_ARTICLES_INDEX_PATH, "utf8");
  const importedArticles = new Map(
    [...source.matchAll(/import \{ (\w+) \} from "\.\/(.+)";/g)].map(
      ([, identifier, folder]) => [identifier, folder],
    ),
  );
  const registeredIdentifiers = [...source.matchAll(/^  (\w+),$/gm)].map(
    ([, identifier]) => identifier,
  );

  return registeredIdentifiers
    .map((identifier) => importedArticles.get(identifier))
    .filter(Boolean)
    .map((folder) => {
      const articlePath = path.join(
        path.dirname(HELP_ARTICLES_INDEX_PATH),
        folder,
        "index.ts",
      );
      const articleSource = fs.readFileSync(articlePath, "utf8");
      const slug = articleSource.match(/slug:\s*"([^"]+)"/)?.[1];

      if (!slug) {
        throw new Error(`Help article ${folder} does not define a slug`);
      }

      return { slug: `help/${slug}`, changefreq: "monthly", priority: "0.7" };
    });
}

async function loadPublishedBlogPages() {
  const root = path.resolve(__dirname, "..");
  const src = path.join(root, "src");
  const vite = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, ws: false, watch: null },
    resolve: { alias: { "@": src, "@assets": path.join(src, "assets") } },
  });
  try {
    const { loadStaticBlogs } = await vite.ssrLoadModule("/src/lib/static-blogs.ts");
    return (await loadStaticBlogs()).map(({ slug, publishedAt }) => ({
      slug: `blogs/${slug}`,
      lastmod: publishedAt?.slice(0, 10),
      changefreq: "monthly",
      priority: "0.7",
    }));
  } finally {
    await vite.close();
  }
}

function mergeRegisteredPages(xmlContent, pages) {
  const existingUrls = new Set(
    [...xmlContent.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) =>
      normalizeSitemapUrl(match[1]),
    ),
  );
  const entries = pages
    .map((page) => ({ page, url: `https://moneko.io/${page.slug}` }))
    .filter((item) => !existingUrls.has(item.url))
    .map((item) => buildUrlEntry(item.url, item.page));

  if (entries.length === 0) return xmlContent;

  console.log(
    `➕ Adding ${entries.length} URLs from the published content registry`,
  );
  return xmlContent.replace("</urlset>", `${entries.join("\n")}</urlset>`);
}

async function loadBaseSitemap(localOnly) {
  const localXml = fs.existsSync(OUTPUT_PATH)
    ? fs.readFileSync(OUTPUT_PATH, "utf8")
    : null;

  if (localXml) {
    validateXML(localXml);
  }
  if (localOnly) {
    if (!localXml) throw new Error("Local sitemap not found");
    return localXml;
  }

  try {
    const remoteXml = await fetchXML(SITEMAP_URL);
    validateXML(remoteXml);

    if (localXml) {
      const entries = [...remoteXml.matchAll(/<url>[\s\S]*?<\/url>/g)];
      return localXml.replace("</urlset>", `${entries.map(([entry]) => entry).join("\n")}\n</urlset>`);
    }

    console.log("✅ Using remote sitemap as base");
    return remoteXml;
  } catch (error) {
    console.log(
      `⚠️ Remote sitemap unavailable, falling back to local file: ${error.message}`,
    );

    if (!localXml) {
      throw new Error("Local sitemap fallback not found");
    }

    console.log("✅ Using local sitemap as base");
    return localXml;
  }
}

function fetchXML(url) {
  return new Promise((resolve, reject) => {
    console.log(`🌐 Fetching sitemap from: ${url}`);

    const request = https.get(url, (response) => {
      let data = "";

      if (response.statusCode !== 200) {
        reject(
          new Error(`HTTP ${response.statusCode}: ${response.statusMessage}`),
        );
        return;
      }

      response.on("data", (chunk) => {
        data += chunk;
      });

      response.on("end", () => {
        console.log(`✅ Successfully fetched ${data.length} characters`);
        resolve(data);
      });
    });

    request.on("error", (error) => {
      reject(new Error(`Request failed: ${error.message}`));
    });

    request.setTimeout(10000, () => {
      request.destroy();
      reject(new Error("Request timeout after 10 seconds"));
    });
  });
}

function validateXML(content) {
  if (!content.includes("<urlset") || !content.includes("</urlset>")) {
    throw new Error("Invalid XML: Missing urlset tags");
  }

  if (
    !content.includes('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"')
  ) {
    throw new Error("Invalid XML: Missing sitemap namespace");
  }

  return true;
}

function writeSitemap(filePath, content) {
  if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === content) return;

  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, content, "utf8");
    fs.renameSync(temporaryPath, filePath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
  console.log("✅ Successfully updated sitemap.xml");
}

function loadGeoPages() {
  const raw = fs.readFileSync(GEO_DATA_PATH, "utf8");
  const parsed = JSON.parse(raw);

  return Object.values(parsed)
    .filter(
      (page) =>
        page.slug && page.slug !== "main" && page.slug !== "best-budgeting-app",
    )
    .map((page) => ({
      slug: page.slug,
      // Only emit <lastmod> when we have a specific, intentional value.
      lastmod: page.sitemapLastmod ?? undefined,
      changefreq: page.sitemapChangefreq ?? "weekly",
      priority: page.sitemapPriority ?? "0.9",
    }));
}

function loadBudgetingAppVariants() {
  const raw = fs.readFileSync(BUDGETING_APP_VARIANTS_PATH, "utf8");
  const parsed = JSON.parse(raw);

  // Not listed: the retired URL that redirects, and any variant that names
  // another canonical page.
  return Object.keys(parsed)
    .filter(
      (slug) =>
        slug &&
        slug !== "best-budgeting-app-2026" &&
        !parsed[slug].canonical,
    )
    .map((slug) => ({
      slug,
      changefreq: "weekly",
      priority: "0.9",
    }));
}

function mergeGeoLandingPages(xmlContent, geoPages) {
  const existingUrls = new Set(
    [...xmlContent.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]),
  );

  const geoEntries = geoPages
    .map((page) => ({
      page,
      url: `https://moneko.io/${page.slug}`,
    }))
    .filter((item) => !existingUrls.has(item.url))
    .map((item) => buildUrlEntry(item.url, item.page));

  if (geoEntries.length === 0) {
    console.log("ℹ️ No new GEO landing-page URLs to append");
    return xmlContent;
  }

  console.log(
    `➕ Adding ${geoEntries.length} GEO landing-page URLs from shared data`,
  );
  return xmlContent.replace("</urlset>", `${geoEntries.join("\n")}</urlset>`);
}

function mergeBudgetingAppVariants(xmlContent, variants) {
  const existingUrls = new Set(
    [...xmlContent.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]),
  );

  const entries = variants
    .map((page) => ({
      page,
      url: `https://moneko.io/budgeting-app/${page.slug}`,
    }))
    .filter((item) => !existingUrls.has(item.url))
    .map((item) => buildUrlEntry(item.url, item.page));

  if (entries.length === 0) {
    console.log("ℹ️ No new budgeting-app variant URLs to append");
    return xmlContent;
  }

  console.log(`➕ Adding ${entries.length} budgeting-app variant URLs`);
  return xmlContent.replace("</urlset>", `${entries.join("\n")}</urlset>`);
}

function mergeFixedPublicUrls(xmlContent) {
  const existingUrls = new Set(
    [...xmlContent.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) =>
      normalizeSitemapUrl(match[1]),
    ),
  );

  const featurePages = JSON.parse(fs.readFileSync(FEATURE_PAGES_PATH, "utf8"));
  const fixedPages = [
    ...["features", ...Object.keys(featurePages.pages).map((slug) => `features/${slug}`)].map(
      (pathname) => ({
        url: `https://moneko.io/${pathname}`,
        page: { lastmod: "2026-12-24", changefreq: "monthly", priority: "0.8" },
      }),
    ),
    {
      url: "https://moneko.io/solutions",
      page: {
        changefreq: "weekly",
        priority: "0.9",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-individuals",
      page: {
        changefreq: "weekly",
        priority: "0.9",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples",
      page: {
        changefreq: "weekly",
        priority: "0.9",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-individuals/how-to-start-budgeting",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-individuals/financial-goals-for-individuals",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-individuals/the-50-30-20-budget-rule",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-individuals/zero-based-budgeting",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-individuals/how-to-track-expenses",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-individuals/how-to-stop-overspending",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-individuals/building-an-emergency-fund",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-individuals/how-to-create-a-monthly-budget",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples/how-to-split-bills-fairly",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples/joint-vs-separate-bank-accounts",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples/financial-goals-for-couples",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples/wedding-budget-guide",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples/shared-credit-cards",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples/moving-in-together",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples/budgeting-after-having-a-baby",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples/saving-for-your-childrens-education",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples/building-an-emergency-fund",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/solutions/budgeting-for-couples/household-expenses",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/guides",
      page: {
        changefreq: "weekly",
        priority: "0.8",
      },
    },
    {
      url: "https://moneko.io/referral",
      page: {
        changefreq: "weekly",
        priority: "0.7",
      },
    },
    ...[
      "best-apps-for-couples-to-manage-money-in-2026",
      "best-bill-splitting-apps-in-2026",
      "best-budget-apps-for-adhd-in-2026",
      "best-budget-apps-for-freelancers-in-2026",
      "best-free-budget-apps-in-2026",
      "moneko-vs-goodbudget-2026",
      "moneko-vs-honeydue-2026",
      "moneko-vs-splid-2026",
      "moneko-vs-splitwise-2026",
      "moneko-vs-ynab-2026",
      "7-best-free-ynab-alternatives-2026",
      "8-best-free-bill-splitting-apps-android-2026",
      "8-best-household-budget-apps-2026-couples-families",
      "how-to-automatically-log-apple-pay-transactions-iphone-shortcuts",
      "how-to-automatically-track-expenses-from-email-receipts-2026",
      "how-to-automatically-track-expenses-android-without-bank-sync",
      "how-to-budget-as-couple-separate-bank-accounts",
      "telegram-expense-tracker-best-bots-apps-2026",
      "what-is-rollover-budget-how-to-carry-leftover-money-next-month",
      "whatsapp-expense-tracker-easiest-way-track-spending-2026",
    ].map((slug) => ({
      url: `https://moneko.io/blogs/${slug}`,
      page: {
        lastmod: "2026-09-09",
        changefreq: "weekly",
        priority: "0.8",
      },
    })),
  ];

  const entries = fixedPages
    .filter((item) => !existingUrls.has(normalizeSitemapUrl(item.url)))
    .map((item) => buildUrlEntry(item.url, item.page));

  if (entries.length === 0) return xmlContent;

  console.log(`➕ Adding ${entries.length} fixed public URLs`);
  return xmlContent.replace("</urlset>", `${entries.join("\n")}</urlset>`);
}

function normalizeSitemapUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);

    if (url.pathname.length > 1) {
      url.pathname = url.pathname.replace(/\/+$/, "");
    }

    return url.toString();
  } catch {
    return rawUrl;
  }
}

function buildUrlEntry(url, page) {
  const lines = ["  <url>", `    <loc>${url}</loc>`];

  if (page.lastmod) {
    lines.push(`    <lastmod>${page.lastmod}</lastmod>`);
  }

  lines.push(
    `    <changefreq>${page.changefreq}</changefreq>`,
    `    <priority>${page.priority}</priority>`,
    "  </url>",
  );

  return lines.join("\n");
}

function filterNonPublicUrls(xmlContent, budgetingAppVariants) {
  const registeredBudgetingPaths = new Set(
    budgetingAppVariants.map(({ slug }) => `/budgeting-app/${slug}`),
  );
  const nonPublicPathPatterns = [
    /^\/dashboard(?:\/|$)/,
    /^\/auth(?:\/|$)/,
    /^\/login(?:\/|$)/,
    /^\/register(?:\/|$)/,
    /^\/reset-password(?:\/|$)/,
    /^\/forgot-password(?:\/|$)/,
    /^\/checkout(?:\/|$)/,
    /^\/payment-status(?:\/|$)/,
    /^\/billing(?:\/|$)/,
    /^\/unsubscribe(?:\/|$)/,
    /^\/promo(?:\/|$)/,
    /^\/onboarding(?:\/|$)/,
    /^\/invites(?:\/|$)/,
    /^\/referral\/.+/,
    /^\/creator(?:\/|$)/,
    /^\/plaid(?:\/|$)/,
    /^\/oauth(?:\/|$)/,
    /^\/verify-telegram(?:\/|$)/,
    /^\/verify-whatsapp(?:\/|$)/,
    /^\/avatar-customizer(?:\/|$)/,
    /^\/health(?:\/|$)/,
    /^\/test(?:\/|$)/,
    /^\/best-budgeting-app$/,
  ];

  const urlBlocks = [...xmlContent.matchAll(/<url>[\s\S]*?<\/url>/g)].map(
    (m) => m[0],
  );

  if (urlBlocks.length === 0) return xmlContent;

  const kept = [];
  let removed = 0;

  for (const block of urlBlocks) {
    const locMatch = block.match(/<loc>(.*?)<\/loc>/);

    if (!locMatch) {
      kept.push(block);
      continue;
    }

    try {
      const url = new URL(locMatch[1]);
      const pathname = url.pathname.replace(/\/+$/, "") || "/";
      const isUnregisteredVariant =
        /^\/budgeting-app\/[^/]+$/.test(pathname) &&
        !registeredBudgetingPaths.has(pathname);
      const isNonPublic =
        isUnregisteredVariant || nonPublicPathPatterns.some((re) => re.test(pathname));

      if (isNonPublic) {
        removed += 1;
      } else {
        const canonicalUrl = normalizeSitemapUrl(locMatch[1]);
        kept.push(block.replace(locMatch[0], `<loc>${canonicalUrl}</loc>`));
      }
    } catch {
      // If the URL is malformed, keep it rather than producing an invalid sitemap.
      kept.push(block);
    }
  }

  if (removed > 0) {
    console.log(`🧹 Removed ${removed} non-public URLs from sitemap`);
  }

  // Preserve the original <urlset ...> opening tag to keep namespaces intact.
  const openTagMatch = xmlContent.match(/<urlset[^>]*>/);
  const openTag = openTagMatch
    ? openTagMatch[0]
    : '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">';

  return `${xmlContent.split(openTag)[0]}${openTag}\n${kept.join("\n")}\n</urlset>`;
}

function dedupeSitemapUrls(xmlContent) {
  const urlBlocks = [...xmlContent.matchAll(/<url>[\s\S]*?<\/url>/g)].map(
    (match) => match[0],
  );
  const uniqueBlocks = new Map();

  for (const block of urlBlocks) {
    const location = block.match(/<loc>(.*?)<\/loc>/)?.[1];
    if (!location) continue;

    const existing = uniqueBlocks.get(location);
    const existingLastmod = existing?.match(/<lastmod>(.*?)<\/lastmod>/)?.[1];
    const candidateLastmod = block.match(/<lastmod>(.*?)<\/lastmod>/)?.[1];

    if (!existing || (candidateLastmod ?? "") > (existingLastmod ?? "")) {
      uniqueBlocks.set(location, block);
    }
  }

  const removed = urlBlocks.length - uniqueBlocks.size;
  if (removed > 0) {
    console.log(`🧹 Removed ${removed} duplicate sitemap URL(s)`);
  }

  const withoutUrls = xmlContent.replace(/<url>[\s\S]*?<\/url>\s*/g, "");
  return withoutUrls.replace(
    "</urlset>",
    `${[...uniqueBlocks.values()].join("\n")}\n</urlset>`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  updateSitemap();
}

export { updateSitemap };
