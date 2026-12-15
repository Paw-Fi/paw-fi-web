// A late transfer edit never undoes a newer confirmed change
// (update-wallet-transfer `baseline`). The real handler runs in its own vm
// realm, as in supabase/functions/_tests/wallet_transfer_time_node_test.mjs,
// against a scripted service client. Only Auth and CORS are stubbed; the
// shared account, date, time and baseline modules are the real ones.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import * as accounts from "../supabase/functions/shared/accounts.ts";
import * as dateNormalization from "../supabase/functions/shared/date-normalization.ts";
import * as editBaseline from "../supabase/functions/shared/transaction-edit-baseline.ts";
import * as transferTime from "../supabase/functions/shared/wallet-transfer-time.ts";

const functionsDir = new URL("../supabase/functions/", import.meta.url);
const ENTRY = new URL("update-wallet-transfer/index.ts", functionsDir);
const SUPABASE_JS = "https://esm.sh/@supabase/supabase-js@2.39.7";

const OWNER = "a0000000-0000-4000-8000-000000000001";
const STRANGER = "a0000000-0000-4000-8000-000000000002";
const TRANSFER_ID = "b0000000-0000-4000-8000-000000000001";
const CHECKING = "c0000000-0000-4000-8000-000000000001";
const SAVINGS = "c0000000-0000-4000-8000-000000000002";
const HOUSEHOLD = "d0000000-0000-4000-8000-000000000001";

const asOwner = { success: true, userId: OWNER };

/** The transfer as stored when this device made its edit. */
const original = {
  id: TRANSFER_ID,
  from_account_id: CHECKING,
  to_account_id: SAVINGS,
  amount_cents: 1000,
  currency: "MYR",
  date: "2026-10-01",
  time: "09:30:00",
  note: null,
  created_by_user_id: OWNER,
  household_id: null,
  created_at: "2026-10-01T01:30:00+00:00",
  updated_at: "2026-10-01T01:30:00+00:00",
};

/** The stored values this device's edit was made from. */
const baseline = {
  from_account_id: CHECKING,
  to_account_id: SAVINGS,
  amount_cents: 1000,
  currency: "MYR",
  date: "2026-10-01",
  time: "09:30:00",
  note: null,
};

/** This device's edit: RM 10.00 becomes RM 15.00, with a note. */
const edit = {
  transferId: TRANSFER_ID,
  fromAccountId: CHECKING,
  toAccountId: SAVINGS,
  amountCents: 1500,
  currency: "MYR",
  date: "2026-10-01",
  time: "09:30:00",
  note: "Rent share",
};

/** What that edit writes, exactly as before baselines existed. */
const editPatch = {
  from_account_id: CHECKING,
  to_account_id: SAVINGS,
  amount_cents: 1500,
  currency: "MYR",
  date: "2026-10-01",
  time: "09:30:00",
  note: "Rent share",
};

const wallet = (id, scope = {}) => ({
  id,
  user_id: OWNER,
  household_id: null,
  currency: "MYR",
  is_archived: false,
  ...scope,
});
const personalWallets = [wallet(CHECKING), wallet(SAVINGS)];
const sharedWallets = [
  wallet(CHECKING, { household_id: HOUSEHOLD }),
  wallet(SAVINGS, { household_id: HOUSEHOLD }),
];

/**
 * The service client the handler receives: rows by table, `select` column
 * lists projected as PostgREST returns them, and a record of every write.
 */
function scriptedDatabase({
  transfer,
  wallets,
  members = [],
  afterOwnershipRead,
  beforeUpdate,
}) {
  const tables = {
    account_transfers: [structuredClone(transfer)],
    accounts: structuredClone(wallets),
    household_members: structuredClone(members),
  };
  const updates = [];
  let transferReads = 0;
  const client = {
    from(table) {
      const filters = [];
      let columns = "*";
      let patch;
      const matching = () =>
        tables[table].filter((row) =>
          filters.every(([column, value]) => row[column] === value),
        );
      const project = (row) =>
        columns === "*"
          ? structuredClone(row)
          : Object.fromEntries(
              columns
                .split(",")
                .map((column) => [column.trim(), row[column.trim()]]),
            );
      const query = {
        select(value = "*") {
          columns = value;
          return query;
        },
        eq(column, value) {
          filters.push([column, value]);
          return query;
        },
        is(column, value) {
          return query.eq(column, value);
        },
        update(value) {
          patch = structuredClone(value);
          return query;
        },
        async maybeSingle() {
          if (patch) {
            beforeUpdate?.(tables);
            const [row] = matching();
            if (!row) return { data: null, error: null };
            updates.push(patch);
            Object.assign(row, patch);
            return { data: project(row), error: null };
          }
          const [row] = matching();
          if (table === "account_transfers" && ++transferReads === 1) {
            afterOwnershipRead?.(tables);
          }
          return { data: row ? project(row) : null, error: null };
        },
      };
      return query;
    },
  };
  return {
    client,
    updates: () => updates,
    transferReads: () => transferReads,
    storedTransfer: () => tables.account_transfers[0] ?? null,
  };
}

