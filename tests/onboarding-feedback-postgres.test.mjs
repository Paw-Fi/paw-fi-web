import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = new URL(
  "../supabase/migrations/20261225090000_onboarding_feedback.sql",
  import.meta.url,
);
const user = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const submission = "10000000-0000-4000-8000-000000000001";
const answers = {
  intent: "make_budget",
  currency: "EUR",
  monthly_spending_limit: 1500,
};

test("onboarding feedback is one validated, retry-safe JSON record per submission, owned by the session user", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as
        'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
      insert into auth.users values ('${user}'), ('${other}');
    `);
    await db.exec(await readFile(migration, "utf8"));

    const as = (role, id = "") =>
      db.exec(
        `reset role; set request.jwt.claim.sub = '${id}'; set role ${role}`,
      );
    const submit = (feedback, id = submission) =>
      db.query(`select public.submit_onboarding_feedback_v1($1, $2)`, [
        id,
        feedback,
      ]);
    const rows = async () => {
      await db.exec("reset role");
      return (
        await db.query(
          `select user_id, submission_id, feedback from public.onboarding_feedback_responses order by user_id`,
        )
      ).rows;
    };

    await as("anon");
    await assert.rejects(submit({ rating: 5, reason: null, answers }), {
      code: "42501",
    });
    await as("authenticated");
    await assert.rejects(submit({ rating: 5, reason: null, answers }), {
      code: "42501",
    });

    await as("authenticated", user);
    for (const table of ["select *", "delete"]) {
      await assert.rejects(
        db.query(`${table} from public.onboarding_feedback_responses`),
        { code: "42501" },
      );
    }
    for (const feedback of [
      null,
      [],
      '"text"',
      { rating: 0, answers },
      { rating: 6, answers },
      { rating: 4.5, answers },
      { rating: "4", answers },
      { rating: null, answers },
      { answers },
      { rating: 5, reason: "kept from a lower rating", answers },
      { rating: 5, reasons: ["too_long"], answers },
      { rating: 3, reasons: null, answers },
      { rating: 3, reasons: "too_long", answers },
      { rating: 3, reasons: ["too_long", 7], answers },
      { rating: 3, reasons: [""], answers },
      { rating: 3, reasons: ["x".repeat(65)], answers },
      { rating: 3, reasons: ["too_long", "too_long"], answers },
      { rating: 3, reasons: Array.from({ length: 21 }, (_, i) => `r${i}`), answers },
      { rating: 4, reason: "  ", answers },
      { rating: 4, reason: 7, answers },
      { rating: 4, reason: "x".repeat(2001), answers },
      { rating: 4 },
      { rating: 4, answers: [] },
      { rating: 4, answers: {} },
      { rating: 4, answers: { intent: "other" } },
      { rating: 4, answers: { ...answers, extra: "x".repeat(9000) } },
      { rating: 4, answers, user_id: other },
    ]) {
      await assert.rejects(
        submit(feedback),
        { code: "22023" },
        JSON.stringify(feedback)?.slice(0, 80),
      );
    }
    assert.deepEqual(await rows(), []);

    // A lost reply is sent again with the same id: still one record.
    await as("authenticated", user);
    const first = {
      rating: 4,
      reasons: ["budget_fit", "too_long"],
      reason: "Import was hard to find",
      answers,
    };
    await submit(first);
    await submit(first);
    assert.deepEqual(await rows(), [
      { user_id: user, submission_id: submission, feedback: first },
    ]);

    // The same id from another account neither matches nor changes that row.
    await as("authenticated", other);
    const perfect = {
      rating: 5,
      reasons: [],
      reason: null,
      answers: { intent: "join_space" },
    };
    await submit({ rating: 5, answers: { intent: "join_space" } });
    assert.deepEqual(
      (await rows()).map(({ user_id, feedback }) => [user_id, feedback]),
      [
        [user, first],
        [other, perfect],
      ],
    );

    await db.exec(`delete from auth.users where id = '${user}'`);
    assert.deepEqual(
      (await rows()).map(({ user_id }) => user_id),
      [other],
    );
  } finally {
    await db.close();
  }
});
