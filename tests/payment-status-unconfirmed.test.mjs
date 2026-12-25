// The Web page a person lands on after paying (release audit L-35). When the
// payment cannot be checked, the page says so and offers to check again. It
// says "Payment Failed" only when the server says the payment is no good.
// The production page runs with stand-ins for React, the router and Supabase.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { translator } from "./support/i18n.mjs";

const compiled = ts.transpileModule(
  readFileSync(new URL("../src/routes/payment-status.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  },
).outputText;

const UNREACHABLE = {
  data: null,
  error: new Error("Edge Function returned a non-2xx status code"),
};

/** Opens the page after a checkout; `answers` are what verify-payment says, the last one for good. */
async function open(answers) {
  const states = [];
  let effects = [];
  let index = 0;
  let dirty = true;
  let checks = 0;
  let reloads = 0;
  const modules = {
    react: {
      useState(initial) {
        const slot = index++;
        states[slot] ??= { value: initial };
        return [
          states[slot].value,
          (value) => {
            if (Object.is(value, states[slot].value)) return;
            states[slot].value = value;
            dirty = true;
          },
        ];
      },
      useEffect(run, deps) {
        const slot = index++;
        const previous = states[slot]?.deps;
        if (previous && deps.every((dep, i) => Object.is(dep, previous[i]))) return;
        states[slot] = { deps };
        effects.push(run);
      },
    },
    "react/jsx-runtime": {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: "fragment",
    },
    "@tanstack/react-router": {
      createFileRoute: () => (options) => ({ options }),
      useNavigate: () => () => {},
      useSearch: () => search,
    },
    "@tanstack/react-query": {
      useQueryClient: () => queryClient,
    },
    "@/contexts/auth-context": { useAuth: () => auth },
    "@/hooks/use-prefers-reduced-motion": { usePrefersReducedMotion: () => false },
    "@/i18n/react": { useT: translator },
    "@/utils/seo": { seo: () => ({}) },
    "react-toastify": { toast: { success() {}, error() {} } },
    "@/lib/supabase": {
      supabase: {
        functions: {
          invoke: async (name, { body }) => {
            assert.deepEqual([name, body.sessionId], ["verify-payment", "cs_1"]);
            const answer = answers[Math.min(checks, answers.length - 1)];
            checks += 1;
            return answer;
          },
        },
      },
    },
  };
  // Stable between renders, as the real hooks are.
  const search = { status: "success", session_id: "cs_1", v: "token" };
  const queryClient = { invalidateQueries: async () => {} };
  const auth = { user: { id: "user-1" } };
  const exports = {};
  runInNewContext(compiled, {
    exports,
    window: { location: { reload: () => (reloads += 1) } },
    console: { log() {}, error() {}, warn() {} },
    // The page waits between two checks; the test does not.
    setTimeout: (run) => setImmediate(run),
    require: (name) =>
      modules[name] ??
      new Proxy({}, { get: (_target, key) => (key === "motion" ? { div: "div" } : key) }),
  });

  const Page = exports.Route.options.component;
  let tree;
  let quiet = 0;
  while (quiet < 20) {
    if (dirty) {
      dirty = false;
      quiet = 0;
      index = 0;
      tree = Page();
      const pending = effects;
      effects = [];
      for (const run of pending) run();
    } else {
      quiet += 1;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }

  const buttons = {};
  const read = (node) => {
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(read).join("");
    if (!node?.props) return "";
    const text = read(node.props.children);
    if (node.props.onClick) buttons[text.trim()] = node.props.onClick;
    return text;
  };
  return { text: read(tree), buttons, checks: () => checks, reloads: () => reloads };
}

test("after eight checks that could not be made, the page says it could not confirm yet", async () => {
  const page = await open([UNREACHABLE]);

  assert.equal(page.checks(), 8);
  assert.match(page.text, /We couldn't confirm your payment yet/);
  assert.match(
    page.text,
    /If you paid, your plan will be active shortly\. Check again in a moment, or contact us if it still doesn't show\./,
  );
  assert.doesNotMatch(page.text, /Payment Failed|non-2xx/);

  assert.deepEqual(Object.keys(page.buttons), ["Check Again", "Go to Dashboard"]);
  page.buttons["Check Again"]();
  assert.equal(page.reloads(), 1, "checking again asks the server anew");
});

test("a check that works on a later try confirms the payment", async () => {
  const page = await open([
    UNREACHABLE,
    UNREACHABLE,
    { data: { verified: false, message: "Payment status is unpaid" }, error: null },
    { data: { verified: true, subscription: { plan: "plus" } }, error: null },
  ]);

  assert.equal(page.checks(), 4);
  assert.match(page.text, /Payment Successful/);
  assert.doesNotMatch(page.text, /couldn't confirm|Payment Failed/);
});

test("a payment the server says is no good still says so", async () => {
  const page = await open([
    {
      data: { verified: false, error: "This payment was refunded.", code: "PAYMENT_REFUNDED" },
      error: null,
    },
  ]);

  assert.equal(page.checks(), 1);
  assert.match(page.text, /Payment Failed/);
  assert.match(page.text, /This payment was refunded\./);
  assert.deepEqual(Object.keys(page.buttons), ["Return to Pricing", "Contact Support"]);
});
