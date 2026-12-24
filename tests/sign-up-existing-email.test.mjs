import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { translator } from "./support/i18n.mjs";

const compiled = ts
  .transpileModule(
    readFileSync(
      new URL(
        "../src/components/auth/shadcn-sign-up-form.tsx",
        import.meta.url,
      ),
      "utf8",
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
      },
    },
  )
  .outputText.replaceAll("import.meta", "({ env: {} })");

const EMAIL = "zoë@example.test";
const sentAt = "2026-12-23T10:00:00Z";
// Supabase makes up a user for an email that already has an account, and sends
// no code. Only the empty identities tell the two answers apart.
const answers = {
  "new email": { identities: [{ provider: "email" }] },
  "existing email": { identities: [] },
};

/** Signs up on the production form and returns the page that asks for the code. */
async function signUp(user, variant) {
  const states = [];
  const requests = [];
  let index = 0;
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: {
      // Only the validation rules are memoized; this form is not validated.
      useMemo: () => null,
      useState(initial) {
        const slot = index++;
        states[slot] ??= { value: initial };
        return [
          states[slot].value,
          (value) => {
            states[slot].value =
              typeof value === "function" ? value(states[slot].value) : value;
          },
        ];
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "react-hook-form": {
      useForm: () => ({
        handleSubmit: (send) => () =>
          send({ fullName: "Zoë", email: EMAIL, password: "Passw0rd" }),
        reset() {},
      }),
    },
    "@hookform/resolvers/zod": { zodResolver: () => undefined },
    "@tanstack/react-router": { Link: "a", useNavigate: () => () => {} },
    "@/i18n/react": { useT: translator },
    "@/contexts/auth-context": {
      useAuth: () => ({
        isLoading: false,
        signUp: async (...args) => {
          requests.push(args);
          return {
            success: true,
            data: {
              session: null,
              user: { ...user, confirmation_sent_at: sentAt },
            },
          };
        },
      }),
    },
  };
  const schema = new Proxy(() => schema, { get: () => schema });
  modules.zod = { z: schema };
  const exports = {};
  runInNewContext(compiled, {
    exports,
    console: { log() {}, error() {} },
    require: (name) =>
      modules[name] ?? new Proxy({}, { get: (_target, key) => key }),
  });
  const render = () => {
    index = 0;
    return exports.ShadcnSignUpForm({ redirectUrl: "/pricing", variant });
  };
  const nodes = (node) =>
    Array.isArray(node)
      ? node.flatMap(nodes)
      : [node, ...(node?.props ? nodes(node.props.children) : [])];
  const form = nodes(render()).find((node) => node?.type === "form");
  await form.props.onSubmit();
  const page = nodes(render());
  return {
    requests: requests.length,
    text: page.filter((node) => typeof node === "string").join(" "),
    signIn: page.find((node) => node?.type === "a")?.props,
  };
}

for (const variant of ["plain", "card"])
  test(`the code step of the ${variant} form offers sign-in, the same way for every email`, async () => {
    const pages = [];
    for (const user of Object.values(answers))
      pages.push(await signUp(user, variant));
    const [added, existing] = pages;
    assert.match(existing.text, /Verify Your Email/);
    assert.match(existing.text, /Already have an account\?/);
    assert.equal(existing.signIn.to, "/login");
    assert.equal(existing.signIn.search.redirect, "/pricing");
    assert.equal(existing.text, added.text);
    // Nothing extra is asked either, which could be timed.
    assert.deepEqual([existing.requests, added.requests], [1, 1]);
  });
