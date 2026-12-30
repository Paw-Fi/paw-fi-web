import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test, { mock } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import * as locales from "../src/i18n/locales.ts";
import { english, translator } from "./support/i18n.mjs";

// Runs the production reset page, auth provider and client setup with the real
// Supabase client. Only the browser and the auth server are stand-ins.

// Each loaded page has its own client, which the library warns about.
mock.method(console, "warn", () => {});

const nodeRequire = createRequire(import.meta.url);
const compiled = new Map();
const compile = (path) => {
  if (!compiled.has(path)) {
    const file = new URL(`../src/${path}`, import.meta.url);
    compiled.set(
      path,
      existsSync(file)
        ? ts
            .transpileModule(readFileSync(file, "utf8"), {
              compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                jsx: ts.JsxEmit.ReactJSX,
                target: ts.ScriptTarget.ES2022,
              },
            })
            // The public key comes from the build; the page has no fallback.
            .outputText.replaceAll("import.meta", '({ env: { VITE_SUPABASE_URL: "https://project.example.test", VITE_SUPABASE_ANON_KEY: "sb_publishable_synthetic" } })')
        : null,
    );
  }
  return compiled.get(path);
};
const SOURCES = {
  "@/lib/supabase": "lib/supabase.ts",
  "@/lib/function-region": "lib/function-region.ts",
  "@/lib/password-recovery": "lib/password-recovery.ts",
  "@/contexts/auth-context": "contexts/auth-context.tsx",
};

const ORIGIN = "https://moneko.io";
const STORED = "moneko-supabase-auth-token";
const segment = (value) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
/** A session as Supabase issues it; one per sign-in. */
const signIn = (userId, sessionId, name = "Zoë 财务") => {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const claims = {
    sub: userId,
    session_id: sessionId,
    exp: expiresAt,
    user_metadata: { name },
  };
  return {
    access_token: `${segment({ alg: "HS256" })}.${segment(claims)}.signature`,
    refresh_token: `refresh-${sessionId}`,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: expiresAt,
    user: { id: userId, email: `${userId}@example.test` },
  };
};
const recoveryHash = (session) =>
  "#" +
  new URLSearchParams({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_in: String(session.expires_in),
    expires_at: String(session.expires_at),
    token_type: "bearer",
    type: "recovery",
  });
const EXPIRED =
  "#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired";

const storage = (entries = new Map()) => ({
  entries,
  getItem: (key) => entries.get(key) ?? null,
  setItem: (key, value) => void entries.set(key, String(value)),
  removeItem: (key) => void entries.delete(key),
});
/** One browser tab. Its storage survives loading another page in it. */
const newTab = (session) => ({
  local: storage(
    new Map(session ? [[STORED, JSON.stringify(session)]] : undefined),
  ),
  session: storage(),
});