/** The real handler, with this service client and this Auth answer. */
async function loadHandler({ auth, db }) {
  let serve;
  const context = createContext({
    Request,
    Response,
    console,
    Deno: {
      serve(handler) {
        serve = handler;
      },
      env: { get: () => "test" },
    },
  });
  const shared = (path) => new URL(`shared/${path}`, functionsDir).href;
  const modules = new Map([
    [SUPABASE_JS, { createClient: () => db.client }],
    [shared("cors.ts"), { corsHeaders: {}, withCors: (handler) => handler }],
    [shared("auth.ts"), { authenticateUserOrInternalSecret: async () => auth }],
    [shared("accounts.ts"), accounts],
    [shared("date-normalization.ts"), dateNormalization],
    [shared("wallet-transfer-time.ts"), transferTime],
    [shared("transaction-edit-baseline.ts"), editBaseline],
  ]);
  const source = stripTypeScriptTypes(await readFile(ENTRY, "utf8"));
  const module = new SourceTextModule(source, {
    context,
    identifier: ENTRY.href,
  });
  await module.link((specifier) => {
    const exports = modules.get(
      specifier.startsWith(".") ? new URL(specifier, ENTRY).href : specifier,
    );
    if (!exports) throw new Error(`Unexpected import ${specifier}`);
    return new SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [name, value] of Object.entries(exports)) {
          this.setExport(name, value);
        }
      },
      { context },
    );
  });
  await module.evaluate();
  return async (body) => {
    const response = await serve(
      new Request("https://test.invalid/update-wallet-transfer", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
}

async function editAs(auth, db, body) {
  const invoke = await loadHandler({ auth, db });
  return invoke(body);
}

test("without a baseline the edit writes exactly as before", async () => {
  // Web, Desktop and older Mobile builds send none; a value that is not an
  // object is none either.
  const withoutBaseline = [
    {},
    { baseline: null },
    { baseline: ["amount_cents"] },
    { baseline: "1000" },
  ];
  for (const extra of withoutBaseline) {
    const db = scriptedDatabase({ transfer: original, wallets: personalWallets });
    const reply = await editAs(asOwner, db, { ...edit, ...extra });
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, {
      success: true,
      data: { ...original, ...editPatch },
    });
    assert.deepEqual(db.updates(), [editPatch]);
    // Only the ownership check reads the transfer.
    assert.equal(db.transferReads(), 1);
  }
});

test("an edit made from the stored transfer applies", async () => {
  const cases = [
    // The baseline as the client keeps it.
    [original, baseline],
    // Formatting the database does not keep is not a change.
    [
      original,
      {
        from_account_id: CHECKING.toUpperCase(),
        to_account_id: SAVINGS.toUpperCase(),
        amount_cents: "1000",
        currency: "myr",
        date: "2026-10-01T00:00:00.000",
        time: "09:30:00",
        note: "",
      },
    ],
    // Any subset of the fields.
    [original, { amount_cents: 1000 }],
    // No recorded time matches no recorded time.
    [{ ...original, time: null }, { ...baseline, time: null }],
  ];
  for (const [stored, sent] of cases) {
    const db = scriptedDatabase({ transfer: stored, wallets: personalWallets });
    const reply = await editAs(asOwner, db, { ...edit, baseline: sent });
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, {
      success: true,
      data: { ...stored, ...editPatch },
    });
    assert.deepEqual(db.updates(), [editPatch]);
  }
});

test("a replay of an edit that already applied is not a conflict", async () => {
  // The first attempt was written but its reply was lost; the outbox sends
  // the same edit with the same baseline again.
  const applied = { ...original, ...editPatch };
  const db = scriptedDatabase({ transfer: applied, wallets: personalWallets });
  const reply = await editAs(asOwner, db, { ...edit, baseline });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { success: true, data: applied });
  assert.deepEqual(db.updates(), [editPatch]);
});

