// Suggested recurring series under real concurrency: several devices of one
// user, and a payment that changes meanwhile, through the real recurring-read
// and recurring-lifecycle functions. PGlite has one connection and cannot
// interleave transactions, so these tests need a server:
//
//   MONEKO_TEST_POSTGRES_BIN=<dir with initdb, pg_ctl, postgres> \
//   MONEKO_TEST_PG_MODULE=<path to the `pg` package directory> \
//   node --experimental-strip-types --experimental-vm-modules --test \
//     tests/recurring-suggestions-concurrency.postgres.test.mjs
//
// Without both variables the tests are skipped.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { applySchema, createUser, newId } from "./full-schema-postgres.mjs";
import { nativePostgresFixture } from "./support/native-postgres-fixture.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const { skip, start, stop, connect, createDatabase } = nativePostgresFixture();
const DATABASE = `suggestions_${process.pid}`;
const DAY = 86_400_000;
const ymd = (time) => new Date(time).toISOString().slice(0, 10);
const TODAY = ymd(Date.now());
/** The day `count` months after the latest payment, which was three days ago. */
const month = (count) => {
  const latest = new Date(Date.now() - 3 * DAY);
  const last = new Date(
    Date.UTC(latest.getUTCFullYear(), latest.getUTCMonth() + count + 1, 0),
  ).getUTCDate();
  return ymd(
    Date.UTC(
      latest.getUTCFullYear(),
      latest.getUTCMonth() + count,
      Math.min(latest.getUTCDate(), last),
    ),
  );
};

let db, read, lifecycle;
const idle = [];
const clients = [];

before(async () => {
  if (skip) return;
  await start();
  await createDatabase(DATABASE);
  db = await open();
  await applySchema({
    exec: (sql) => db.query(sql),
    query: (sql, params) => db.query(sql, params),
  });
  const options = {
    env: {
      SUPABASE_URL: "https://example.invalid",
      SUPABASE_SERVICE_ROLE_KEY: "test-key",
    },
    stubs: {
      [SUPABASE_JS]: { createClient: () => ({ rpc }) },
      "shared/auth.ts": {
        authenticateUserOrInternalSecret: async (request) => ({
          success: true,
          userId: request.headers.get("x-user"),
        }),
      },
    },
  };
  read = await loadModule("recurring-read/index.ts", options);
  lifecycle = await loadModule("recurring-lifecycle/index.ts", options);
});
after(async () => {
  await Promise.allSettled(clients.map((client) => client.end()));
  await stop();
});

async function open() {
  const client = await connect(DATABASE);
  clients.push(client);
  await client.query("set search_path = public, extensions");
  return client;
}

/** Every call in its own transaction on its own connection, as PostgREST does. */
async function rpc(name, args) {
  const client = idle.pop() ?? (await open());
  const keys = Object.keys(args);
  try {
    const { rows } = await client.query(
      `select public.${name}(${keys.map((key, index) => `${key} => $${index + 1}`).join(", ")}) as reply`,
      Object.values(args),
    );
    return { data: rows[0].reply, error: null };
  } catch (error) {
    return { data: null, error: { code: error.code, message: error.message } };
  } finally {
    idle.push(client);
  }
}