/** Loads an address in the tab and renders one production component. */
async function load(tab, address, { page = true, tokenHashes = {} } = {}) {
  const passwordChanges = [];
  const resetRequests = [];
  const visited = [];
  const navigations = [];
  let url = new URL(address, ORIGIN);
  const location = {
    get href() { return url.href; },
    set href(value) { visited.push(value); },
    get origin() { return url.origin; },
    get pathname() { return url.pathname; },
    get search() { return url.search; },
    get hash() { return url.hash; },
    set hash(value) { url.hash = value; },
  };
  const window = {
    location,
    localStorage: tab.local,
    sessionStorage: tab.session,
    history: {
      state: null,
      replaceState: (_state, _title, next) => { url = new URL(next, url); },
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (run) => setTimeout(run, 0),
    clearTimeout,
  };
  const document = { title: "", visibilityState: "visible" };
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fetch = async (input, init = {}) => {
    const request = new URL(String(input));
    const token = new Headers(init.headers).get("authorization")?.slice(7);
    const user = () => {
      const { sub } = JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
      return { id: sub, email: `${sub}@example.test` };
    };
    if (request.pathname === "/auth/v1/user" && init.method === "PUT") {
      passwordChanges.push([user().id, JSON.parse(init.body).password]);
      return reply(user());
    }
    if (request.pathname === "/auth/v1/user") return reply(user());
    if (request.pathname === "/auth/v1/verify") {
      const session = tokenHashes[JSON.parse(init.body).token_hash];
      return session
        ? reply(session)
        : reply({ code: 403, error_code: "otp_expired", msg: "expired" }, 403);
    }
    if (request.pathname === "/auth/v1/recover") {
      resetRequests.push(request.searchParams.get("redirect_to"));
      return reply({});
    }
    return reply([]);
  };
  // The Supabase client looks for the browser in the global scope. Its channel
  // to other tabs would keep this process running.
  Object.assign(globalThis, {
    window, document, localStorage: tab.local, fetch, BroadcastChannel: undefined,
  });

  const states = [];
  let effects = [];
  let index = 0;
  let dirty = true;
  const react = {
    useState(initial) {
      const slot = index++;
      states[slot] ??= {
        value: typeof initial === "function" ? initial() : initial,
      };
      return [
        states[slot].value,
        (value) => {
          states[slot].value =
            typeof value === "function" ? value(states[slot].value) : value;
          dirty = true;
        },
      ];
    },
    useEffect(run) {
      const slot = index++;
      if (states[slot]) return;
      states[slot] = {};
      effects.push(run);
    },
    createContext: () => ({ Provider: "provider" }),
    useContext: () => undefined,
  };
  const loaded = {};
  const load = (name) => {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") {
      const jsx = (type, props) => ({ type, props });
      return { jsx, jsxs: jsx, Fragment: "fragment" };
    }
    if (name === "@supabase/supabase-js") return nodeRequire(name);
    if (name === "@tanstack/react-router") {
      return {
        createFileRoute: () => (options) => ({ options }),
        useNavigate: () => (target) => navigations.push(target.to),
      };
    }
    if (name === "@/i18n/react") return { useT: translator };
    if (name === "@/i18n/locales") return locales;
    if (name === "@/i18n/client") {
      return { translateClient: english, localizeClientPath: (path) => path };
    }
    if (page && name === "@/contexts/auth-context") return { useAuth: () => ({}) };
    if (SOURCES[name]) return (loaded[name] ??= run(SOURCES[name]));
    return new Proxy({}, { get: (_target, key) => key });
  };
  const run = (path) => {
    const exports = {};
    runInNewContext(compile(path), {
      exports, window, document, URL, URLSearchParams, atob, setTimeout,
      clearTimeout, fetch, Request,
      console: { log() {}, warn() {}, error() {} },
      require: load,
    });
    return exports;
  };
  // Every page loads the client through the auth provider first.
  const { supabase } = load("@/lib/supabase");
  const Component = page
    ? run("routes/reset-password/index.tsx").Route.options.component
    : load("@/contexts/auth-context").AuthProvider;
  let tree;
  const settle = async () => {
    for (let round = 0; round < 40; round++) {
      if (dirty) {
        dirty = false;
        index = 0;
        tree = Component({ children: null });
        const pending = effects;
        effects = [];
        for (const effect of pending) effect();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  await settle();

  const nodes = (node) =>
    Array.isArray(node)
      ? node.flatMap(nodes)
      : [node, ...(node?.props ? nodes(node.props.children) : [])];
  const find = (type) => nodes(tree).filter((node) => node?.type === type);
  const text = () => nodes(tree).filter((node) => typeof node === "string").join(" ");
  return {
    supabase, passwordChanges, resetRequests, visited, navigations, find, text,
    address: () => url.pathname + url.search + url.hash,
    context: () => tree.props.value,
    choose: async (password) => {
      for (const input of find("Input"))
        input.props.onChange({ target: { value: password } });
      await settle();
      await find("form")[0].props.onSubmit({ preventDefault() {} });
      await settle();
    },
    stop: () => supabase.auth.stopAutoRefresh(),
  };
}

const cases = async (t, name, run) =>
  t.test(name, async () => {
    const pages = [];
    try {
      await run(async (...args) => {
        const page = await load(...args);
        pages.push(page);
        return page;
      });
    } finally {
      for (const page of pages) await page.stop();
    }
  });
const assertExpired = (page) => {
  assert.match(page.text(), /reset link has expired/);
  assert.deepEqual(page.find("form"), [], "no password can be entered");
  assert.deepEqual(page.passwordChanges, []);
};

const alice = () => signIn("alice", "alice-recovery");
const bob = () => signIn("bob", "bob-session");

test("the reset page changes a password only for a reset link that worked", async (t) => {
  for (const [who, session] of [
    ["nobody", undefined],
    ["the same user", signIn("alice", "alice-session")],
    ["another user", bob()],
  ]) {
    await cases(t, `a working link, with ${who} signed in`, async (open) => {
      const page = await open(newTab(session), `/reset-password${recoveryHash(alice())}`);
      await page.choose("new password");
      assert.deepEqual(page.passwordChanges, [["alice", "new password"]]);
      assert.match(page.text(), /Password Updated/);
      assert.equal(page.address(), "/reset-password", "no credentials stay in the address");
    });
    await cases(t, `a working token link, with ${who} signed in`, async (open) => {
      const page = await open(
        newTab(session),
        "/reset-password?token_hash=works&type=recovery",
        { tokenHashes: { works: alice() } },
      );
      await page.choose("new password");
      assert.deepEqual(page.passwordChanges, [["alice", "new password"]]);
      assert.equal(page.address(), "/reset-password");
    });
    for (const address of [
      `/reset-password${EXPIRED}`,
      "/reset-password?token_hash=used&type=recovery",
      "/reset-password?code=used",
      "/reset-password",
    ]) {
      await cases(t, `${address}, with ${who} signed in`, async (open) => {
        const page = await open(newTab(session), address);
        assertExpired(page);
        for (const button of page.find("Button")) button.props.onClick();
        assert.deepEqual(page.navigations, ["/forgot-password", "/login"]);
      });
    }
  }
});

test("a working link that opens another page still leads to the form", async (t) => {
  for (const address of ["/", "/auth/confirm?next=/dashboard"]) {
    await cases(t, address, async (open) => {
      const tab = newTab(bob());
      const first = await open(tab, `${address}${recoveryHash(alice())}`, { page: false });
      assert.deepEqual(first.visited, ["/reset-password"]);
      assert.equal(first.context().user.id, "alice");
      const page = await open(tab, "/reset-password");
      await page.choose("new password");
      assert.deepEqual(page.passwordChanges, [["alice", "new password"]]);
    });
  }
});

test("the form survives a reload and a renewed token, and is closed after use", async (t) => {
  await cases(t, "reload", async (open) => {
    const tab = newTab();
    await open(tab, `/reset-password${recoveryHash(alice())}`);
    tab.local.setItem(
      STORED,
      JSON.stringify({ ...signIn("alice", "alice-recovery", "Renewed") }),
    );
    const page = await open(tab, "/reset-password");
    await page.choose("new password");
    assert.equal(page.passwordChanges.length, 1);
    assertExpired(await open(tab, "/reset-password"));
  });
});

test("the password of an account that signed in meanwhile is not changed", async (t) => {
  await cases(t, "another tab", async (open) => {
    const tab = newTab();
    const page = await open(tab, `/reset-password${recoveryHash(alice())}`);
    assert.equal(page.find("form").length, 1);
    tab.local.setItem(STORED, JSON.stringify(bob()));
    await page.choose("new password");
    assertExpired(page);
  });
});

test("a reset requested in the Web settings returns to the reset page", async (t) => {
  await cases(t, "settings", async (open) => {
    const page = await open(newTab(bob()), "/dashboard/user-settings", { page: false });
    await page.context().resetPassword("bob@example.test", "/reset-password");
    assert.deepEqual(page.resetRequests, [`${ORIGIN}/reset-password`]);
  });
});

test("only the pages a sign-in returns to take a session from the address", async (t) => {
  // Whoever follows such a link would be in somebody else's account, and on
  // checkout would pay for it.
  const tokens = ({ access_token, refresh_token, expires_in, expires_at }) =>
    new URLSearchParams({ access_token, refresh_token, expires_in, expires_at, token_type: "bearer" });
  const signedIn = async (page) =>
    (await page.supabase.auth.getSession()).data.session?.user.id;
  for (const address of [
    "/checkout#",
    "/checkout?plan=plus&",
    "/de/checkout#",
    "/checkout/success#",
    // The router opens checkout for these too.
    "/Checkout#",
    "/de/Checkout#",
    "/%63heckout#",
    `${ORIGIN}//checkout#`,
    "/pricing#",
    "/dashboard#",
  ]) {
    await cases(t, `${address}…, opened by a signed-in user`, async (open) => {
      const page = await open(newTab(signIn("alice", "alice-session")), address + tokens(bob()), { page: false });
      assert.equal(await signedIn(page), "alice");
    });
    await cases(t, `${address}…, opened by nobody`, async (open) => {
      const page = await open(newTab(), address + tokens(bob()), { page: false });
      assert.equal(await signedIn(page), undefined);
    });
  }
  for (const address of [
    "/auth/callback?next=%2Fcheckout#",
    "/de/auth/callback?next=%2Fcheckout#",
    "/auth/confirm?next=%2Fdashboard#",
    // Mails sent from the Supabase dashboard open the home page.
    "/#",
    "/de#",
  ]) {
    await cases(t, `${address}… signs in`, async (open) => {
      const page = await open(newTab(), address + tokens(bob()), { page: false });
      assert.equal(await signedIn(page), "bob");
    });
  }
});