test("a concurrent duplicate confirms the stored edit without a second write", async () => {
  const db = scriptedDatabase({
    transfer: original,
    wallets: personalWallets,
    beforeUpdate: ({ account_transfers }) => Object.assign(account_transfers[0], editPatch),
  });
  const reply = await editAs(asOwner, db, { ...edit, baseline });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { success: true, data: { ...original, ...editPatch } });
  assert.deepEqual(db.updates(), []);
});

test("an edit made before another device's newer change leaves that change", async () => {
  // Another device changed RM 10.00 to RM 25.00 while this device's edit,
  // made from RM 10.00, waited offline.
  const newer = {
    ...original,
    amount_cents: 2500,
    updated_at: "2026-10-02T08:00:00+00:00",
  };
  const db = scriptedDatabase({ transfer: newer, wallets: personalWallets });
  const reply = await editAs(asOwner, db, { ...edit, baseline });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, {
    success: true,
    applied: false,
    data: newer,
    conflicts: ["amount_cents"],
  });
  assert.deepEqual(db.updates(), []);
  assert.deepEqual(db.storedTransfer(), newer);
});

test("a newer change to any field the baseline names keeps the whole transfer", async () => {
  // This edit changes the amount and the note; the other device changed
  // something else. A transfer is one movement of money, so none of this
  // edit applies.
  const OTHER_WALLET = "c0000000-0000-4000-8000-000000000003";
  const cases = [
    [{ ...original, date: "2026-10-03", note: "Paid on Friday" }, ["date", "note"]],
    [{ ...original, time: null }, ["time"]],
    [{ ...original, to_account_id: OTHER_WALLET }, ["to_account_id"]],
  ];
  for (const [newer, conflicts] of cases) {
    const db = scriptedDatabase({
      transfer: newer,
      wallets: [...personalWallets, wallet(OTHER_WALLET)],
    });
    const reply = await editAs(asOwner, db, { ...edit, baseline });
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, {
      success: true,
      applied: false,
      data: newer,
      conflicts,
    });
    assert.deepEqual(db.updates(), []);
    assert.deepEqual(db.storedTransfer(), newer);
  }
});

test("a caller the checks refuse never receives the stored transfer", async () => {
  // Every stored transfer here conflicts with the baseline; only the checks
  // that already guard the write may answer.
  const newer = { ...original, amount_cents: 2500 };
  const sharedNewer = { ...newer, household_id: HOUSEHOLD };
  const signedOut = { success: false, error: "Unauthorized", statusCode: 401 };
  const refused = [
    ["signed out", signedOut, newer, personalWallets, 401],
    ["not the creator", { success: true, userId: STRANGER }, newer, personalWallets, 403],
    ["no longer in the Space", asOwner, sharedNewer, sharedWallets, 403],
    ["wallets of another Space", asOwner, newer, sharedWallets, 400],
  ];
  for (const [label, auth, transfer, wallets, status] of refused) {
    const db = scriptedDatabase({ transfer, wallets });
    const reply = await editAs(auth, db, { ...edit, baseline });
    assert.equal(reply.status, status, label);
    assert.equal(reply.body.success, false, label);
    for (const key of ["data", "applied", "conflicts"]) {
      assert.equal(Object.hasOwn(reply.body, key), false, `${label}: ${key}`);
    }
    assert.deepEqual(db.updates(), [], label);
  }

  // The same shared transfer, edited by its creator who is still a member.
  const db = scriptedDatabase({
    transfer: sharedNewer,
    wallets: sharedWallets,
    members: [
      {
        id: "e0000000-0000-4000-8000-000000000001",
        household_id: HOUSEHOLD,
        user_id: OWNER,
      },
    ],
  });
  const reply = await editAs(asOwner, db, { ...edit, baseline });
  assert.deepEqual(reply.body, {
    success: true,
    applied: false,
    data: sharedNewer,
    conflicts: ["amount_cents"],
  });
});

test("a transfer deleted after the checks is neither written nor shown", async () => {
  const db = scriptedDatabase({
    transfer: original,
    wallets: personalWallets,
    // Another device deletes it between the ownership read and this edit's
    // read of the stored values.
    afterOwnershipRead: (tables) => tables.account_transfers.splice(0),
  });
  const reply = await editAs(asOwner, db, { ...edit, baseline });
  assert.equal(reply.status, 404);
  assert.deepEqual(reply.body, {
    success: false,
    error: "Transfer not found",
    code: "NOT_FOUND",
  });
  assert.deepEqual(db.updates(), []);
});
