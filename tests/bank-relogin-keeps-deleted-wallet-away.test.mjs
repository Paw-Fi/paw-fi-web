// Deleting the wallet of one bank account switches that account off. When the
// bank later asked for a new sign-in, every account of the link was switched on
// again and returned without a wallet, and both apps create a wallet for each
// of those: the deleted wallet came back. These run the real handler and the
// real account preparation; only the database and Plaid are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase, SUPABASE_JS } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const LINK = "77777777-7777-4777-8777-777777777777";
const plain = (value) => JSON.parse(JSON.stringify(value));

// As stored: the account of a deleted wallet; one the bank had closed, whose
// wallet still exists; and one whose wallet was never created.
const stored = [
  { id: "kept", status: "active", wallet: true },
  { id: "deleted-wallet", status: "disabled", wallet: false },
  { id: "closed-for-a-while", status: "disabled", wallet: true },
  { id: "no-wallet-yet", status: "active", wallet: false },
];

async function signInAgain({ relinkState = "required", selected = [] } = {}) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "rpc" && request.name === "claim_plaid_link_completion_session")
      return { data: [{ id: "session" }], error: null };
    if (request.kind === "rpc" && request.name === "complete_plaid_update_mode_v2") return { data: true, error: null };
    if (request.kind === "rpc" && request.name === "create_bank_wallets_v1") return { data: 0, error: null };
    if (request.name === "bank_connections")
      return {
        data: {
          id: LINK, user_id: USER, provider: "plaid", status: "needs_reauth", item_status: "pending_relink",
          relink_state: relinkState, household_id: null, access_token_encrypted: "encrypted", metadata: {},
        },
        error: null,
      };
    if (request.name === "bank_accounts")
      return {
        data: stored.map(({ id, status }) => ({ id, status, provider_account_id: `plaid-${id}`, plaid_account_id: `plaid-${id}`, currency: "USD" })),
        error: null,
      };
    if (request.name === "accounts") {
      const [, , ids] = request.filters.find(([method, column]) => method === "in" && column === "linked_bank_account_id");
      return {
        data: stored.filter(({ id, wallet }) => wallet && ids.includes(id))
          .map(({ id }) => ({ id: `wallet-of-${id}`, name: id, currency: "USD", linked_bank_account_id: id })),
        error: null,
      };
    }
    throw new Error(`Unexpected request ${request.kind} ${request.operation} ${request.name}`);
  });
  const fn = await loadModule("plaid-item-control/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key" },
    stubs: {
      [SUPABASE_JS]: { createClient: db.createClient },
      "shared/auth.ts": { authenticateUserOrInternal: async () => ({ success: true, userId: USER }) },
      "shared/plaid-connection-access.ts": {
        resolvePlaidConnectionAccess: async () => ({ canManage: true, canView: true }),
      },
      "shared/plaid-access.ts": { loadPlaidUserAccessState: async () => ({}), canUsePlaidBankSync: () => true },
      "shared/token-encryption.ts": { decryptSecret: async () => "access-token" },
      "shared/plaid-client.ts": {
        PLAID_PROVIDER: "plaid",
        getPlaidAccounts: async () =>
          stored.map(({ id }) => ({ account_id: `plaid-${id}`, name: id, balances: { current: 5, iso_currency_code: "USD" } })),
      },
      "shared/plaid-remove.ts": {},
      "shared/plaid-institution-logo.ts": {},
    },
  });
  const result = await fn.send(
    {
      action: "update_mode_complete", connectionId: LINK, mode: "reconnect", updateCompletionNonce: "nonce",
      selectedAccounts: selected.map((id) => ({ id: `plaid-${id}` })),
    },
    { Authorization: "Bearer user-token" },
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const [completion] = db.requests.filter(({ name }) => name === "complete_plaid_update_mode_v2");
  return {
    switchedOn: plain(completion.args.p_account_upserts).map(({ id }) => id),
    returned: result.body.accounts.map(({ id, linkedWallet }) => [id, linkedWallet?.id ?? null]),
  };
}

for (const [name, selected] of [
  ["an app that names no accounts", []],
  ["an app that names every account of the bank", stored.map(({ id }) => id)],
]) {
  test(`a new sign-in leaves the account of a deleted wallet off (${name})`, async () => {
    const { switchedOn, returned } = await signInAgain({ selected });
    assert.deepEqual(switchedOn, ["kept", "closed-for-a-while", "no-wallet-yet"]);
    assert.deepEqual(returned, [
      ["kept", "wallet-of-kept"],
      ["closed-for-a-while", "wallet-of-closed-for-a-while"],
      ["no-wallet-yet", null],
    ]);
  });
}

test("where Plaid asks which accounts to share, choosing that account brings it back", async () => {
  const { switchedOn, returned } = await signInAgain({
    relinkState: "new_accounts_available",
    selected: ["kept", "deleted-wallet"],
  });
  assert.deepEqual(switchedOn, ["kept", "deleted-wallet"]);
  assert.deepEqual(returned, [["kept", "wallet-of-kept"], ["deleted-wallet", null]]);
});
