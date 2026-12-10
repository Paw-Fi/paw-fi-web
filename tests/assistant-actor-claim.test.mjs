import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { separateAssistantActorClaim } from "../supabase/functions/shared/assistant-actor.ts";

const victim = "00000000-0000-0000-0000-0000000000a1";

test("an assistant request can never name its own actor", () => {
  assert.deepEqual(separateAssistantActorClaim(true, victim), {
    actorUserId: null,
    claimedUserId: victim,
  });
  assert.deepEqual(separateAssistantActorClaim(true, null), {
    actorUserId: null,
    claimedUserId: null,
  });
});

test("an authenticated request keeps its existing handling of the body user id", () => {
  assert.deepEqual(separateAssistantActorClaim(false, victim), {
    actorUserId: victim,
    claimedUserId: null,
  });
});

test("save-expense resolves every assistant actor from the conversation and rejects a mismatched claim", async () => {
  const source = await readFile(
    new URL("../supabase/functions/save-expense/index.ts", import.meta.url),
    "utf8",
  );
  // The body user id is separated before any lookup uses it...
  const separated = source.indexOf("separateAssistantActorClaim(");
  const contactLookup = source.indexOf('.from("user_contacts")');
  const guestIdentity = source.indexOf("await ensureGuestIdentity(");
  const mismatch = source.indexOf("Guest account does not match this conversation");
  assert.ok(separated > 0 && separated < contactLookup);
  // ...and the conversation's account is the only source of an assistant actor.
  assert.ok(contactLookup < guestIdentity && guestIdentity < mismatch);
  assert.ok(!source.includes("detection.isGpt && normalizedIdempotencyKey ? userId"));
});
