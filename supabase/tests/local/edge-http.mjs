import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { actor, anonKey, api, localPsqlArgs, unwrap } from "./actors.mjs";

// Raw Edge HTTP helper for suites that assert exact status codes and bodies.
// Requests go only to the verified loopback gateway (see actors.mjs).
export async function call(caller, name, body, { method = "POST", headers = {}, token } = {}) {
  const bearer = token ?? (caller
    ? (await caller.client.auth.getSession()).data.session?.access_token
    : anonKey);
  assert(bearer, "an access token or the local anon key is required");
  const url = new URL(`/functions/v1/${name}`, api);
  assert.equal(url.origin, api.origin);
  const response = await fetch(url, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(45_000),
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${bearer}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, body: json, text };
}

export async function ok(caller, name, body, options) {
  const reply = await call(caller, name, body, options);
  assert.equal(reply.status, 200, `${name}: ${reply.status} ${reply.text.slice(0, 400)}`);
  return reply.body;
}

export async function refused(caller, name, body, status, options) {
  const reply = await call(caller, name, body, options);
  assert.equal(reply.status, status, `${name}: expected ${status}, got ${reply.status} ${reply.text.slice(0, 400)}`);
  return reply.body;
}

// Database access is limited to the disposable stack. Suites use it to seed
// state owned by an external authority (a store or payment provider) and to
// read state that no ordinary user may read.
// The limit only ends a statement that hangs, like the limit of a request
// above. It covers starting psql and connecting too, which alone took more
// than 10 seconds now and then on a busy machine.
export const SQL_LIMIT_MS = 45_000;
export async function sql(text) {
  const { stdout } = await promisify(execFile)("psql", [...localPsqlArgs(), "-c", text], { timeout: SQL_LIMIT_MS });
  return stdout.trim();
}

export async function sqlJson(text) {
  const out = await sql(`select coalesce(json_agg(row_to_json(q)), '[]'::json) from (${text}) q`);
  return JSON.parse(out);
}

export const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

// Stands in for a verified store/payment webhook.
export async function grantPlus(userId, { plan = "plus", status = "active", days = 30 } = {}) {
  await sql(`
    insert into public.subscriptions (user_id, plan, status, current_period_end, billing_interval, payment_interval)
    values (${literal(userId)}, ${literal(plan)}, ${literal(status)}, now() + interval '${Number(days)} days', 'monthly', 'monthly');
  `);
}

export async function sharedSpace(owner, members = [], { name = "Synthetic Space", currency = "EUR" } = {}) {
  const household = unwrap(await owner.client.from("households").insert({
    name, owner_id: owner.id, currency,
  }).select("id").single());
  for (const member of members) {
    const invite = unwrap(await owner.client.functions.invoke("households-create-invite", {
      body: { household_id: household.id, invited_role: "member" },
    }));
    const accepted = await ok(member, "households-accept-invite", { token: invite.token });
    assert.equal(accepted.success, true);
  }
  return household.id;
}

export { actor, unwrap };

// Legacy fixtures (Production has a few such rows; nothing can write them
// today). A contact linked to `userId`, created if missing.
export async function contactOf(userId) {
  await sql(`insert into public.user_contacts (user_id) values (${literal(userId)})
    on conflict (user_id) do nothing`);
  const [row] = await sqlJson(`select id from public.user_contacts where user_id = ${literal(userId)}`);
  return row.id;
}

// An owner-less (user_id null) expense saved through a contact, with a stored
// currency that is not a valid code. The current triggers refuse to write
// such a row, so the fixture inserts it with ordinary and constraint triggers
// off for this one transaction (session_replication_role = replica, local to
// the transaction, disposable database only). Every reference it names must
// exist: foreign keys are not checked in that mode.
export async function insertLegacyExpense({ contactId, accountId = null, householdId = null, currency = "xx$", amountCents = 1234 }) {
  const id = randomUUID();
  await sql(`begin;
    set local session_replication_role = replica;
    insert into public.expenses (id, user_id, contact_id, household_id, account_id, date, amount_cents, currency,
      category, type, privacy_scope)
    values (${literal(id)}, null, ${literal(contactId)}, ${householdId ? literal(householdId) : "null"},
      ${accountId ? literal(accountId) : "null"}, current_date, ${Number(amountCents)}, ${literal(currency)},
      'groceries', 'expense', 'full');
    commit;`);
  return id;
}

export const legacyRow = async (id) => (await sqlJson(`select user_id, contact_id, household_id, account_id, currency,
  amount_cents::int as cents, deleted_at is not null as deleted, deleted_reason
  from public.expenses where id = ${literal(id)}`))[0];
