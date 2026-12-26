// 20261229000000: a queued reminder is sent as long as its payment is still due.
// A payment without an end date never ends, so its reminders are wanted.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSpace,
  createUser,
  fullSchema,
} from "./full-schema-postgres.mjs";

test("a queued reminder arrives unless its payment ended or changed hands meanwhile", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  const ben = await createUser(db);
  const space = await createSpace(db, ana, [ben]);

  // Queues a reminder for 2026-12-10, changes the payment, asks before sending.
  const sent = async ({
    rule = {},
    later = {},
    to = ana,
    household = null,
  }) => {
    const { rows } = await db.query(
      `insert into public.expenses(user_id, household_id, amount_cents, currency, date, type, is_recurring, recurrence_rule)
      values ($1, $2, 900, 'EUR', '2026-11-10', 'expense', true, $3) returning id, recurrence_rule`,
      [
        ana,
        household,
        { frequency: "monthly", anchor_date: "2026-11-10", ...rule },
      ],
    );
    const event = await db.query(
      `insert into public.notification_events(user_id, household_id, event_type, payload)
      values ($1, $2, 'recurring_reminder', $3) returning id`,
      [
        to,
        household,
        { expense_id: rows[0].id, occurrence_date: "2026-12-10" },
      ],
    );
    const { rule: newRule, ...columns } = later;
    // Only the state counts here, not the way the apps get there.
    await db.exec("set session_replication_role = replica");
    await db.query(
      `update public.expenses set recurrence_rule = $2,
        privacy_scope = coalesce($3, privacy_scope::text)::public.privacy_scope, deleted_at = $4
      where id = $1`,
      [
        rows[0].id,
        { ...rows[0].recurrence_rule, ...newRule },
        columns.privacy ?? null,
        columns.deleted ?? null,
      ],
    );
    await db.exec("set session_replication_role = origin");
    await db.exec(
      `begin; set local request.jwt.claims = '{"role":"service_role"}'`,
    );
    const answer = await db.query(
      "select public.is_recurring_reminder_deliverable_v1($1) as wanted",
      [event.rows[0].id],
    );
    await db.exec("commit");
    return answer.rows[0].wanted;
  };

  assert.equal(await sent({}), true, "no end date");
  assert.equal(await sent({ rule: { end_date: "" } }), true, "empty end date");
  assert.equal(await sent({ rule: { end_date: null } }), true, "end date null");
  assert.equal(
    await sent({ rule: { end_date: "2026-12-10" } }),
    true,
    "ends that day",
  );
  assert.equal(
    await sent({ household: space, to: ben }),
    true,
    "member of the Space",
  );

  assert.equal(
    await sent({ later: { rule: { end_date: "2026-12-09" } } }),
    false,
    "ended before",
  );
  assert.equal(
    await sent({ later: { rule: { excluded_dates: ["2026-12-10"] } } }),
    false,
    "day taken out",
  );
  assert.equal(
    await sent({ later: { deleted: "2026-12-09T00:00:00Z" } }),
    false,
    "deleted",
  );
  assert.equal(
    await sent({ household: space, to: ben, later: { privacy: "private" } }),
    false,
    "private now",
  );
  assert.equal(await sent({ to: ben }), false, "somebody else's payment");
});
