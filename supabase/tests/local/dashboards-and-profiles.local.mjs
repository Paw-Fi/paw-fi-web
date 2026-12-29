import assert from "node:assert/strict";
import { test } from "node:test";
import { actor, call, literal, ok, refused, sql, sqlJson } from "./edge-http.mjs";

test("contracts: creator-notification-delivery-health is limited to creators granted server-side", { timeout: 120_000 }, async () => {
  const creator = await actor();
  const user = await actor();
  await refused(null, "creator-notification-delivery-health", {}, 401);
  assert.equal((await refused(user, "creator-notification-delivery-health", {}, 403)).error, "Forbidden");
  assert.equal((await call(user, "creator-notification-delivery-health", undefined, { method: "GET" })).status, 405);

  // A user cannot grant themselves the creator flag.
  const escalation = await user.client.from("users").update({ is_creator: true }).eq("id", user.id);
  assert(escalation.error === null || escalation.error.code === "42501", JSON.stringify(escalation.error));
  assert.deepEqual(await sqlJson(`select is_creator from public.users where id = ${literal(user.id)}`), [{ is_creator: false }]);
  await refused(user, "creator-notification-delivery-health", {}, 403);

  // Creator access is granted by Moneko staff, outside any client.
  await sql(`update public.users set is_creator = true where id = ${literal(creator.id)}`);
  const health = await ok(creator, "creator-notification-delivery-health", {});
  assert.equal(health.success, true);
  assert.equal(health.checks.database.status, "ready");
  assert.equal(health.checks.firebase.status, "ready", "the made-up push credentials in stack-config.mjs");
  assert.equal(typeof health.queue.unsent, "number");
  assert.equal(typeof health.devices.total, "number");
  for (const id of [creator.id, user.id]) {
    assert.equal(JSON.stringify(health).includes(id), false, "health data is aggregate only");
  }

  const insecure = await call(creator, "creator-notification-delivery-health", {}, { headers: { origin: "http://moneko.io" } });
  assert.equal(insecure.status, 403);
  assert.equal(insecure.body.error, "HTTPS required");

  await sql(`update public.users set is_creator = false where id = ${literal(creator.id)}`);
  await refused(creator, "creator-notification-delivery-health", {}, 403);
});
