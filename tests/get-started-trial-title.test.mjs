// The page a person lands on after signing up (release audit S-W6). It may say
// "Your Free Trial is Ready!" only to an account whose trial is running. The
// production page runs with stand-ins for React, the router and Supabase.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { translator } from "./support/i18n.mjs";

const compiled = ts.transpileModule(
  readFileSync(new URL("../src/routes/get-started/index.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  },
).outputText;

const DAY = 24 * 60 * 60 * 1000;
const inDays = (days) => new Date(Date.now() + days * DAY).toISOString();

/** Opens the page for a signed-in account; `answer` is what reading its plan gives. */
async function open(answer) {
  const states = [];
  const effects = [];
  let index = 0;
  const query = {
    select: () => query,
    eq: () => query,
    order: () => query,
    limit: () => query,
    maybeSingle: async () => answer,
  };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: {
      useState(initial) {
        const slot = index++;
        states[slot] ??= { value: initial };
        return [states[slot].value, (value) => (states[slot].value = value)];
      },
      useEffect: (run) => effects.push(run),
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "@tanstack/react-router": {
      createFileRoute: () => (options) => ({ options }),
      useNavigate: () => () => {},
    },
    "@/i18n/react": { useT: translator },
    "@/lib/supabase": {
      supabase: {
        auth: {
          getSession: async () => ({ data: { session: { user: { id: "user-1" } } } }),
        },
        from: () => query,
      },
    },
  };
  const exports = {};
  runInNewContext(compiled, {
    exports,
    window: { location: {} },
    console: { log() {}, error() {}, warn() {} },
    require: (name) => modules[name] ?? new Proxy({}, { get: (_target, key) => key }),
  });

  const Page = exports.Route.options.component;
  const render = () => {
    index = 0;
    return Page();
  };
  render();
  effects[0]();
  await new Promise((resolve) => setImmediate(resolve));
  const tree = render();

  const read = (node) => {
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(read).join("");
    return node?.props ? read(node.props.children) : "";
  };
  const titleOf = (node) => {
    if (Array.isArray(node)) return node.map(titleOf).find(Boolean);
    if (node?.type === "h1") return read(node);
    return node?.props && titleOf(node.props.children);
  };
  return { title: titleOf(tree), text: read(tree) };
}

test("an account with a running trial reads that its trial is ready", async () => {
  const page = await open({ data: { status: "trialing", trial_end: inDays(7) } });

  assert.equal(page.title, "Your Free Trial is Ready!");
  assert.match(page.text, /You now have 7 days of full access to Moneko Plus\./);
});

for (const [who, answer] of [
  ["whose trial could not be started", { data: null }],
  ["whose trial is over", { data: { status: "trialing", trial_end: inDays(-1) } }],
  ["that already pays for Plus", { data: { status: "active", trial_end: null } }],
  ["whose plan could not be read", { data: null, error: new Error("offline") }],
]) {
  test(`an account ${who} is not told that a trial is ready`, async () => {
    const page = await open(answer);

    assert.equal(page.title, "Ready to start budgeting in Moneko?");
    assert.match(page.text, /Your account is ready\. Download the app/);
    assert.doesNotMatch(page.text, /trial/i);
  });
}
