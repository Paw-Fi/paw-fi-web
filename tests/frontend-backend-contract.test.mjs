// Contract check between the apps and this backend.
//
// Every Edge Function, database function (with the argument names passed),
// table and storage bucket that moneko-mobile and moneko-desktop reach must
// exist here. The same holds for database functions called by the Edge
// Functions themselves. A rename or removal on one side without the other
// fails this test instead of failing for users.
//
// The apps are read from the sibling checkouts (../moneko-mobile,
// ../moneko-desktop); their checks are skipped when a checkout is absent.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../", import.meta.url));
const workspace = join(web, "..");
const functionsDir = join(web, "supabase", "functions");
const migrationsDir = join(web, "supabase", "migrations");

// Reached by a client or a function, but created by no migration in this
// repository. Release preflight check 2b (07_release_preflight.sql) lists
// whether each exists in the target database.
const NOT_CREATED_BY_MIGRATIONS = new Set([
  "app_version_config",
  "onboarding_flow_events",
  "upsert_onboarding_flow_session_checkpoint",
]);

const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", ".dart_tool", "test", "tests",
  "test-support", "_tests", "__tests__",
]);

function sourceFiles(root, extensions) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name));
      } else if (
        extensions.some((ext) => entry.name.endsWith(ext)) &&
        // Desktop tests run *.worker.ts files in a process of their own.
        !/(_test\.dart|\.(test|worker)\.[cm]?[jt]sx?|\.g\.dart|\.freezed\.dart)$/.test(entry.name)
      ) {
        files.push(join(dir, entry.name));
      }
    }
  };
  if (existsSync(root)) walk(root);
  return files;
}

// Line comments end the meaningful text of a line ("user's" in a comment would
// otherwise open a string). A "//" inside a URL follows ":" and is kept.
const stripLineComments = (text) => text.replace(/(^|[\s;{}(),])\/\/[^\n]*/g, "$1");

// ── Backend catalogue ──────────────────────────────────────────────────────

const stripSqlComments = (sql) =>
  sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");

function closingParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const ch of text) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

const ALIASES = {
  int: "integer", int4: "integer", int8: "bigint", bool: "boolean",
  timestamptz: "timestamp with time zone", varchar: "character varying",
  decimal: "numeric", float8: "double precision",
};
const normType = (type) => {
  const t = type.toLowerCase().replace(/"?public"?\./g, "").replace(/\(.*?\)/g, "").trim();
  return ALIASES[t] ?? t;
};

