import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, literal, ok, refused, sqlJson, unwrap } from "./edge-http.mjs";

const internal = (secret = process.env.MONEKO_LOCAL_INTERNAL_SECRET) => ({ headers: { "X-Moneko-Internal-Key": secret } });
// Letters only, so merchant normalisation cannot strip the unique part.
const letters = () => randomUUID().replaceAll("-", "").replace(/\d/g, (digit) => "ghijklmnop"[digit]).slice(0, 12);

async function merchantExpense(owner, merchant) {
  return unwrap(await owner.client.from("expenses").insert({
    user_id: owner.id, date: new Date().toISOString().slice(0, 10), amount_cents: 1250,
    currency: "EUR", category: "groceries", merchant,
  }).select("id").single());
}

const expenseMerchant = async (owner, id) =>
  unwrap(await owner.client.from("expenses").select("merchant_id").eq("id", id).single()).merchant_id;

test("contracts: merchant-user-search validates input and fails closed without the logo provider", { timeout: 120_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const expense = await merchantExpense(other, `Synthetic Bakery ${letters()}`);

  assert.equal((await refused(null, "merchant-user-search", { action: "search", query: "bakery" }, 401)).error, "Unauthorized");
  assert.equal((await call(user, "merchant-user-search", undefined, { method: "GET" })).status, 405);
  assert.equal((await refused(user, "merchant-user-search", "not json", 400)).error, "Invalid JSON body");
  assert.equal((await refused(user, "merchant-user-search", { action: "explode", query: "bakery" }, 400)).error, "Invalid action");
  for (const query of [undefined, "", "   ", "x".repeat(101), 42]) {
    await refused(user, "merchant-user-search", { action: "search", query }, 400);
  }
  assert.equal((await refused(user, "merchant-user-search", { action: "clear" }, 400)).error, "Transaction is required");
  assert.equal((await refused(user, "merchant-user-search", { action: "clear", transactionId: expense.id }, 404)).error,
    "Transaction not found", "another user's transaction cannot be reset");
  await refused(user, "merchant-user-search", {
    action: "select", query: "Synthetic Bakery", selectedSource: "manual", selectedDomain: "not a domain",
    selectedName: "Synthetic Bakery", transactionId: expense.id,
  }, 400);
  // No LOGO_DEV key runs locally: discovery and Logo.dev selections stop before any provider call.
  assert.equal((await refused(user, "merchant-user-search", { action: "search", query: `Unknown ${letters()}` }, 503)).error,
    "Merchant search is temporarily unavailable");
  await refused(user, "merchant-user-search", {
    action: "select", query: "Synthetic Bakery", selectedSource: "logo_dev", selectedDomain: "bakery.example",
    selectedName: "Synthetic Bakery", transactionId: expense.id,
  }, 503);
  assert.deepEqual(await sqlJson(`select id from public.merchant_user_overrides where user_id = ${literal(user.id)}`), []);
  assert.equal(await expenseMerchant(other, expense.id), null);
});

test("regression: merchant-user-search maps and clears only the caller's own transaction", { timeout: 120_000 }, async () => {
  const owner = await actor();
  const intruder = await actor();
  const name = `Synthetic Grocer ${letters()}`;
  const domain = `${letters()}-grocer.example`;
  const expense = await merchantExpense(owner, name);
  const selection = {
    action: "select", query: name, selectedSource: "manual", selectedDomain: `https://www.${domain}/`,
    selectedName: "Synthetic Grocer", transactionId: expense.id,
  };
  const overrides = (userId) => sqlJson(`select action, merchant_id from public.merchant_user_overrides
    where user_id = ${literal(userId)} and evidence_type = 'user_confirmed_transaction'`);

  await refused(intruder, "merchant-user-search", selection, 404);
  assert.equal(await expenseMerchant(owner, expense.id), null);
  assert.deepEqual(await overrides(intruder.id), []);

  const mapped = await ok(owner, "merchant-user-search", selection);
  assert.equal(mapped.success, true);
  assert.equal(mapped.merchant.domain, domain, "the domain is canonicalised");
  assert.equal(await expenseMerchant(owner, expense.id), mapped.merchant.id);
  assert.deepEqual(await overrides(owner.id), [{ action: "map", merchant_id: mapped.merchant.id }]);

  // The confirmed mapping now answers the owner's search without a provider.
  const found = await ok(owner, "merchant-user-search", { action: "search", query: name, transactionId: expense.id });
  assert.deepEqual(found.candidates.map(({ id, domain: candidateDomain }) => [id, candidateDomain]), [[mapped.merchant.id, domain]]);
  const reused = await ok(owner, "merchant-user-search", { ...selection, selectedDomain: domain });
  assert.equal(reused.merchant.id, mapped.merchant.id, "a domain resolves to one merchant");

  // resolve returns a merchant for a transaction that is not saved yet.
  const resolved = await ok(owner, "merchant-user-search", {
    action: "resolve", query: name, selectedSource: "manual", selectedDomain: domain, selectedName: "Synthetic Grocer",
  });
  assert.equal(resolved.merchant.id, mapped.merchant.id);
  await refused(owner, "merchant-user-search", { ...selection, action: "manual", transactionId: undefined }, 400);

  await refused(intruder, "merchant-user-search", { action: "clear", transactionId: expense.id }, 404);
  assert.equal(await expenseMerchant(owner, expense.id), mapped.merchant.id);
  assert.deepEqual(await ok(owner, "merchant-user-search", { action: "clear", transactionId: expense.id }), { success: true });
  assert.equal(await expenseMerchant(owner, expense.id), null);
  assert.deepEqual(await overrides(owner.id), [{ action: "suppress", merchant_id: null }]);
});

