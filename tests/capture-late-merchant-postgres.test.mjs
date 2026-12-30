// A captured payment that gets its merchant (logo) after it was saved, on the
// real schema: the row and the update are the ones save-wallet-transaction
// sends, the triggers the shipped ones.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { captureTimeline, MERCHANT, USER } from "./capture-timeline-harness.mjs";
import { fullSchema } from "./full-schema-postgres.mjs";

const OTHER_MERCHANT = "55555555-5555-4555-8555-555555555555";

const literal = (value) =>
  value !== null && typeof value === "object" ? JSON.stringify(value) : value;

async function insertRow(db, row) {
  const columns = Object.keys(row);
  const { rows: [saved] } = await db.query(
    `insert into public.expenses (${columns.join(", ")})
     values (${columns.map((_, index) => `$${index + 1}`).join(", ")}) returning *`,
    columns.map((column) => literal(row[column])),
  );
  return saved;
}

/** The update as PostgREST runs it: its values, and every filter it sends. */
async function applyUpdate(db, id, { value, filters }) {
  const args = [];
  const arg = (item) => `$${args.push(item)}`;
  const set = Object.entries(value).map(([column, item]) => `${column} = ${arg(item)}`);
  const where = filters.map(([method, column, expected]) => {
    const [json, key] = column.split("->>");
    const target = key ? `${json} ->> '${key}'` : column;
    if (method === "is") return `${target} is null`;
    assert.equal(method, "eq");
    return `(${target})::text = ${arg(column === "id" ? id : expected)}`;
  });
  const { rows } = await db.query(
    `update public.expenses set ${set.join(", ")} where ${where.join(" and ")} returning id`,
    args,
  );
  return rows.length;
}

test("a merchant that arrives after the save leaves the same transaction as one known before, and never undoes a change made since", async (t) => {
  const db = await fullSchema(t);
  await db.query("insert into auth.users (id, email) values ($1, 'person@example.invalid')", [USER]);
  for (const [id, name] of [[MERCHANT, "Albert"], [OTHER_MERCHANT, "Other shop"]])
    await db.query(
      `insert into public.merchants (id, canonical_name, normalized_name, domain, confidence, resolution_source)
       values ($1, $2, lower($2), $3, 1, 'logo_dev_search')`,
      [id, name, `${id.slice(0, 4)}.example`],
    );
  const capture = async (models) => {
    const run = await (await captureTimeline({ db: 10, models })).applePay();
    assert.equal(run.status, 200, run.logText());
    // The wallet, the contact and the claim of the request play no part here.
    const { account_id, contact_id, wallet_capture_idempotency_key, ...row } = run.expense;
    return { row, update: run.patches[0] };
  };
  const late = await capture({ merchantSource: 1000 });
  const known = await capture({ category: 1000 });
  const save = (row) => insertRow(db, { ...row, id: randomUUID() });
  const read = async (id) => {
    const { rows: [row] } = await db.query("select * from public.expenses where id = $1", [id]);
    const { rows: [{ jobs }] } = await db.query(
      "select count(*)::int as jobs from public.merchant_resolution_jobs where transaction_id = $1", [id]);
    return { row, jobs };
  };
  const identity = ({ row, jobs }) => ({
    merchant: row.merchant,
    merchant_id: row.merchant_id,
    merchant_structured_name: row.merchant_structured_name,
    user_overrides: row.user_overrides,
    jobs,
  });

  // The same transaction in the end, and nothing left for the merchant worker.
  const before = await read((await save(known.row)).id);
  const saved = await save(late.row);
  assert.equal(await applyUpdate(db, saved.id, late.update), 1);
  const after = await read(saved.id);
  assert.deepEqual(identity(after), identity(before));
  assert.deepEqual(identity(after), {
    merchant: "Albert",
    merchant_id: MERCHANT,
    merchant_structured_name: "Albert",
    user_overrides: {},
    jobs: 0,
  });
  // A device that already has the transaction gets it again.
  assert.ok(BigInt(after.row.sync_revision) > BigInt(saved.sync_revision));
  assert.equal(after.row.amount_cents, saved.amount_cents);

  // What the user did in between stays.
  for (const [name, change, expected] of [
    ["chose another merchant", ["merchant_id = $2, merchant_structured_name = 'Other shop'", OTHER_MERCHANT], OTHER_MERCHANT],
    ["renamed the merchant", ["merchant = $2, merchant_structured_name = $2", "Corner shop"], null],
    ["deleted the transaction", ["deleted_at = $2", new Date().toISOString()], null],
  ]) {
    const { id } = await save(late.row);
    await db.query(`update public.expenses set ${change[0]} where id = $1`, [id, change[1]]);
    const edited = await read(id);
    assert.equal(await applyUpdate(db, id, late.update), 0, name);
    const kept = await read(id);
    assert.deepEqual(kept, edited, name);
    assert.equal(kept.row.merchant_id, expected, name);
  }
});
