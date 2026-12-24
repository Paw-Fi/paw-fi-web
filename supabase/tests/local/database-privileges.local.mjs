import assert from "node:assert/strict";
import { test } from "node:test";
import { actor, literal, sqlJson, unwrap } from "./edge-http.mjs";

// Default privileges grant EXECUTE on new public functions to anon and
// authenticated. Every SECURITY DEFINER function a client can execute that
// takes a user id is called here as another user, with arguments derived from
// its signature; none may return or change the victim's data.
const userArguments = new Set(["p_user_id", "p_actor", "p_actor_user_id", "p_actor_id", "p_owner_id", "user_id_param"]);

function argumentsFor(names, types, victim, expenseId, today) {
  return Object.fromEntries(names.map((name, index) => {
    const type = types[index];
    if (userArguments.has(name)) return [name, victim.id];
    if (name.includes("expense") && !type.endsWith("[]")) return [name, expenseId];
    if (type === "uuid" || type.endsWith("[]") || type.startsWith("timestamp")) return [name, null];
    if (type === "date") return [name, today];
    if (type === "integer" || type === "bigint") return [name, 100];
    if (type === "boolean") return [name, true];
    if (name.includes("currenc")) return [name, "EUR"];
    if (name.includes("scope")) return [name, "personal"];
    return [name, null];
  }));
}

test("regression: client-callable definer functions never act on another user's id", { timeout: 180_000 }, async () => {
  const attacker = await actor();
  const victim = await actor();
  const today = new Date().toISOString().slice(0, 10);
  const marker = 98_765;
  const [expense] = unwrap(await victim.client.from("expenses").insert({
    user_id: victim.id, date: today, amount_cents: marker, currency: "EUR", category: "groceries",
  }).select("id"));
  const exposed = await sqlJson(`
    select p.proname as name, p.oid::regprocedure::text as signature,
      p.proargnames as names, array(select format_type(t, null) from unnest(p.proargtypes) t) as types
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prosecdef and p.prokind = 'f'
      and has_function_privilege('authenticated', p.oid, 'execute')
      and p.pronargs = coalesce(array_length(p.proargnames, 1), 0)
      and exists (select 1 from unnest(coalesce(p.proargnames, '{}'::text[])) arg
        where arg in ('p_user_id', 'p_actor', 'p_actor_user_id', 'p_actor_id', 'p_owner_id', 'user_id_param'))
    order by 2
  `);
  assert(exposed.length > 0, "the catalog query found the exposed functions");
  const before = await sqlJson(`select count(*)::int as rows from public.pocket_months where user_id = ${literal(victim.id)}`)
    .catch(() => null);
  const outcomes = [];
  for (const { name, signature, names, types } of exposed) {
    const { data, error } = await attacker.client.rpc(name, argumentsFor(names, types, victim, expense.id, today));
    const text = JSON.stringify(data ?? null);
    const leaked = text.includes(expense.id) || text.includes(String(marker));
    outcomes.push({ signature, refused: Boolean(error), code: error?.code ?? null, leaked });
  }
  console.log("Client-callable definer functions with a user-id argument:", JSON.stringify(outcomes, null, 2));
  assert.deepEqual(outcomes.filter(({ leaked }) => leaked).map(({ signature }) => signature), [],
    "a function returned another user's transaction");
  if (before) {
    assert.deepEqual(await sqlJson(`select count(*)::int as rows from public.pocket_months where user_id = ${literal(victim.id)}`), before,
      "no function created Pocket months for another user");
  }
});

test("regression: sensitive service-only functions refuse ordinary callers", { timeout: 120_000 }, async () => {
  const attacker = await actor();
  const victim = await actor();
  const calls = {
    reset_user_financial_data_for_actor: { p_actor: victim.id, p_account_deletion: true },
    create_member_reminder_event: {
      p_household_id: victim.id, p_sender_id: victim.id, p_target_user_id: attacker.id, p_payload: {},
    },
    register_notification_device: { p_user_id: victim.id, p_platform: "ios", p_push_token: "qa-forged-token" },
    claim_financial_storage_cleanup_job: { p_user_id: victim.id },
    retry_financial_storage_cleanup_jobs_v1: { p_since: "2026-12-26T00:00:00Z" },
    claim_pending_stripe_offboarding_jobs: { p_batch_size: 1 },
    dispatch_stripe_offboarding_jobs_v1: {},
    begin_bot_link_attempt_v1: { p_user_id: victim.id },
    delete_recurring_series_v1: { p_actor_user_id: victim.id, p_recurring_id: victim.id },
    stop_recurring_series_v1: { p_actor_user_id: victim.id, p_recurring_id: victim.id },
  };
  for (const [name, args] of Object.entries(calls)) {
    const { error } = await attacker.client.rpc(name, args);
    assert(error, `${name} must not run for an ordinary user`);
    assert(["42501", "P0001", "PGRST202"].includes(error.code), `${name}: ${error.code} ${error.message}`);
  }
});
