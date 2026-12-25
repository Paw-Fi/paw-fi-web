import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";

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

test("no file of the website names the address of a Supabase project", () => {
  // Like the key, the address comes from the build (VITE_SUPABASE_URL). One
  // written into the code sends a build without the setting to that project:
  // checkout named the test project, so a purchase could have gone there.
  const root = fileURLToPath(new URL("../src", import.meta.url));
  const naming = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) =>
      /[a-z0-9]{20}\.supabase\./.test(readFileSync(file, "utf8")),
    )
    .map((file) => file.slice(root.length + 1));
  assert.deepEqual(naming, []);
});

test("a build without the project's address says so and connects to nothing", () => {
  const connections = [];
  const reported = [];
  const exports = {};
  runInNewContext(
    ts
      .transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS },
      })
      .outputText.replaceAll("import.meta", "({ env: {} })"),
    {
      exports,
      process: { env: { VITE_SUPABASE_ANON_KEY: "public-key" } },
      console: { error: (message) => reported.push(message) },
      require: () => ({
        createClient: (...settings) => connections.push(settings),
        translateClient: (key) => key,
      }),
    },
  );
  assert.equal(exports.supabaseUrl, "");
  assert.deepEqual(connections, []);
  assert.ok(
    reported.includes("Missing or invalid Supabase environment variables"),
  );
});
