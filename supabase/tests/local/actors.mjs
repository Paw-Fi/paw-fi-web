import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

export const api = new URL(process.env.MONEKO_LOCAL_API);
assert(api.protocol === "http:" && api.hostname === "127.0.0.1" && api.port && api.href === `${api.origin}/`,
  "A disposable loopback Supabase API is required");
export const anonKey = process.env.MONEKO_LOCAL_ANON_KEY;
assert(anonKey, "The disposable stack's anon key is required");

export function client() {
  return createClient(api.origin, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        assert.equal(new URL(request.url).origin, api.origin);
        return fetch(request, {
          redirect: "error",
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]),
        });
      },
    },
  });
}

export function unwrap(result) {
  assert.ifError(result.error);
  return result.data;
}

export async function actor() {
  const credentials = {
    email: `qa-${randomUUID()}@example.test`,
    password: randomUUID(),
  };
  unwrap(await client().auth.signUp(credentials));
  const signedIn = client();
  const { user, session } = unwrap(await signedIn.auth.signInWithPassword(credentials));
  assert(session?.access_token);
  return { client: signedIn, id: user.id, ...credentials };
}
