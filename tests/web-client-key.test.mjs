import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The website talks to Supabase with the project's public key. The key comes
// from the build (VITE_SUPABASE_ANON_KEY, which now holds the publishable
// key), never from the source: a key written into the code keeps being used
// after it is replaced, and stops working the day the old keys are switched
// off.

const source = readFileSync(
  new URL("../src/lib/supabase.ts", import.meta.url),
  "utf8",
);

test("the website's Supabase client carries no key in its source", () => {
  // Every legacy Supabase key is a signed token that starts with this header.
  assert.equal(source.includes("eyJhbGciOi"), false);
  assert.equal(source.includes("sb_publishable_"), false);
  assert.equal(source.includes("sb_secret_"), false);
});

test("the website's Supabase client reads its key from the build", () => {
  assert.ok(source.includes('getEnvVariable("VITE_SUPABASE_ANON_KEY")'));
});