/** Runs `calls` while another session holds a lock, and frees it once they all wait. */
async function together(lock, params, calls) {
  const blocker = await open();
  await blocker.query("begin");
  await blocker.query(lock, params);
  const running = calls.map((call) => call());
  const waiting = async () =>
    (
      await db.query(
        "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
      )
    ).rows[0].n;
  for (let tries = 0; (await waiting()) < calls.length; tries += 1) {
    assert(tries < 500, "the requests never met at the lock");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await blocker.query("commit");
  return Promise.all(running);
}

/** A user who paid the same subscription every month, and the suggestion for it. */
async function subscriber(count) {
  const user = await createUser(db);
  const ids = [];
  for (let index = 1 - count; index <= 0; index += 1) {
    const { rows } = await db.query(
      `insert into public.expenses(id, user_id, date, amount_cents, currency, category, merchant, raw_text)
       values ($1, $2, $3, 1599, 'EUR', 'subscriptions', 'Netflix', 'Netflix') returning id`,
      [newId(), user, month(index)],
    );
    ids.push(rows[0].id);
  }
  const { body } = await read.send(
    { operation: "listSuggestions" },
    { "x-user": user },
  );
  assert.deepEqual(
    body.data.items.map((item) => item.transaction_ids),
    [ids],
  );
  const answer =
    (operation) =>
    (transactionIds = ids) =>
      lifecycle.send(
        { operation, transactionIds, idempotencyKey: `suggestion:${ids[0]}` },
        { "x-user": user },
      );
  return {
    user,
    ids,
    accept: answer("acceptSuggestion"),
    dismiss: answer("dismissSuggestion"),
  };
}

/** The series and linked payments a user has now, after checking that they agree. */
async function stateOf(user, cents) {
  const {
    rows: [state],
  } = await db.query(
    `
    select (select count(*)::int from public.expenses where user_id = $1 and is_recurring and deleted_at is null) as series,
      count(*) filter (where payment.parent_recurring_id is not null)::int as linked,
      count(*) filter (where occurrence.actual_transaction_id is not null)::int as recorded,
      count(*) filter (where payment.parent_recurring_id is distinct from occurrence.recurring_id
        or payment.scheduled_occurrence_date is distinct from occurrence.scheduled_occurrence_date)::int as contradicting,
      sum(payment.amount_cents)::int as cents
    from public.expenses payment
    left join public.recurring_occurrences occurrence on occurrence.actual_transaction_id = payment.id
    where payment.user_id = $1 and payment.is_recurring is not true and payment.deleted_at is null`,
    [user],
  );
  assert.equal(state.linked, state.recorded);
  assert.equal(state.contradicting, 0);
  assert.equal(state.cents, cents, "no payment was added, changed or lost");
  return [state.series, state.linked];
}
const statuses = (replies) =>
  replies
    .map(({ status, body }) =>
      status === 200 ? body.data.status : `${status} ${body.code}`,
    )
    .sort();

test(
  "eight devices that accept at once, some with older lists, make one series",
  { skip },
  async () => {
    const { user, ids, accept } = await subscriber(6);
    const seen = [
      ids,
      ids.slice(0, 4),
      ids.slice(2),
      ids,
      ids,
      ids.slice(1),
      ids,
      ids,
    ];
    const replies = await together(
      "select 1 from public.expenses where id = $1 for update",
      [ids[3]],
      seen.map((transactionIds) => () => accept(transactionIds)),
    );

    assert.deepEqual(statuses(replies), [
      "accepted",
      ...Array(7).fill("already_accepted"),
    ]);
    assert.equal(
      new Set(replies.map(({ body }) => body.data.recurring_id)).size,
      1,
    );
    assert.deepEqual(await stateOf(user, 6 * 1599), [1, 6]);
  },
);

test(
  "accept on one device and dismiss on another: one of them holds, wholly",
  { skip },
  async () => {
    for (const acceptFirst of [true, false]) {
      const { user, ids, accept, dismiss } = await subscriber(4);
      // Accept reads the payments before it waits, so its place in the queue is
      // decided by when the other request joins.
      const queue =
        "select pg_advisory_xact_lock(hashtextextended('recurring-suggestions:' || $1::text || ':personal', 0))";
      const [accepted, dismissed] = acceptFirst
        ? [await accept(), await dismiss()]
        : await together(queue, [user], [accept, dismiss]);

      assert.equal(dismissed.status, 200);
      const { body } = await read.send(
        { operation: "listSuggestions" },
        { "x-user": user },
      );
      assert.deepEqual(body.data.items, []);
      if (accepted.status === 200)
        assert.deepEqual(await stateOf(user, 4 * 1599), [1, 4]);
      else {
        assert.deepEqual(statuses([accepted]), [
          "400 OCCURRENCE_SUGGESTION_UNAVAILABLE",
        ]);
        assert.deepEqual(await stateOf(user, 4 * 1599), [0, 0]);
        assert.deepEqual(statuses([await accept(ids)]), [
          "400 OCCURRENCE_SUGGESTION_UNAVAILABLE",
        ]);
      }
    }
  },
);

test(
  "a payment that is edited or deleted while an accept waits stops it with nothing written",
  { skip },
  async () => {
    for (const [change, cents] of [
      [
        "update public.expenses set amount_cents = 9900 where id = $1",
        4 * 1599 + 9900,
      ],
      [
        "update public.expenses set deleted_at = now(), deleted_reason = 'user_deleted' where id = $1",
        4 * 1599,
      ],
    ]) {
      const { user, ids, accept } = await subscriber(5);
      const [refused] = await together(change, [ids[1]], [accept]);

      assert.equal(refused.status, 503, "retryable");
      assert.deepEqual(await stateOf(user, cents), [0, 0]);
      // The queued retry works with the payments as they are now.
      assert.deepEqual(statuses([await accept()]), ["accepted"]);
      assert.deepEqual(await stateOf(user, cents), [1, 4]);
    }
  },
);

test(
  "the new series is deleted while its next payment is confirmed: one of them holds",
  { skip },
  async () => {
    for (const deleteFirst of [true, false]) {
      const { user, accept } = await subscriber(4);
      const {
        body: {
          data: { recurring_id: series },
        },
      } = await accept();
      const remove = () =>
        rpc("delete_recurring_series_v1", {
          p_actor_user_id: user,
          p_recurring_id: series,
        });
      const confirm = () =>
        rpc("confirm_recurring_occurrence_v1", {
          p_actor_user_id: user,
          p_recurring_id: series,
          p_scheduled_occurrence_date: month(1),
          p_paid_date: TODAY,
          p_amount_cents: 1599,
          p_account_id: null,
          p_merchant: null,
          p_description: null,
          p_custom_splits: null,
          p_payer_user_id: null,
          p_update_future_amount: false,
        });
      const calls = deleteFirst ? [remove, confirm] : [confirm, remove];
      const replies = await together(
        "select 1 from public.expenses where id = $1 for update",
        [series],
        calls,
      );
      const [removed, confirmed] = deleteFirst ? replies : replies.toReversed();

      if (removed.data.success) {
        assert.equal(confirmed.error.message, "OCCURRENCE_NOT_FOUND");
        assert.deepEqual(await stateOf(user, 4 * 1599), [0, 0]);
      } else {
        assert.equal(removed.data.code, "RECURRING_HAS_HISTORY");
        assert.equal(confirmed.error, null);
        assert.deepEqual(await stateOf(user, 5 * 1599), [1, 5]);
      }
    }
  },
);
