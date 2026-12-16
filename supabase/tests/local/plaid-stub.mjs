import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

// Deterministic stand-in for the Plaid HTTP API, for live suites only. The
// runner stages synthetic PLAID_CLIENT_ID/PLAID_SECRET/PLAID_ENCRYPTION_KEY and
// MONEKO_LOCAL_PLAID_STUB_URL=http://host.docker.internal:<port>; the Edge
// runtime's shared/plaid-client.ts accepts that URL only inside the local stack.
// The stub listens on the host loopback, never on an external interface.
//
//   const stub = await startPlaidStub();
//   const item = stub.item({ accounts: [account({ id: "chk", balance: 1200 })] });
//   item.page({ added: [txn(...)] });            // one /transactions/sync page
//   item.fail("/transactions/sync", { cursor: item.cursorAt(1), error_code: "INTERNAL_SERVER_ERROR", status: 500, times: 4 });
//   const gate = item.hold("/transactions/sync"); await gate.reached; gate.release();
//   const { body, headers } = stub.webhook({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: item.itemId });
//   await stub.close();

const now = () => Math.floor(Date.now() / 1000);
const b64url = (value) => Buffer.from(value).toString("base64url");

export function plaidError(code, { type = "ITEM_ERROR", status = 400, message } = {}) {
  return {
    status,
    body: {
      error_type: type, error_code: code, error_message: message ?? `synthetic ${code}`,
      display_message: null, request_id: `stub-${randomUUID()}`,
    },
  };
}

export const plaidErrors = {
  itemLoginRequired: () => plaidError("ITEM_LOGIN_REQUIRED"),
  rateLimit: () => plaidError("RATE_LIMIT_EXCEEDED", { type: "RATE_LIMIT_EXCEEDED", status: 429 }),
  internal: () => plaidError("INTERNAL_SERVER_ERROR", { type: "API_ERROR", status: 500 }),
  mutationDuringPagination: () => plaidError("TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION", { type: "TRANSACTIONS_ERROR" }),
  invalidCursor: () => plaidError("INVALID_CURSOR", { type: "INVALID_INPUT" }),
  itemNotFound: () => plaidError("ITEM_NOT_FOUND", { type: "INVALID_INPUT" }),
};

// A Plaid account with a realistic balances block. Amounts are in major units.
export function account({ id, name = `Synthetic ${id}`, type = "depository", subtype = "checking",
  currency = "USD", current = 0, available = current, limit = null, mask = "0000", persistentId = null }) {
  return {
    account_id: id, persistent_account_id: persistentId, name, official_name: null, mask, type, subtype,
    balances: { iso_currency_code: currency, unofficial_currency_code: null, current, available, limit },
  };
}

// A Plaid transaction. Positive amounts are outflows (Plaid's sign convention).
export function txn({ id, accountId, amount, date, name = `Synthetic ${id}`, merchant = null, currency = "USD",
  pending = false, pendingId = null, primary = "GENERAL_MERCHANDISE", detailed = "GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE",
  confidence = "VERY_HIGH", code = null, channel = "in store" }) {
  return {
    transaction_id: id, account_id: accountId, amount, iso_currency_code: currency, unofficial_currency_code: null,
    date, authorized_date: date, name, merchant_name: merchant, merchant_entity_id: null, logo_url: null, website: null,
    pending, pending_transaction_id: pendingId, payment_channel: channel, transaction_type: "place",
    transaction_code: code, counterparties: [],
    personal_finance_category: { primary, detailed, confidence_level: confidence, version: "v2" },
    payment_meta: { payment_method: null, by_order_of: null, payee: null, payer: null },
  };
}

