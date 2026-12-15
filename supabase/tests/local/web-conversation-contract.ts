import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { api, anonKey, client, unwrap } from "./actors.mjs";

assert.equal(process.env.VITE_SUPABASE_URL, api.origin);
assert.equal(process.env.VITE_SUPABASE_ANON_KEY, anonKey);
const {
  addMessage,
  createNewConversation,
  fetchConversation,
  updateConversationData,
} = await import("../../../src/services/conversation-service");

const signedIn = client();
const { user } = unwrap(
  await signedIn.auth.signInWithPassword({
    email: process.env.MONEKO_LOCAL_EMAIL!,
    password: process.env.MONEKO_LOCAL_PASSWORD!,
  }),
);
const sessionId = randomUUID();
const message = "Synthetic conversation fixture";
const timestamp = Date.UTC(2026, 9, 4, 12);
const created = await createNewConversation(signedIn, {
  userId: user.id,
  sessionId,
  model: "financial_advisor",
  initialMessages: [
    {
      chat_session_id: sessionId,
      role: "user",
      content: message,
      timestamp,
    },
  ],
});
assert(created.id);
const read = await fetchConversation(signedIn, created.id);
assert(read);
assert.equal(read.session_id, sessionId);
assert.equal(read.user_id, user.id);
assert.equal(read.model, "financial_advisor");
assert.deepEqual(
  read.messages?.map(({ content, role }) => [content, role]),
  [[message, "user"]],
);
assert.equal(new Date(read.messages![0].timestamp).getTime(), timestamp);

const updated = await updateConversationData(signedIn, {
  conversationId: created.id,
  updates: { is_active: false },
});
assert.equal(updated?.is_active, false);

const isoTimestamp = "2026-10-04T15:15:00+02:00";
const appended = await signedIn.functions.invoke(
  `chat_sessions/${created.id}`,
  {
    method: "PUT",
    body: {
      messages: [
        {
          role: "assistant",
          content: "Synthetic reply",
          timestamp: isoTimestamp,
        },
      ],
    },
  },
);
assert.ifError(appended.error);

const invalidUpdate = await signedIn.functions.invoke(
  `chat_sessions/${created.id}`,
  {
    method: "PUT",
    body: {
      is_active: true,
      messages: [
        { role: "user", content: "invalid date", timestamp: "not a date" },
      ],
    },
  },
);
assert.equal(invalidUpdate.error?.context?.status, 400);
await invalidUpdate.error?.context?.text();
const after = await fetchConversation(signedIn, created.id);
assert.equal(after?.is_active, false);
assert.deepEqual(
  after.messages?.map(({ content, timestamp }) => [
    content,
    new Date(timestamp).getTime(),
  ]),
  [
    [message, timestamp],
    ["Synthetic reply", Date.parse(isoTimestamp)],
  ],
);

const rejectedId = randomUUID();
const invalidCreate = await signedIn.functions.invoke("chat_sessions", {
  body: {
    session_id: rejectedId,
    model: rejectedId,
    messages: [{ role: "user", content: "Invalid timestamp", timestamp: 1.5 }],
  },
});
assert.equal(invalidCreate.error?.context?.status, 400);
await invalidCreate.error?.context?.text();
const rejectedSession = await signedIn.functions.invoke(
  `chat_sessions?model=${rejectedId}`,
  { method: "GET" },
);
assert.equal(rejectedSession.error?.context?.status, 404);
await rejectedSession.error?.context?.text();

const legacyTimestamp = timestamp + 86_400_000;
const legacyMessage = await addMessage(signedIn, {
  chat_session_id: created.id,
  role: "user",
  content: "Synthetic legacy write",
  timestamp: legacyTimestamp,
});
assert(legacyMessage?.id);
assert.equal(new Date(legacyMessage.timestamp).getTime(), legacyTimestamp);
assert.equal(
  (await fetchConversation(signedIn, created.id))?.messages?.at(-1)?.id,
  legacyMessage.id,
);
console.log("Web local conversation contract passed.");