function parseParams(argText) {
  return splitTopLevel(argText).map((arg) => {
    let tokens = arg.split(/\s+/);
    let mode = "in";
    if (["in", "out", "inout", "variadic"].includes(tokens[0].toLowerCase())) {
      mode = tokens[0].toLowerCase();
      tokens = tokens.slice(1);
    }
    const hasDefault = /\bdefault\b|=/i.test(arg);
    const body = tokens.join(" ").split(/\bdefault\b|=/i)[0].trim().split(/\s+/);
    const named = body.length >= 2;
    return {
      name: named ? body[0].replace(/"/g, "") : null,
      type: normType(named ? body.slice(1).join(" ") : body.join(" ")),
      mode,
      hasDefault,
    };
  });
}

function backendCatalogue() {
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql"));
  // Unversioned baseline files first, then versions in order.
  const ordered = [
    ...files.filter((f) => !/^\d{8}/.test(f)).sort(),
    ...files.filter((f) => /^\d{8}/.test(f)).sort(),
  ];
  const functions = new Map(); // name -> Map(signatureKey -> params)
  const relations = new Set();
  const buckets = new Set();
  const id = String.raw`(?:"?public"?\.)?"?([a-z0-9_]+)"?`;
  for (const file of ordered) {
    const sql = stripSqlComments(readFileSync(join(migrationsDir, file), "utf8"));
    const events = [];
    for (const m of sql.matchAll(new RegExp(String.raw`create\s+(?:or\s+replace\s+)?function\s+${id}\s*\(`, "gi"))) {
      const open = m.index + m[0].length - 1;
      events.push({ at: m.index, kind: "create", name: m[1].toLowerCase(), args: sql.slice(open + 1, closingParen(sql, open)) });
    }
    for (const m of sql.matchAll(new RegExp(String.raw`drop\s+function\s+(?:if\s+exists\s+)?${id}\s*(?:\(([^;]*?)\))?\s*(?:cascade|restrict)?\s*;`, "gi"))) {
      events.push({ at: m.index, kind: "drop", name: m[1].toLowerCase(), args: m[2] });
    }
    for (const m of sql.matchAll(new RegExp(String.raw`create\s+(?:unlogged\s+)?(?:table|(?:or\s+replace\s+)?(?:materialized\s+)?view)\s+(?:if\s+not\s+exists\s+)?${id}`, "gi"))) {
      events.push({ at: m.index, kind: "relation", name: m[1].toLowerCase() });
    }
    for (const m of sql.matchAll(new RegExp(String.raw`drop\s+(?:table|(?:materialized\s+)?view)\s+(?:if\s+exists\s+)?${id}`, "gi"))) {
      events.push({ at: m.index, kind: "drop-relation", name: m[1].toLowerCase() });
    }
    for (const m of sql.matchAll(new RegExp(String.raw`alter\s+table\s+(?:if\s+exists\s+)?${id}\s+rename\s+to\s+"?([a-z0-9_]+)"?`, "gi"))) {
      events.push({ at: m.index, kind: "rename", name: m[1].toLowerCase(), to: m[2].toLowerCase() });
    }
    for (const m of sql.matchAll(/storage\.buckets\s*\(([^)]*)\)\s*values\s*/gi)) {
      const idColumn = m[1].split(",").findIndex((column) => column.trim().toLowerCase() === "id");
      if (idColumn < 0) continue;
      let tuple = sql.slice(m.index + m[0].length);
      while (tuple.startsWith("(")) {
        const end = balancedEnd(tuple, 0);
        if (end < 0) break;
        const bucket = splitTopLevel(tuple.slice(1, end))[idColumn]?.trim();
        if (bucket?.startsWith("'") && bucket.endsWith("'")) buckets.add(bucket.slice(1, -1));
        tuple = tuple.slice(end + 1).trimStart();
        if (!tuple.startsWith(",")) break;
        tuple = tuple.slice(1).trimStart();
      }
    }
    for (const event of events.sort((a, b) => a.at - b.at)) {
      if (event.kind === "create") {
        const params = parseParams(event.args).filter((p) => p.mode !== "out");
        const key = params.map((p) => p.type).join(",");
        if (!functions.has(event.name)) functions.set(event.name, new Map());
        functions.get(event.name).set(key, params);
      } else if (event.kind === "drop" && functions.has(event.name)) {
        if (event.args == null) functions.delete(event.name);
        else {
          const key = parseParams(event.args).filter((p) => p.mode !== "out").map((p) => p.type).join(",");
          functions.get(event.name).delete(key);
          if (functions.get(event.name).size === 0) functions.delete(event.name);
        }
      } else if (event.kind === "relation") relations.add(event.name);
      else if (event.kind === "drop-relation") relations.delete(event.name);
      else if (event.kind === "rename") {
        relations.delete(event.name);
        relations.add(event.to);
      }
    }
  }
  const edgeFunctions = new Set(
    readdirSync(functionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(functionsDir, d.name, "index.ts")))
      .map((d) => d.name),
  );
  return { functions, relations, buckets, edgeFunctions };
}

// ── Call sites ─────────────────────────────────────────────────────────────

function balancedEnd(text, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "{" || ch === "(" || ch === "[") depth++;
    else if (ch === "}" || ch === ")" || ch === "]") {
      if (--depth === 0) return i;
    }
  }
  return -1;
}

