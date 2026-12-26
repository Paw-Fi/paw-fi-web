import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import * as functionRegion from "../src/lib/function-region.ts";
import { translator } from "./support/i18n.mjs";

const compiled = ts
  .transpileModule(
    readFileSync(
      new URL("../src/routes/checkout/index.tsx", import.meta.url),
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

const APP_LINK = "moneko://payment";
const UNSAFE = [
  "https://evil.example",
  "javascript:alert(document.cookie)//",
  "moneko://payment.evil.example",
  "moneko://payment?status=success&x=",
  "moneko://import-review/1",
  " moneko://payment",
  "MONEKO://payment",
  ["https://evil.example"],
];

/** Runs the production page and records every address it sends the browser to. */
async function open(
  search,
  {
    user = { id: "user-1" },
    paymentStatus,
    answer = { checkoutUrl: "https://checkout.stripe.com/x" },
  } = {},
) {
  const visited = [];
  const requests = [];
  const forms = [];
  let scripts = 0;
  const addresses = [];
  const signIns = [];
  const navigations = [];
  const states = [];
  let effects = [];
  let index = 0;
  let dirty = true;
  const location = {
    origin: "https://moneko.io",
    reload() {},
    set href(value) {
      visited.push(value);
    },
  };
  const script = {};
  const modules = {
    react: {
      useState(initial) {
        const slot = index++;
        states[slot] ??= {
          value: typeof initial === "function" ? initial() : initial,
        };
        return [
          states[slot].value,
          (value) => {
            const next =
              typeof value === "function" ? value(states[slot].value) : value;
            if (Object.is(next, states[slot].value)) return;
            states[slot].value = next;
            dirty = true;
          },
        ];
      },
      useEffect(run, deps) {
        const slot = index++;
        const previous = states[slot]?.deps;
        if (previous && deps.every((dep, i) => Object.is(dep, previous[i])))
          return;
        states[slot] = { deps };
        effects.push(run);
      },
      useRef: (current) => (states[index++] ??= { current }),
    },
    "react/jsx-runtime": {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: "fragment",
    },
    "@tanstack/react-router": {
      createFileRoute: () => (options) => ({ options }),
      useNavigate: () => navigate,
      useSearch: () => search,
    },
    "@/contexts/auth-context": { useAuth: () => auth },
    "@/hooks/use-prefers-reduced-motion": {
      usePrefersReducedMotion: () => false,
    },
    "@/i18n/react": { useT: translator },
    "@/utils/seo": { seo: () => [] },
    "@/lib/regional-pricing": { detectRegionalPricingCountry: () => "IE" },
    "@/data/regional-pricing.generated": {
      getRegionalPricingMarket: () => ({ currencyCode: "EUR" }),
    },
    "@/lib/function-region": functionRegion,
    "@/lib/supabase": {
      supabaseUrl: "https://api.example",
      supabase: {
        auth: {
          getSession: async () => ({
            data: { session: { user: { id: "user-1" } } },
          }),
          setSession: async (session) => {
            signIns.push(session);
            return { error: null };
          },
          signOut: async () => ({ error: null }),
        },
      },
    },
  };
  const navigate = (target) => navigations.push(target);
  const auth = { user, isLoading: false };
  const elements = ({ clientSecret }) => ({
    create: () => ({ mount: () => forms.push(clientSecret) }),
  });
  const window = { location, Stripe: () => ({ elements }) };
  const exports = {};
  runInNewContext(compiled, {
    exports,
    window,
    URLSearchParams,
    encodeURIComponent,
    console: { log() {}, error() {}, warn() {} },
    document: {
      createElement: () => script,
      body: { appendChild: () => scripts++, removeChild() {} },
    },
    fetch: async (url, init) => {
      addresses.push(url);
      requests.push(JSON.parse(init.body));
      // The session is read and announced, so the same user arrives twice.
      if (requests.length === 1) {
        auth.user = { ...user };
        dirty = true;
      }
      for (let round = 0; round < 5; round++)
        await new Promise((resolve) => setImmediate(resolve));
      return { ok: true, json: async () => answer };
    },
    require: (name) =>
      modules[name] ??
      new Proxy(
        {},
        {
          get: (_target, key) =>
            key === "motion" ? { div: "div", section: "section" } : key,
        },
      ),
  });

  const Page = exports.Route.options.component;
  let tree;
  const settle = async () => {
    for (let round = 0; round < 30; round++) {
      if (dirty) {
        dirty = false;
        index = 0;
        tree = Page();
        const pending = effects;
        effects = [];
        for (const run of pending) run();
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  await settle();
  script.onload?.();
  await settle();
  if (paymentStatus) {
    // Show each result page, including those reached without a status link.
    const slot = states.find((state) =>
      ["idle", "processing", "success", "failed", "canceled"].includes(
        state?.value,
      ),
    );
    slot.value = paymentStatus;
    dirty = true;
    await settle();
  }
  const buttons = [];
  let text = "";
  const collect = (node) => {
    if (typeof node === "string") text += node;
    if (Array.isArray(node)) return node.forEach(collect);
    if (!node?.props) return;
    if (node.props.onClick) buttons.push(node);
    collect(node.props.children);
  };
  collect(tree);
  for (const button of buttons) button.props.onClick();
  return {
    visited,
    requests,
    addresses,
    signIns,
    navigations,
    text,
    scripts,
    forms,
  };
}

const statuses = ["success", "failed", "canceled", undefined];

test("the checkout page never opens an address taken from the link", async () => {
  for (const redirectUrl of UNSAFE)
    for (const status of statuses)
      for (const source of ["mobile", undefined])
        for (const paymentStatus of ["success", "failed", "canceled", "idle"]) {
          const { visited, requests } = await open(
            { status, source, redirectUrl, plan: "plus", session_id: "cs_1" },
            { paymentStatus },
          );
          const label = JSON.stringify({ redirectUrl, status, source });
          assert.deepEqual(
            visited.filter((url) => url !== "https://checkout.stripe.com/x"),
            [],
            label,
          );
          for (const { successUrl, cancelUrl } of requests)
            for (const url of [successUrl, cancelUrl]) {
              assert.ok(url.startsWith("https://moneko.io/checkout?"), label);
              assert.ok(!url.includes("redirectUrl"), label);
            }
        }
});

test("a payment started in the app returns to it on every outcome", async () => {
  const search = {
    source: "mobile",
    redirectUrl: APP_LINK,
    plan: "plus",
    session_id: "cs_1",
    v: "nonce",
  };
  const first = async (status) =>
    (await open({ ...search, status })).visited[0];
  assert.equal(
    await first("success"),
    "moneko://payment?status=success&session_id=cs_1&v=nonce&plan=plus",
  );
  assert.equal(
    await first("failed"),
    "moneko://payment?status=failed&plan=plus&error=Payment%20failed",
  );
  assert.equal(
    await first("canceled"),
    "moneko://payment?status=canceled&plan=plus",
  );
  // Buttons shown when the page itself does not redirect.
  const refused = await open(search);
  assert.deepEqual(refused.visited, [
    "moneko://payment?status=error&message=Mobile%20checkout%20must%20be%20started%20from%20the%20app.%20Please%20return%20to%20Moneko%20and%20try%20again.",
  ]);
});

test("a link never signs anyone in at checkout", async () => {
  // Whoever follows it would pay for the account of the person who made it.
  const tokens = { accessToken: "a", refreshToken: "r", userId: "stranger" };
  const signedIn = await open({ plan: "plus", ...tokens });
  assert.deepEqual(signedIn.signIns, []);
  assert.deepEqual(
    signedIn.requests.map((request) => request.userId),
    ["user-1"],
  );
  const signedOut = await open({ plan: "plus", ...tokens }, { user: null });
  assert.deepEqual([signedOut.signIns, signedOut.requests], [[], []]);
  assert.equal(signedOut.navigations[0].to, "/register");
  // An app's checkout starts in the app, with or without tokens.
  const app = await open({ plan: "plus", source: "mobile", ...tokens });
  assert.deepEqual([app.signIns, app.requests], [[], []]);
  assert.match(app.text, /must be started from the app/);
});

test("a checkout on the Web keeps its own return pages", async () => {
  const { visited, requests } = await open({ plan: "plus" });
  assert.deepEqual(visited, ["https://checkout.stripe.com/x"]);
  assert.match(requests[0].successUrl, /^https:\/\/moneko\.io\/checkout\?/);
  const done = await open({ status: "success", session_id: "cs_1" });
  assert.equal(done.navigations[0].to, "/payment-status");
});

test("a payment on Stripe's page starts once and does not wait for Stripe's script", async () => {
  const { requests, visited, scripts } = await open({ plan: "plus" });
  assert.equal(requests.length, 1);
  assert.deepEqual(visited, ["https://checkout.stripe.com/x"]);
  assert.equal(scripts, 0);
});

test("a payment form inside the page still gets Stripe's script first", async () => {
  const { visited, scripts, forms } = await open(
    { plan: "plus" },
    { answer: { clientSecret: "secret" } },
  );
  assert.deepEqual([visited, scripts, forms], [[], 1, ["secret"]]);
});

test("a payment is started in the project the website is built for", async () => {
  const { addresses } = await open({ plan: "plus" });
  assert.deepEqual(addresses, [
    "https://api.example/functions/v1/create-checkout-session?forceFunctionRegion=us-east-1",
  ]);
});

test("a Web address alone never makes the page say a payment worked", async () => {
  for (const session_id of [undefined, "cs_1"])
    for (const source of [undefined, "mobile"]) {
      const { navigations, visited, text } = await open({
        status: "success",
        session_id,
        source,
      });
      assert.ok(!text.includes("Payment Successful"), text);
      assert.deepEqual(visited, []);
      assert.equal(navigations.length, 1);
      assert.equal(navigations[0].to, "/payment-status");
      // Without a session there is nothing to check, so it stays "pending".
      assert.equal(navigations[0].search.session_id, session_id);
    }
});
