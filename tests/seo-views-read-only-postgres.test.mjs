// Callers of the API no longer write SEO pages through the two SEO report
// views (release audit L-3). The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createUser, fullSchema } from "./full-schema-postgres.mjs";

const MIGRATION = "20261228060200_seo_views_are_read_only.sql";
const VIEWS = ["high_performing_seo_pages", "seo_optimization_opportunities"];

/** Without signing in: PostgREST runs the request as `anon`. */
async function asVisitor(db, sql, params = []) {
  await db.exec("set role anon");
  try {
    return (await db.query(sql, params)).rows;
  } finally {
    await db.exec("reset role");
  }
}
const as = (db, who, sql, params) => (who ? asUser(db, who, sql, params) : asVisitor(db, sql, params));

const titles = async (db) => Object.fromEntries((await db.query(
  "select slug, title from public.seo_pages_data order by slug")).rows.map(({ slug, title }) => [slug, title]));

const rights = async (db) => Object.fromEntries((await db.query(
  `select c.relname, r.role, array_to_string(array(select p from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
     where has_table_privilege(r.role, c.oid, p)), ',') as held
   from pg_class c, unnest(array['anon', 'authenticated', 'service_role']) as r(role)
   where c.oid = any($1::regclass[]) order by 1, 2`, [VIEWS.map((view) => `public.${view}`)])).rows
  .map(({ relname, role, held }) => [`${relname} ${role}`, held]));

/** One page in each view: "strong" scores 90, "weak" scores 50. */
async function world(t, options) {
  const db = await fullSchema(t, options);
  const page = (slug, score) => db.query(
    `insert into public.seo_pages_data(slug, target_group, financial_goal, title, meta_description, intro_content,
       feature_benefit_snippet, cta_snippet, secondary_content, seo_score)
     values ($1, 'couples', 'save more', $2, 'Description', 'intro', 'feature', 'cta', 'secondary', $3)`,
    [slug, `Title of ${slug}`, score]);
  // A trigger calculates the score of every written page; the pages here keep the score they are given.
  await db.exec("set session_replication_role = replica");
  await page("strong", 90);
  await page("weak", 50);
  await db.exec("set session_replication_role = default");
  return { db, ana: await createUser(db) };
}

test("a caller without login changed and deleted SEO pages through the views, and is refused after the migration", async (t) => {
  const { db, ana } = await world(t, { until: MIGRATION });
  assert.deepEqual(await asVisitor(db, "update public.seo_pages_data set title = 'Direct' returning slug"), [],
    "the table itself lets a visitor only read");
  assert.deepEqual(await asVisitor(db, "update public.high_performing_seo_pages set title = 'Defaced' returning slug"),
    [{ slug: "strong" }], "the cause: the view writes with its owner's rights");
  assert.deepEqual(await titles(db), { strong: "Defaced", weak: "Title of weak" });
  assert.deepEqual(await asUser(db, ana, "delete from public.seo_optimization_opportunities where slug = 'weak' returning slug"),
    [{ slug: "weak" }], "the cause: a signed-in user deletes a page");
  assert.deepEqual(await titles(db), { strong: "Defaced" });
  await applyMigration(db, MIGRATION);

  for (const who of [null, ana]) {
    for (const view of VIEWS) {
      for (const write of [
        `update public.${view} set title = 'Defaced again'`,
        `delete from public.${view}`,
        `insert into public.${view}(slug, title, target_group, financial_goal, seo_score) values ('new', 'New', 'x', 'y', 90)`,
        `truncate public.${view}`,
      ]) {
        await assert.rejects(as(db, who, write), /permission denied|is not a table/, `${who ? "user" : "visitor"}: ${write}`);
      }
    }
  }
  assert.deepEqual(await titles(db), { strong: "Defaced" }, "nothing was written");
  await applyMigration(db, MIGRATION);
  assert.deepEqual(await rights(db), {
    "high_performing_seo_pages anon": "SELECT",
    "high_performing_seo_pages authenticated": "SELECT",
    "high_performing_seo_pages service_role": "SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER",
    "seo_optimization_opportunities anon": "SELECT",
    "seo_optimization_opportunities authenticated": "SELECT",
    "seo_optimization_opportunities service_role": "SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER",
  }, "applying it again changes nothing");
});

test("with every migration: the website's reads and the views' reads work as before", async (t) => {
  const { db, ana } = await world(t);
  for (const who of [null, ana]) {
    // sitemap-generator and pseo-manager read the table.
    assert.deepEqual(await as(db, who, "select slug from public.seo_pages_data order by slug"), [{ slug: "strong" }, { slug: "weak" }]);
    assert.deepEqual(await as(db, who, "select slug, seo_score, keyword_count from public.high_performing_seo_pages"),
      [{ slug: "strong", seo_score: 90, keyword_count: null }]);
    assert.deepEqual(await as(db, who, "select slug, optimization_recommendation from public.seo_optimization_opportunities"),
      [{ slug: "weak", optimization_recommendation: "Optimize title length" }]);
  }
});

test("the migration also runs where one of the views does not exist", async (t) => {
  const { db } = await world(t, { until: MIGRATION });
  await db.exec("drop view public.seo_optimization_opportunities");
  await applyMigration(db, MIGRATION);
  await assert.rejects(asVisitor(db, "delete from public.high_performing_seo_pages"), /permission denied/);
});
