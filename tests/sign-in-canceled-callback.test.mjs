import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { translator } from "./support/i18n.mjs";

const compiled = ts.transpileModule(
  readFileSync(
    new URL("../src/routes/auth/callback/index.tsx", import.meta.url),
    "utf8",
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  },
).outputText;

/** Opens the production page that Google and Apple return to, signed out. */
async function land(search) {
  const navigations = [];
  let work;
  const modules = {
    react: {
      useEffect: (run) => (work = run),
      useRef: (current) => ({ current }),
    },
    "react/jsx-runtime": { jsx: () => null, jsxs: () => null },
    "@tanstack/react-router": {
      createFileRoute: () => (options) => ({
        ...options,
        useSearch: () => options.validateSearch({ next: "/pricing" }),
      }),
      useNavigate: () => (target) => void navigations.push(target),
    },
    "@/i18n/react": { useT: translator },
    "@/hooks/use-avatar": { useAvatar: () => ({}) },
    "@/lib/supabase": {
      supabase: {
        auth: {
          getSession: async () => ({ data: { session: null }, error: null }),
          onAuthStateChange: () => ({
            data: { subscription: { unsubscribe() {} } },
          }),
        },
      },
    },
  };
  const exports = {};
  runInNewContext(compiled, {
    exports,
    require: (name) => modules[name],
    console: { error() {} },
    URLSearchParams,
    window: {
      location: { hash: "", search },
      // The page gives a late session eight seconds; none comes here.
      setTimeout: (run) => setImmediate(run),
      clearTimeout() {},
    },
  });
  exports.Route.component();
  work();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(navigations.length, 1);
  assert.equal(navigations[0].to, "/login");
  assert.equal(navigations[0].search.redirect, "/pricing");
  return navigations[0].search.error;
}

test("pressing Cancel at Google or Apple returns to sign-in without an error", async () => {
  // Supabase passes on the provider's own word, without an error_code.
  assert.equal(
    await land("?error=access_denied&error_description="),
    undefined,
  );
  assert.equal(await land("?error=user_cancelled_authorize"), undefined);
});

test("a sign-in that Supabase refuses still says it failed", async () => {
  assert.ok(await land("?error=access_denied&error_code=signup_disabled"));
  assert.ok(await land("?error=server_error&error_description=x"));
});
