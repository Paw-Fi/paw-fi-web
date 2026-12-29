// The worker that sends what the first sender could not: a hundred events every
// five minutes. The real worker runs in-process on the whole shipped schema
// (push-world.mjs); only Firebase and the clock are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSpace } from "./full-schema-postgres.mjs";
import { DAY, HOUR, MINUTE, world as pushWorld } from "./push-world.mjs";

async function world(t) {
  const w = await pushWorld(t);
  /** Events the first sender could not send, a second apart from `ago` on. */
  w.queue = (user, count, ago, space = null) => w.rows(
    `insert into public.notification_events (user_id, household_id, event_type, payload, created_at, fallback_eligible_at)
     select $1, $4, 'member_joined', '{}', made, made
     from generate_series(now() - $3::int * interval '1 millisecond',
       now() - $3::int * interval '1 millisecond' + ($2::int - 1) * interval '1 second', interval '1 second') made`,
    [user, count, ago, space],
  );
  /** How cron starts it, until somebody is reached: after how many minutes, or null. */
  w.reaches = async (name, within) => {
    for (let waited = 0; waited <= within; waited += 5 * MINUTE) {
      if ((await w.fallback()).includes(name)) return waited / MINUTE;
      w.wait(5 * MINUTE);
    }
    return null;
  };
  w.waiting = async () => (await w.rows("select count(*)::int as count from public.notification_events where not is_sent"))[0].count;
  return w;
}

test("pushes that have to wait do not hold up the others, however many they are", async (t) => {
  const w = await world(t);
  const [asleep, awake] = [await w.person("asleep"), await w.person("awake")];
  const space = await createSpace(w.db, asleep);
  await w.rows(
    "update public.sharing_prefs set nudge_quiet_hours_start = '00:00', nudge_quiet_hours_end = '23:59' where user_id = $1",
    [asleep],
  );
  await w.queue(asleep, 250, 2 * HOUR, space);
  await w.queue(awake, 1, 20 * MINUTE);
  // Its turn comes in the third run: those before it are two hundred and fifty.
  assert.equal(await w.reaches("awake", 2 * HOUR), 10);
  assert.equal(await w.waiting(), 250);
});

test("neither do those that the database cannot hand out", async (t) => {
  const w = await world(t);
  const [broken, fine] = [await w.person("broken"), await w.person("fine")];
  await w.queue(broken, 100, 2 * HOUR);
  await w.queue(fine, 1, 20 * MINUTE);
  const stuck = await w.rows("select id from public.notification_events where user_id = $1", [broken]);
  w.intercept = ({ name, args }) =>
    name === "claim_notification_event" && stuck.some(({ id }) => id === args.p_event_id)
      ? { data: null, error: { message: "synthetic" } }
      : undefined;
  assert.equal(await w.reaches("fine", 2 * HOUR), 5);
});

test("a backlog is worked off oldest first, a hundred every five minutes, each once", async (t) => {
  const w = await world(t);
  const ana = await w.person("ana");
  await w.queue(ana, 230, 6 * HOUR);
  const seen = [];
  for (const expected of [100, 100, 30, 0]) {
    assert.equal((await w.fallback()).length, expected);
    seen.push(...w.last.map(({ data }) => data.notification_id));
    w.wait(5 * MINUTE);
  }
  const ids = (await w.rows("select id from public.notification_events order by created_at")).map(({ id }) => id);
  assert.deepEqual(seen, ids);
});

test("what had to wait goes out with the next run once it may", async (t) => {
  const w = await world(t);
  const ana = await w.person("ana");
  await w.queue(ana, 1, 30 * MINUTE);
  w.firebaseDown = true;
  assert.equal(await w.reaches("ana", 3 * HOUR), null);
  w.firebaseDown = false;
  assert.equal(await w.reaches("ana", HOUR), 0);
  assert.equal(await w.waiting(), 0);
  // After a day it is no news any more.
  await w.queue(ana, 1, DAY + HOUR);
  assert.equal(await w.reaches("ana", HOUR), null);
});