export async function startPlaidStub({ port = Number(process.env.MONEKO_LOCAL_PLAID_STUB_PORT) } = {}) {
  const clientId = process.env.MONEKO_LOCAL_PLAID_CLIENT_ID;
  const secret = process.env.MONEKO_LOCAL_PLAID_SECRET;
  assert(clientId && secret, "the runner stages synthetic Plaid credentials");
  assert(Number.isInteger(port) && port > 1024, "the runner allocates the Plaid stub port");

  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const keyId = `stub-${randomUUID()}`;
  const jwk = publicKey.export({ format: "jwk" });
  const items = new Map();
  const byAccessToken = new Map();
  const byPublicToken = new Map();
  const requests = [];

  const sameSecret = (left, right) => {
    const a = Buffer.from(String(left ?? ""));
    const b = Buffer.from(String(right ?? ""));
    return a.length === b.length && timingSafeEqual(a, b);
  };

  function itemFor(body) {
    const item = byAccessToken.get(body.access_token);
    if (!item || item.removed) return null;
    return item;
  }

  // Each item scripts its own data and faults; every response is derived from it.
  function createItem({ accounts = [], institutionId = "ins_stub", itemId = `item-${randomUUID()}` } = {}) {
    const item = {
      itemId,
      accessToken: `access-sandbox-${randomUUID()}`,
      publicToken: `public-sandbox-${randomUUID()}`,
      institutionId,
      accounts: [...accounts],
      pages: [],
      removed: false,
      faults: [],
      holds: [],
      updateStatus: "HISTORICAL_UPDATE_COMPLETE",
      // Append one /transactions/sync page; consecutive pages chain by cursor.
      page({ added = [], modified = [], removed = [] } = {}) {
        item.pages.push({ added, modified, removed: removed.map((id) => (typeof id === "string" ? { transaction_id: id } : id)) });
        return item.cursorAt(item.pages.length);
      },
      // The cursor after `count` pages were consumed; a request without a
      // cursor is treated as cursorAt(0).
      cursorAt(count) {
        return `${itemId}:cursor:${count}`;
      },
      // One-shot failures matched by path (and optionally the request cursor).
      fail(path, { cursor, times = 1, response, status, error_code, raw } = {}) {
        const reply = response ?? (raw !== undefined ? { status: status ?? 200, raw } : plaidError(error_code, { status: status ?? 400 }));
        item.faults.push({ path, cursor, remaining: times, reply });
      },
      // Holds the next matching request open until released (a real in-flight
      // Plaid call). `reached` resolves once the Edge runtime is waiting on it.
      hold(path, { cursor } = {}) {
        let reached;
        let release;
        const gate = {
          path, cursor,
          reached: new Promise((resolve) => { reached = resolve; }),
          released: new Promise((resolve) => { release = resolve; }),
          release: () => release(),
        };
        gate.onReach = reached;
        item.holds.push(gate);
        return gate;
      },
      calls(path) {
        return requests.filter((entry) => entry.path === path && entry.itemId === itemId);
      },
    };
    items.set(itemId, item);
    byAccessToken.set(item.accessToken, item);
    byPublicToken.set(item.publicToken, item);
    return item;
  }

  // Cursor N means "N pages consumed"; a request without a cursor starts at 0.
  function syncResponse(item, cursor) {
    const prefix = `${item.itemId}:cursor:`;
    const consumed = Number(cursor.slice(prefix.length));
    if (!cursor.startsWith(prefix) || !Number.isInteger(consumed) || consumed < 0 || consumed > item.pages.length) {
      return plaidErrors.invalidCursor();
    }
    const done = consumed === item.pages.length;
    const page = done ? { added: [], modified: [], removed: [] } : item.pages[consumed];
    const next = done ? consumed : consumed + 1;
    return {
      status: 200,
      body: {
        ...page,
        accounts: item.accounts,
        has_more: next < item.pages.length,
        next_cursor: item.cursorAt(next),
        transactions_update_status: item.updateStatus,
        request_id: `stub-${randomUUID()}`,
      },
    };
  }

  function route(path, body) {
    if (path === "/webhook_verification_key/get") {
      if (body.key_id !== keyId) return plaidError("INVALID_WEBHOOK_VERIFICATION_KEY_ID", { type: "INVALID_INPUT" });
      return { status: 200, body: {
        key: { alg: "ES256", kty: "EC", crv: "P-256", use: "sig", kid: keyId, x: jwk.x, y: jwk.y, created_at: now() - 60, expired_at: null },
        request_id: `stub-${randomUUID()}` } };
    }
    if (path === "/link/token/create") {
      return { status: 200, body: {
        link_token: `link-sandbox-${randomUUID()}`, expiration: new Date(Date.now() + 4 * 3600_000).toISOString(),
        request_id: `stub-${randomUUID()}` } };
    }
    if (path === "/institutions/get_by_id") {
      return { status: 200, body: { institution: { institution_id: body.institution_id, name: "Synthetic Bank", logo: null,
        primary_color: null, url: null }, request_id: `stub-${randomUUID()}` } };
    }
    if (path === "/item/public_token/exchange") {
      const item = byPublicToken.get(body.public_token);
      if (!item) return plaidError("INVALID_PUBLIC_TOKEN", { type: "INVALID_INPUT" });
      byPublicToken.delete(body.public_token); // single use
      return { status: 200, body: { access_token: item.accessToken, item_id: item.itemId, request_id: `stub-${randomUUID()}` } };
    }
    const item = itemFor(body);
    if (!item) return plaidError("INVALID_ACCESS_TOKEN", { type: "INVALID_INPUT" });
    switch (path) {
      case "/accounts/get":
        return { status: 200, body: { accounts: item.accounts,
          item: { item_id: item.itemId, institution_id: item.institutionId }, request_id: `stub-${randomUUID()}` } };
      case "/item/get":
        return { status: 200, body: { item: { item_id: item.itemId, institution_id: item.institutionId,
          webhook: null, error: null, available_products: [], billed_products: ["transactions"] },
          status: null, request_id: `stub-${randomUUID()}` } };
      case "/transactions/sync":
        return syncResponse(item, body.cursor || item.cursorAt(0));
      case "/transactions/recurring/get":
        return { status: 200, body: { inflow_streams: [], outflow_streams: [],
          updated_datetime: new Date().toISOString(), request_id: `stub-${randomUUID()}` } };
      case "/transactions/refresh":
        return { status: 200, body: { request_id: `stub-${randomUUID()}` } };
      case "/item/remove":
        item.removed = true;
        return { status: 200, body: { removed: true, request_id: `stub-${randomUUID()}` } };
      default:
        return plaidError("NOT_FOUND", { type: "INVALID_REQUEST", status: 404 });
    }
  }

  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8").on("data", (chunk) => { raw += chunk; });
    request.on("end", async () => {
      const path = new URL(request.url, "http://stub.invalid").pathname;
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
      const item = byAccessToken.get(body.access_token) ?? byPublicToken.get(body.public_token) ?? null;
      const cursor = item && path === "/transactions/sync" ? body.cursor || item.cursorAt(0) : undefined;
      requests.push({ path, itemId: item?.itemId ?? null, cursor: cursor ?? null, at: Date.now() });
      let reply;
      if (request.method !== "POST") {
        reply = plaidError("METHOD_NOT_ALLOWED", { type: "INVALID_REQUEST", status: 405 });
      } else if (!sameSecret(body.client_id, clientId) || !sameSecret(body.secret, secret)) {
        reply = plaidError("INVALID_API_KEYS", { type: "INVALID_INPUT" });
      } else {
        const matches = (entry) => entry.path === path && (entry.cursor === undefined || entry.cursor === cursor);
        const gate = item?.holds.find(matches);
        if (gate) {
          item.holds.splice(item.holds.indexOf(gate), 1);
          gate.onReach();
          await gate.released;
        }
        const fault = item?.faults.find((entry) => entry.remaining > 0 && matches(entry));
        if (fault) {
          fault.remaining -= 1;
          reply = fault.reply;
        } else {
          reply = route(path, body);
        }
      }
      if (response.destroyed) return;
      response.writeHead(reply.status, { "content-type": "application/json", "retry-after": "0" });
      response.end(reply.raw !== undefined ? reply.raw : JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  return {
    port,
    requests,
    item: createItem,
    // A webhook as Plaid delivers it: the raw body plus a Plaid-Verification
    // ES256 JWT over its SHA-256, verifiable with the key the stub serves.
    webhook(payload, { iatOffsetSeconds = 0, tamper = false } = {}) {
      const body = JSON.stringify(payload);
      const header = b64url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
      const claims = b64url(JSON.stringify({
        iat: now() + iatOffsetSeconds,
        request_body_sha256: createHash("sha256").update(body).digest("hex"),
      }));
      const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: "ieee-p1363" });
      return {
        body: tamper ? `${body.slice(0, -1)},"tampered":true}` : body,
        headers: { "Plaid-Verification": `${header}.${claims}.${b64url(signature)}` },
      };
    },
    async close() {
      for (const item of items.values()) for (const gate of item.holds) gate.release();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
