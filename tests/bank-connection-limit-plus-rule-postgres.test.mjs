// A second bank needs paid Plus; a trial may connect one. The database checked
// that with its own rule ("active" only), so somebody whose renewal was still
// being collected ("past_due") was refused although Plus was running.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const MIGRATION = "20261228132000_bank_limit_follows_the_plus_rule.sql";

const connectBank = (db, user) => {
  const id = newId();
  return db.query(
    `insert into public.bank_connections (id, user_id, provider, plaid_item_id, status, item_status, item_health_state)
     values ($1, $2, 'plaid', $3, 'active', 'active', 'healthy')`,
    [id, user, `item-${id}`],
  );
};

/** Can a user with this subscription connect a second bank? */
async function secondBank(db, plan, status, periodEnd) {
  const user = await createUser(db);
  await db.query(
    `insert into public.subscriptions (user_id, provider, plan, status, current_period_end,
       lifetime_source, lifetime_source_id)
     values ($1, 'stripe', $2, $3, now() + $4::interval, $5, $6)`,
    [user, plan, status, periodEnd, ...(plan === "lifetime" ? ["stripe", "pi_1"] : [null, null])],
  );
  await connectBank(db, user);
  try {
    await connectBank(db, user);
    return "connected";
  } catch (error) {
    return error.message;
  }
}

const cases = [
  ["plus", "active", "20 days", "connected"],
  ["plus", "past_due", "20 days", "connected"],
  ["lifetime", "active", null, "connected"],
  ["plus", "trialing", "5 days", "PLAID_CONNECTION_LIMIT_REACHED"],
  ["plus", "past_due", "-1 day", "PLAID_CONNECTION_LIMIT_REACHED"],
  ["plus", "canceled", "20 days", "PLAID_CONNECTION_LIMIT_REACHED"],
  ["free", "active", "20 days", "PLAID_CONNECTION_LIMIT_REACHED"],
];

test("a second bank follows the one Plus rule: a late payment keeps it, a trial gets one bank", async (t) => {
  const db = await fullSchema(t);
  for (const [plan, status, periodEnd, expected] of cases)
    assert.equal(await secondBank(db, plan, status, periodEnd), expected, `${plan} ${status} ${periodEnd}`);
});

test("the migration also runs on Dev, which has no user_has_plus_entitlement", async (t) => {
  const db = await fullSchema(t);
  await db.exec("drop function public.user_has_plus_entitlement(uuid)");
  await applyMigration(db, MIGRATION);
  await applyMigration(db, MIGRATION);
  assert.equal(await secondBank(db, "plus", "past_due", "20 days"), "connected");
  const { rows: [rights] } = await db.query(
    `select has_function_privilege('service_role', f, 'execute') as service,
            has_function_privilege('authenticated', f, 'execute') as signed_in,
            has_function_privilege('anon', f, 'execute') as anyone
       from (select 'public.user_has_plus_entitlement(uuid)'::regprocedure as f) as rule`,
  );
  assert.deepEqual(rights, { service: true, signed_in: false, anyone: false });
});