// Top-level keys of a map/object literal body. Keys inside a spread or a
// collection-if are optional; a spread of unknown content makes the call dynamic.
function literalKeys(body, dart) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    current += ch;
    if (quote) {
      if (ch === "\\") current += body[++i] ?? "";
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === "," && depth === 0) {
      parts.push(current.slice(0, -1));
      current = "";
    }
  }
  if (current.trim()) parts.push(current);
  const required = [];
  const optional = [];
  let dynamic = false;
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    if (/^(\.\.\.|if\s*\(|for\s*\()/.test(part)) {
      for (const m of part.matchAll(/['"]([A-Za-z0-9_]+)['"]\s*:|\b([a-z][A-Za-z0-9_]*)\s*:/g)) optional.push(m[1] ?? m[2]);
      if (part.startsWith("...")) dynamic = true;
      continue;
    }
    const keyed = part.match(/^['"]([A-Za-z0-9_]+)['"]\s*:/) ?? part.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:/);
    if (keyed) {
      // TS `key: undefined` is dropped by JSON serialisation.
      if (!dart && /^[^:]+:\s*undefined\s*$/.test(part)) continue;
      required.push(keyed[1]);
    } else if (!dart && /^[A-Za-z_][A-Za-z0-9_]*$/.test(part)) required.push(part);
    else dynamic = true;
  }
  return { required, optional, dynamic };
}

function scan(platform, root, extensions, dart) {
  const calls = { edge: [], rpc: [], relation: [], bucket: [] };
  for (const file of sourceFiles(root, extensions)) {
    const text = stripLineComments(readFileSync(file, "utf8"));
    const site = (index) => `${relative(workspace, file)}:${text.slice(0, index).split("\n").length}`;
    for (const m of text.matchAll(/functions\s*\.\s*invoke\s*(?:<[^>(]*>)?\(\s*(['"])([a-z0-9_-]+)\1/g)) {
      calls.edge.push({ platform, name: m[2], site: site(m.index) });
    }
    for (const m of text.matchAll(/\/functions\/v1\/([a-z0-9_-]+)/g)) {
      calls.edge.push({ platform, name: m[1], site: site(m.index) });
    }
    for (const m of text.matchAll(/\.rpc\s*(?:<[^>(]*>)?\(\s*(['"])([a-z0-9_]+)\1\s*(,)?/g)) {
      const call = { platform, name: m[2], site: site(m.index), keys: { required: [], optional: [], dynamic: false } };
      if (m[3]) {
        const rest = text.slice(m.index + m[0].length);
        const open = dart
          ? rest.match(/^\s*params\s*:\s*(?:const\s+)?(?:<[^>]*>\s*)?\{/)
          : rest.match(/^\s*\{/);
        if (open) {
          const start = open[0].length - 1;
          call.keys = literalKeys(rest.slice(start + 1, balancedEnd(rest, start)), dart);
        } else call.keys.dynamic = true;
      }
      calls.rpc.push(call);
    }
    for (const m of text.matchAll(/\.from\s*\(\s*(['"])([a-z0-9_-]+)\1/g)) {
      const before = text.slice(Math.max(0, m.index - 40), m.index);
      const kind = /storage\s*$/.test(before) ? "bucket" : "relation";
      calls[kind].push({ platform, name: m[2], site: site(m.index) });
    }
  }
  return calls;
}

const catalogue = backendCatalogue();
const clients = [
  { platform: "mobile", root: join(workspace, "moneko-mobile", "lib"), ext: [".dart"], dart: true },
  { platform: "desktop", root: join(workspace, "moneko-desktop", "src"), ext: [".ts", ".tsx"], dart: false },
  { platform: "desktop", root: join(workspace, "moneko-desktop", "electron"), ext: [".ts", ".cjs"], dart: false },
];
const present = clients.filter((client) => existsSync(client.root));
const appCalls = present.map((c) => scan(c.platform, c.root, c.ext, c.dart));
const functionCalls = scan("edge-function", functionsDir, [".ts"], false);
const merge = (kind, sources) => sources.flatMap((calls) => calls[kind]);

// Report Web separately so legacy candidate mismatches can be triaged before
// becoming a release gate. Retain call sites and dynamic RPC argument markers.
if (process.env.MONEKO_CONTRACT_INVENTORY === "1") {
  const webCalls = scan("web", join(web, "src"), [".ts", ".tsx"], false);
  console.log(JSON.stringify({ apps: appCalls, web: webCalls, edge: functionCalls }, null, 2));
}

function rpcProblems(calls) {
  const problems = [];
  for (const call of calls) {
    if (NOT_CREATED_BY_MIGRATIONS.has(call.name)) continue;
    const overloads = catalogue.functions.get(call.name);
    if (!overloads) {
      problems.push(`${call.site}: ${call.name} is not defined by any migration`);
      continue;
    }
    const { required, optional, dynamic } = call.keys;
    const passed = new Set([...required, ...optional]);
    const accepting = [...overloads.values()].filter((params) => {
      const names = new Set(params.map((p) => p.name));
      const mandatory = params.filter((p) => !p.hasDefault).map((p) => p.name);
      if ([...passed].some((key) => !names.has(key))) return false;
      return dynamic || mandatory.every((name) => required.includes(name));
    });
    if (accepting.length === 0) {
      problems.push(`${call.site}: no ${call.name} overload accepts {${[...passed].join(", ")}}`);
    } else if (accepting.length > 1 && !dynamic) {
      problems.push(`${call.site}: ${accepting.length} ${call.name} overloads accept {${[...passed].join(", ")}} (ambiguous)`);
    }
  }
  return problems;
}

test("the catalogue parser sees the backend", () => {
  assert.ok(catalogue.edgeFunctions.has("update-expense"));
  assert.ok(catalogue.functions.has("get_user_transactions_page_v6"));
  assert.ok(catalogue.relations.has("expenses"));
  for (const bucket of ["avatars", "expense-receipts", "public", "file-imports"]) {
    assert.ok(catalogue.buckets.has(bucket), `missing Storage bucket ${bucket} from the active migration chain`);
  }
});

test("every Edge Function the apps call exists", { skip: present.length === 0 && "app checkouts absent" }, () => {
  const calls = merge("edge", appCalls);
  assert.ok(calls.length > 50, `only ${calls.length} Edge Function calls found: the scanner is broken`);
  const missing = calls.filter((c) => !catalogue.edgeFunctions.has(c.name)).map((c) => `${c.site}: ${c.name}`);
  assert.deepEqual(missing, []);
});

test("every database function the apps call exists and accepts the arguments passed", { skip: present.length === 0 && "app checkouts absent" }, () => {
  const calls = merge("rpc", appCalls);
  assert.ok(calls.length > 40, `only ${calls.length} database function calls found: the scanner is broken`);
  assert.deepEqual(rpcProblems(calls), []);
});

test("every table, view and storage bucket the apps use exists", { skip: present.length === 0 && "app checkouts absent" }, () => {
  const relations = merge("relation", appCalls).filter(
    (c) => !catalogue.relations.has(c.name) && !NOT_CREATED_BY_MIGRATIONS.has(c.name),
  );
  const buckets = merge("bucket", appCalls).filter((c) => !catalogue.buckets.has(c.name));
  assert.deepEqual([...relations, ...buckets].map((c) => `${c.site}: ${c.name}`), []);
});

test("every database function the Edge Functions call exists and accepts the arguments passed", () => {
  assert.ok(functionCalls.rpc.length > 100, `only ${functionCalls.rpc.length} calls found: the scanner is broken`);
  assert.deepEqual(rpcProblems(functionCalls.rpc), []);
});
