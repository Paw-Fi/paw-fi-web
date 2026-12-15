import assert from "node:assert/strict";
import { test } from "node:test";
import { actor, call, grantPlus, ok, refused, sql } from "./edge-http.mjs";

test("contracts: currency-rates serves the stored snapshot without contacting the provider", { timeout: 60_000 }, async () => {
  const user = await actor();
  // A fresh snapshot is the provider boundary: the function only fetches when
  // the stored quote is older than its 12-hour lifetime.
  await sql(`
    insert into public.currency_rate_snapshots (base_currency, rates, source, source_updated_at, fetched_at, expires_at, updated_at)
    values ('USD', '{"USD":1,"EUR":0.912345678,"JPY":157.123456,"IQD":1310.5}', 'open.er-api.com',
      now() - interval '1 hour', now(), now() + interval '12 hours', now())
    on conflict (base_currency) do update set rates = excluded.rates, fetched_at = excluded.fetched_at,
      expires_at = excluded.expires_at, source_updated_at = excluded.source_updated_at, updated_at = excluded.updated_at;
  `);
  for (const method of ["GET", "POST"]) {
    const rates = await ok(user, "currency-rates", method === "POST" ? {} : undefined, { method });
    assert.equal(rates.ok, true);
    assert.equal(rates.baseCurrency, "USD");
    assert.equal(rates.isStale, false);
    assert.deepEqual(rates.rates, { USD: 1, EUR: 0.912345678, JPY: 157.123456, IQD: 1310.5 }, "precision is preserved");
    assert(Date.parse(rates.expiresAt) > Date.now());
  }
  assert.equal((await call(user, "currency-rates", undefined, { method: "DELETE" })).status, 405);
});

test("contracts: subscription catalog and status reads are signed-in and platform-scoped", { timeout: 90_000 }, async () => {
  const user = await actor();
  const plus = await actor();
  await sql(`
    delete from public.subscription_products where store_product_id like 'qa.%';
    insert into public.subscription_products (platform, plan, billing_interval, store_product_id, display_name, sort_order, is_active)
    values ('ios', 'plus', 'yearly', 'qa.plus.yearly', 'Plus yearly', 2, true),
           ('ios', 'plus', 'monthly', 'qa.plus.monthly', 'Plus monthly', 1, true),
           ('ios', 'plus', 'monthly', 'qa.plus.retired', 'Retired', 0, false),
           ('android', 'plus', 'monthly', 'qa.android.monthly', 'Plus monthly', 1, true);
  `);
  const products = async (body, method = "POST") => {
    const reply = await ok(user, "get-subscription-products", body, { method });
    return JSON.stringify(reply);
  };
  const ios = await products({ platform: "ios" });
  assert(ios.includes("qa.plus.monthly") && ios.includes("qa.plus.yearly"));
  assert.equal(ios.includes("qa.plus.retired"), false, "inactive products are not offered");
  assert.equal(ios.includes("qa.android.monthly"), false, "products are platform-scoped");
  assert(ios.indexOf("qa.plus.monthly") < ios.indexOf("qa.plus.yearly"), "sort order is preserved");
  const viaGet = await call(user, "get-subscription-products?platform=android", undefined, { method: "GET" });
  assert.equal(viaGet.status, 200);
  assert(viaGet.text.includes("qa.android.monthly"));
  await refused(user, "get-subscription-products", { platform: "windows" }, 400);
  assert.equal((await call(null, "get-subscription-products", { platform: "ios" })).status, 401);

  const freeStatus = await call(user, "get-subscription", undefined, { method: "GET" });
  assert.equal(freeStatus.status, 200, freeStatus.text);
  assert.notEqual(freeStatus.body?.subscription?.plan, "plus");
  await grantPlus(plus.id);
  const plusStatus = await call(plus, "get-subscription", undefined, { method: "GET" });
  assert.equal(plusStatus.status, 200, plusStatus.text);
  assert.equal(plusStatus.body.subscription.plan, "plus");
  assert.equal(plusStatus.body.subscription.status, "active");
  assert.equal(plusStatus.body.subscription.billing_interval, "monthly");
  assert.equal(JSON.stringify(freeStatus.body).includes(plus.id), false);
});
