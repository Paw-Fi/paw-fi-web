import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = new URL(
  "../supabase/migrations-archive/20261204120000_daily_app_activity.sql",
  import.meta.url,
);
const creator = "00000000-0000-0000-0000-000000000001";
const member = "00000000-0000-0000-0000-000000000002";

test("foreground usage is UTC, idempotent and only readable as creator aggregates", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create schema cron;
      create table cron.jobs (name text, schedule text, command text);
      create function cron.schedule(text, text, text) returns void language sql as
        'insert into cron.jobs values ($1, $2, $3)';
      create table auth.users (id uuid primary key);
      create table public.users (id uuid primary key, is_creator boolean);
      create function auth.uid() returns uuid language sql stable as
        'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
      insert into auth.users values ('${creator}'), ('${member}');
      insert into public.users values ('${creator}', true), ('${member}', false);
      set time zone 'Pacific/Kiritimati';
    `);
    await db.exec(await readFile(migration, "utf8"));

    await db.exec(`set role anon`);
    await assert.rejects(db.query(`select public.get_creator_app_usage()`), { code: "42501" });
    await assert.rejects(db.query(`select public.record_daily_app_activity('mobile', '${member}')`), { code: "42501" });
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${member}'`);
    await assert.rejects(db.query(`select * from public.daily_app_activity`), { code: "42501" });
    await assert.rejects(db.query(`select public.get_creator_app_usage()`), { code: "42501" });
    await assert.rejects(db.query(`select public.record_daily_app_activity('mobile', '${creator}')`), { code: "42501" });
    await assert.rejects(db.query(`select public.record_daily_app_activity(null, '${member}')`), { code: "22023" });
    await db.exec(`
      select public.record_daily_app_activity('mobile', '${member}');
      select public.record_daily_app_activity('mobile', '${member}');
      select public.record_daily_app_activity('desktop', '${member}');
      set request.jwt.claim.sub = '${creator}';
      select public.record_daily_app_activity('desktop', '${creator}');
    `);
    const snapshot = async () => (await db.query(`select public.get_creator_app_usage() as usage`)).rows[0].usage;
    const usage = await snapshot();
    const utc = (await db.query(`select ((now() at time zone 'UTC')::date)::text as day`)).rows[0].day;
    assert.equal(usage.today, utc);
    assert.deepEqual(usage.daily, [{ day: utc, total: 2, mobile: 1, desktop: 2, both: 1 }]);
    assert.deepEqual(usage.last30, { total: 2, mobile: 1, desktop: 2, both: 1 });
    assert.equal(usage.last7, 2);
    assert.deepEqual(usage.weeklyPlatforms, {
      mobile: { active: 1, repeat: 0 },
      desktop: { active: 2, repeat: 0 },
    });

    await db.exec(`reset role; insert into public.daily_app_activity values
      ((now() at time zone 'UTC')::date - 91, '${member}', 'mobile'),
      ((now() at time zone 'UTC')::date - 8, '${creator}', 'mobile'),
      ((now() at time zone 'UTC')::date - 1, '${member}', 'desktop');
    `);
    const cleanup = (await db.query(`select command from cron.jobs`)).rows[0].command;
    await db.exec(cleanup);
    assert.equal((await db.query(`select count(*)::int as n from public.daily_app_activity`)).rows[0].n, 5);
    await db.exec(`set role authenticated`);
    const withHistory = await snapshot();
    assert.deepEqual(withHistory.last30, { total: 2, mobile: 2, desktop: 2, both: 2 });
    assert.deepEqual(withHistory.weeklyPlatforms, {
      mobile: { active: 1, repeat: 0 },
      desktop: { active: 2, repeat: 1 },
    });
    assert.equal(withHistory.daily.length, 9);
    assert.equal(withHistory.daily[1].total, 0);
    await db.exec(`reset role; delete from auth.users where id = '${member}'; set role authenticated;`);
    assert.equal((await snapshot()).last30.total, 1);
  } finally {
    await db.close();
  }
});