test("contracts: merchant-logo-bootstrap refuses every request without the logo provider and starts nothing", { timeout: 60_000 }, async () => {
  const user = await actor();
  for (const [caller, body] of [
    [user, { action: "start" }],
    [user, { action: "next", runId: randomUUID() }],
    [null, { action: "start" }],
  ]) {
    const reply = await call(caller, "merchant-logo-bootstrap", body);
    assert.equal(reply.status, 500, reply.text);
    assert.deepEqual(reply.body, { error: "Server configuration error" });
  }
  assert.equal((await call(user, "merchant-logo-bootstrap", undefined, { method: "GET" })).status, 405);
  assert.deepEqual(await sqlJson(`select id from public.merchant_logo_bootstrap_runs where user_id = ${literal(user.id)}`), []);
});

test("contracts: categories is internal-only and keeps each phone number's categories separate", { timeout: 120_000 }, async () => {
  assert(process.env.MONEKO_LOCAL_INTERNAL_SECRET, "the runner provides a synthetic internal secret");
  const user = await actor();
  const phone = `+1555${Math.floor(1_000_000 + Math.random() * 8_999_999)}`;
  const otherPhone = `${phone}9`;
  const name = `Synthetic ${letters()}`;
  const contacts = () => sqlJson(`select phone_e164 from public.user_contacts where phone_e164 in (${literal(phone)}, ${literal(otherPhone)})`);

  for (const [caller, options] of [[user, {}], [null, {}], [user, internal("wrong-secret")]]) {
    const reply = await call(caller, "categories", { action: "add", phone, name }, options);
    assert.equal(reply.status, 403, reply.text);
  }
  assert.deepEqual(await contacts(), [], "a refused request creates no contact");
  assert.equal((await call(null, "categories", undefined, { ...internal(), method: "GET" })).status, 405);

  await refused(null, "categories", "{", 400, internal());
  assert.equal((await refused(null, "categories", { action: "add", name }, 400, internal())).error, "Missing phone");
  assert.equal((await refused(null, "categories", { action: "drop", phone }, 400, internal())).error, "Invalid action");
  assert.equal((await refused(null, "categories", { action: "add", phone }, 400, internal())).error, "Missing name");
  assert.equal((await refused(null, "categories", { action: "add", phone, name: "<script>" }, 400, internal())).error,
    "Invalid category name");
  assert.equal((await refused(null, "categories", { action: "add", phone, name: "x".repeat(41) }, 400, internal())).error,
    "Invalid category name");

  assert.deepEqual(await ok(null, "categories", { action: "add", phone, name }, internal()),
    { ok: true, message: "Category added", name });
  assert.deepEqual(await ok(null, "categories", { action: "add", phone, name }, internal()),
    { ok: true, message: "Category already exists" });
  const custom = await sqlJson(`select c.name, c.is_default from public.expense_categories c
    join public.user_contacts contact on contact.id = c.contact_id where contact.phone_e164 = ${literal(phone)}`);
  assert.deepEqual(custom, [{ name, is_default: false }]);

  const listed = await ok(null, "categories", { action: "LIST", phone }, internal());
  assert.equal(listed.ok, true);
  const defaultNames = listed.categories.filter((category) => category.is_default).map(({ name }) => name);
  assert.equal(defaultNames.length, 41);
  assert.deepEqual(defaultNames.slice(0, 6), [
    "groceries", "dining out", "coffee & snacks", "shopping", "clothing & shoes", "electronics & tech",
  ]);
  assert.equal(defaultNames.includes("gifts and donations"), false);
  assert.equal(defaultNames.includes("taxes and fees"), false);
  assert.equal(listed.categories.filter((category) => category.name === name).length, 1);
  const otherList = await ok(null, "categories", { action: "list", phone: otherPhone }, internal());
  assert.equal(otherList.categories.some((category) => category.name === name), false, "categories never cross phone numbers");
  assert.deepEqual((await contacts()).map(({ phone_e164 }) => phone_e164).sort(), [phone, otherPhone].sort());
});
