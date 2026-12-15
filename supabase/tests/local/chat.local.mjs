import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, client, unwrap } from "./actors.mjs";

async function expectStatus(request, status) {
  const { error } = await request;
  assert.equal(error?.context?.status, status, error?.message);
  assert.equal(typeof (await error.context.json()).error, "string");
}

test("contracts: legacy chat messages preserve epoch, ISO and default times for the owner", { timeout: 240_000 }, async () => {
  const { client: owner } = await actor();
  const session = unwrap(await owner.functions.invoke("chat_sessions", {
    body: { session_id: randomUUID(), model: "financial_advisor" },
  }));
  const message = {
    chat_session_id: session.id,
    role: "user",
    content: "مصروف تجريبي",
    metadata: { origin: "local-contract" },
  };
  const epoch = 0;
  const iso = "2024-02-29T13:14:15+02:00";
  for (const [timestamp, expected] of [[epoch, epoch], [iso, Date.parse(iso)]]) {
    const written = unwrap(await owner.functions.invoke("chat_messages", {
      body: { ...message, timestamp },
    }));
    assert(written.id);
    assert.equal(written.chat_session_id, session.id);
    assert.equal(Date.parse(written.timestamp), expected);
    assert.equal(written.content, message.content);
    assert.deepEqual(written.metadata, message.metadata);
  }
  const defaulted = unwrap(await owner.functions.invoke("chat_messages", {
    body: { ...message, content: "Timestamp omitted" },
  }));
  assert(Number.isFinite(Date.parse(defaulted.timestamp)));

  for (const invalid of [
    { ...message, timestamp: "2026-02-30T12:00:00Z" },
    { ...message, timestamp: 1.5 },
    { ...message, timestamp: null },
    { ...message, metadata: [] },
    { ...message, role: "invalid" },
    [message],
  ]) {
    await expectStatus(owner.functions.invoke("chat_messages", {
      method: "POST",
      body: JSON.stringify(invalid),
    }), 400);
  }

  const stored = unwrap(await owner.functions.invoke(`chat_messages/${session.id}`, { method: "GET" }));
  assert.deepEqual(stored.map(({ timestamp }) => Date.parse(timestamp)), [
    epoch, Date.parse(iso), Date.parse(defaulted.timestamp),
  ]);
});

test("contracts: chat HTTP, database reads and service-only writes enforce ownership", { timeout: 240_000 }, async () => {
  const { client: owner, id: ownerId } = await actor();
  const { client: other, id: otherId } = await actor();
  const timestamp = "2026-10-04T12:00:00Z";
  const newMessage = { content: "Private synthetic chat", role: "user", timestamp };
  const session = unwrap(await owner.functions.invoke("chat_sessions", {
    body: { user_id: otherId, session_id: randomUUID(), messages: [newMessage] },
  }));
  assert.equal(session.user_id, ownerId);
  const route = `chat_sessions/${session.id}`;
  const messagesRoute = `chat_messages/${session.id}`;
  const append = { chat_session_id: session.id, ...newMessage };
  await expectStatus(client().functions.invoke("chat_messages", { body: append }), 401);
  await expectStatus(client().functions.invoke("chat_sessions", { body: { messages: [newMessage] } }), 401);
  await expectStatus(other.functions.invoke(route, { method: "GET" }), 404);
  await expectStatus(other.functions.invoke(route, { method: "PUT", body: { is_active: false } }), 404);
  await expectStatus(other.functions.invoke(messagesRoute, { method: "GET" }), 404);
  await expectStatus(other.functions.invoke("chat_messages", { body: append }), 404);
  await expectStatus(owner.functions.invoke(route, { method: "PUT", body: { is_active: "false" } }), 400);
  await expectStatus(owner.functions.invoke(route, { method: "PUT", body: { user_id: otherId } }), 400);

  assert.deepEqual(unwrap(await other.from("chat_sessions").select("id").eq("id", session.id)), []);
  assert.deepEqual(unwrap(await other.from("chat_messages").select("id").eq("chat_session_id", session.id)), []);
  const rpc = await other.rpc("write_chat_session_v1", {
    p_actor_user_id: ownerId,
    p_existing_id: session.id,
    p_changes: { is_active: false },
    p_messages: [],
  });
  assert.equal(rpc.error?.code, "42501");

  const unchanged = unwrap(await owner.functions.invoke(route, { method: "GET" }));
  assert.equal(unchanged.is_active, true);
  assert.equal(unchanged.user_id, ownerId);
  assert.deepEqual(unchanged.messages.map(({ content }) => content), [newMessage.content]);
});
