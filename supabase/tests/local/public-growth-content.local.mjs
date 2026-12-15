import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, literal, ok, refused, sql, sqlJson } from "./edge-http.mjs";

// Public website endpoints: claim status, newsletter and SEO content. They
// run with the service role, so each check also reads the rows they write
// directly.
const syntheticEmail = (label) => `qa-${label}-${randomUUID()}@example.test`;

test("contracts: check-user-claim reads only the caller's early-access claim", { timeout: 60_000 }, async () => {
  const claimant = await actor();
  const other = await actor();

  assert.deepEqual(await ok(claimant, "check-user-claim", undefined, { method: "GET" }), { hasClaimed: false });
  // Claims are written by the retired Web early-access form; seed one directly.
  await sql(`insert into public.early_access_claims (email, user_id, first_name)
    values (${literal(claimant.email)}, ${literal(claimant.id)}, 'Synthetic')`);
  assert.deepEqual(await ok(claimant, "check-user-claim", undefined, { method: "GET" }), { hasClaimed: true });
  assert.deepEqual(await ok(other, "check-user-claim", undefined, { method: "GET" }), { hasClaimed: false },
    "another account's claim is never reported for the caller");

  assert.equal((await call(null, "check-user-claim", undefined, { method: "GET" })).status, 401);
  assert.equal((await call(claimant, "check-user-claim", {})).status, 405);
});

test("contracts: newsletter-subscription stores one lower-cased subscriber and updates consent on repeat", { timeout: 60_000 }, async () => {
  const email = syntheticEmail("news");
  const mixedCase = email.replace("qa-", "QA-").replace("example.test", "Example.TEST");
  const subscribers = () => sqlJson(`select email, marketing_consent, interests, first_name from public.newsletter_subscribers
    where lower(email) = lower(${literal(email)})`);

  // A 503 here is the Edge runtime failing to boot the worker, not the handler:
  // its `// @deno-types` esm.sh/v135 URL is missing from the committed deno.lock.
  const methodCheck = await call(null, "newsletter-subscription", undefined, { method: "GET" });
  assert.notEqual(methodCheck.status, 503, `newsletter-subscription did not boot: ${methodCheck.text.slice(0, 200)}`);
  assert.equal(methodCheck.status, 405);
  assert.equal((await refused(null, "newsletter-subscription", "", 400)).error, "Request body is required");
  assert.equal((await refused(null, "newsletter-subscription", "{", 400)).error, "Invalid JSON in request body");
  assert.equal((await refused(null, "newsletter-subscription", { email: "nope", marketingConsent: true }, 400)).error,
    "Valid email is required");
  assert.deepEqual(await subscribers(), []);

  const created = await call(null, "newsletter-subscription", {
    email: mixedCase, firstName: "Synthetic", interests: ["budgeting"], marketingConsent: true,
  });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(created.body, { success: true, message: "Subscription created successfully", isNewSubscriber: true });
  assert.deepEqual(await subscribers(), [{ email, marketing_consent: true, interests: ["budgeting"], first_name: "Synthetic" }]);

  const updated = await ok(null, "newsletter-subscription", { email, marketingConsent: false });
  assert.deepEqual(updated, { success: true, message: "Subscription updated successfully", isNewSubscriber: false });
  const [stored, ...duplicates] = await subscribers();
  assert.deepEqual(duplicates, [], "a repeat subscription never creates a second row");
  assert.deepEqual([stored.email, stored.marketing_consent], [email, false]);
});

test("contracts: sitemap-generator and pseo-manager publish only stored SEO pages and stay read-only", { timeout: 60_000 }, async () => {
  // SEO pages are authored by Moneko staff; no app user may write them.
  const slug = `synthetic-${randomUUID()}`;
  const related = `${slug}-related`;
  const page = (pageSlug, links) => `(${literal(pageSlug)}, 'couples', 'save more', 'Synthetic ${pageSlug}', 'Synthetic description',
    'intro', 'feature', 'cta', 'secondary', ${links ? `array[${literal(links)}]` : "null"})`;
  await sql(`insert into public.seo_pages_data (slug, target_group, financial_goal, title, meta_description,
      intro_content, feature_benefit_snippet, cta_snippet, secondary_content, related_article_slugs)
    values ${page(slug, related)}, ${page(related, null)}`);
  const count = async () => (await sqlJson("select count(*)::int as n from public.seo_pages_data"))[0].n;
  const before = await count();

  const sitemapGenerator = "sitemap-generator";
  const sitemap = await call(null, `${sitemapGenerator}/sitemap.xml`, undefined, { method: "GET" });
  assert.equal(sitemap.status, 200, sitemap.text.slice(0, 200));
  assert(sitemap.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert(sitemap.text.includes(`<loc>https://moneko.io/budgeting-app/${slug}</loc>`));
  assert(sitemap.text.includes(`<loc>https://moneko.io/budgeting-app/${related}</loc>`));
  assert(sitemap.text.includes("<loc>https://moneko.io/pricing</loc>"));
  const robots = await call(null, `${sitemapGenerator}/robots.txt`, undefined, { method: "GET" });
  assert.equal(robots.status, 200);
  assert.match(robots.text, /^Sitemap: https:\/\/.+\/functions\/v1\/sitemap-generator\/sitemap\.xml$/m);
  assert.equal((await call(null, `${sitemapGenerator}/unknown`, undefined, { method: "GET" })).status, 404);
  assert.equal((await call(null, `${sitemapGenerator}/sitemap.xml`, {})).status, 404, "only GET is served");

  const bySlug = await ok(null, "pseo-manager", undefined, { method: "GET", headers: { "X-Slug": slug } });
  assert.equal(bySlug.data.slug, slug);
  assert.equal(bySlug.data.title, `Synthetic ${slug}`);
  const slugs = await ok(null, "pseo-manager", undefined, { method: "GET", headers: { "X-Action": "get-slugs" } });
  assert(slugs.data.includes(slug) && slugs.data.includes(related));
  assert.deepEqual((await ok(null, "pseo-manager/all-slugs", undefined, { method: "GET" })).data, slugs.data);
  const relatedPages = await ok(null, "pseo-manager", undefined, { method: "GET", headers: { "X-Action": "related", "X-Slug": slug } });
  assert.deepEqual(relatedPages.data.map(({ slug: pageSlug }) => pageSlug), [related]);
  assert.equal("intro_content" in relatedPages.data[0], false, "related links carry only summary fields");
  assert.deepEqual((await ok(null, "pseo-manager", undefined, { method: "GET", headers: { "X-Action": "related", "X-Slug": related } })).data, []);
  const missing = await call(null, "pseo-manager", undefined, { method: "GET", headers: { "X-Slug": `${slug}-missing` } });
  assert([400, 404].includes(missing.status), `unknown slug returned ${missing.status}`);
  assert.equal(missing.body?.data, undefined);

  for (const method of ["POST", "PUT", "DELETE"]) {
    const write = await call(null, "pseo-manager", { slug, title: "Overwritten" }, { method, headers: { "X-Slug": slug } });
    assert.equal(write.status, 404, `${method} must not be routed`);
  }
  assert.equal(await count(), before);
  assert.deepEqual(await sqlJson(`select title from public.seo_pages_data where slug = ${literal(slug)}`), [{ title: `Synthetic ${slug}` }]);
});
