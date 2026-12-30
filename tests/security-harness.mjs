// Shared harness for the security-*.test.mjs handler tests.
//
// It runs a real edge-function handler, and every relative module it imports,
// from source in its own realm. Every external import (Supabase client, AI SDKs,
// parsers) is replaced: the Supabase client by a scripted one that records each
// query, and anything else by what the test supplies, or by a function that
// fails the test if it is ever reached. Nothing touches the network.
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import ts from "typescript";
import { runtimeImports } from "./verify-harness.mjs";

const functionsDir = new URL("../supabase/functions/", import.meta.url);
export const href = (path) => new URL(path, functionsDir).href;
export const SUPABASE_JS = "https://esm.sh/@supabase/supabase-js@2.39.7";

export const INTERNAL_KEY = "test-internal-key";
export const internalHeaders = { "X-Moneko-Internal-Key": INTERNAL_KEY };
export const sessionHeaders = (token) => ({ Authorization: `Bearer ${token}` });

const isRelative = (specifier) => specifier.startsWith(".");
const resolveSpecifier = (specifier, from) =>
  isRelative(specifier) ? new URL(specifier, from).href : specifier;

const compiledCache = new Map();

/** Transpile the entry's graph; note which names each replaced module gives. */
async function compileGraph(entry, stubbedRelative) {
  const compiled = new Map();
  const importedNames = new Map();
  const pending = [entry];
  while (pending.length) {
    const module = pending.pop();
    if (compiled.has(module)) continue;
    let record = compiledCache.get(module);
    if (!record && module.endsWith(".json")) {
      // JSON import attributes (`with { type: "json" }`) expose the parsed
      // document as the default export, as Deno does.
      const source = await readFile(new URL(module), "utf8");
      record = { edges: [], output: { json: JSON.parse(source) } };
      compiledCache.set(module, record);
    }
    if (!record) {
      const source = await readFile(new URL(module), "utf8");
      const ast = ts.createSourceFile(module, source, ts.ScriptTarget.Latest, true);
      const edges = [];
      for (const node of ast.statements) {
        const isImport = ts.isImportDeclaration(node);
        const isReexport = ts.isExportDeclaration(node) && node.moduleSpecifier;
        if (!isImport && !isReexport) continue;
        if (isImport && node.importClause?.isTypeOnly) continue;
        if (isReexport && node.isTypeOnly) continue;
        const names = [];
        if (isImport) {
          const clause = node.importClause;
          if (clause?.name) names.push("default");
          const bindings = clause?.namedBindings;
          if (bindings && ts.isNamedImports(bindings))
            for (const element of bindings.elements)
              if (!element.isTypeOnly)
                names.push((element.propertyName ?? element.name).text);
          if (bindings && ts.isNamespaceImport(bindings)) names.push("*");
        } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const element of node.exportClause.elements)
            if (!element.isTypeOnly)
              names.push((element.propertyName ?? element.name).text);
        }
        edges.push({ specifier: node.moduleSpecifier.text, names });
      }
      // Like `import * as`: a stub gives everything the test supplied.
      for (const specifier of runtimeImports(ast)) edges.push({ specifier, names: ["*"] });
      record = {
        edges,
        output: ts.transpileModule(source, {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
          },
        }).outputText,
      };
      compiledCache.set(module, record);
    }
    compiled.set(module, record.output);
    for (const edge of record.edges) {
      const key = resolveSpecifier(edge.specifier, module);
      const names = importedNames.get(key) ?? new Set();
      for (const name of edge.names) names.add(name);
      importedNames.set(key, names);
      if (isRelative(edge.specifier) && !stubbedRelative.has(key))
        pending.push(key);
    }
  }
  return { compiled, importedNames };
}

/**
 * A Supabase client double. `respond(q)` answers each query; `q` carries the
 * table, operation, terminal, `filters` (eq/is), `ins` (in), `calls` (every
 * builder call) and `value` (written row). Unanswered queries get an empty
 * result. `sessions` maps bearer tokens to user ids.
 */
export function createScriptedClient(options = {}) {
  const queries = [];
  const rpcCalls = [];
  const invokes = [];
  const respond = options.respond ?? (() => undefined);
  const client = {
    queries,
    rpcCalls,
    invokes,
    auth: {
      async getUser(token) {
        const id = options.sessions?.[token];
        return id
          ? { data: { user: { id } }, error: null }
          : { data: { user: null }, error: { message: "invalid token" } };
      },
      admin: {
        async listUsers() {
          return { data: { users: [] }, error: null };
        },
        async createUser() {
          throw new Error("Unexpected guest user creation");
        },
      },
    },
    from(table) {
      const q = { table, operation: "select", filters: {}, ins: {}, calls: [] };
      const run = (terminal) => {
        q.terminal = terminal;
        queries.push(q);
        const answer = respond(q);
        if (answer) return answer;
        return terminal === "list"
          ? { data: [], error: null, count: 0 }
          : { data: null, error: null };
      };
      const builder = {};
      const chain = (name, effect) => (...args) => {
        q.calls.push([name, ...args]);
        effect?.(...args);
        return builder;
      };
      const write = (operation) => (value) => {
        q.operation = operation;
        q.value = value;
        q.calls.push([operation, value]);
        return builder;
      };
      Object.assign(builder, {
        select: chain("select"),
        eq: chain("eq", (key, value) => (q.filters[key] = value)),
        is: chain("is", (key, value) => (q.filters[key] = value)),
        in: chain("in", (key, values) => (q.ins[key] = values)),
        neq: chain("neq"),
        gt: chain("gt"),
        gte: chain("gte"),
        lt: chain("lt"),
        lte: chain("lte"),
        or: chain("or"),
        not: chain("not"),
        ilike: chain("ilike"),
        order: chain("order"),
        limit: chain("limit"),
        range: chain("range"),
        abortSignal: chain("abortSignal"),
        insert: write("insert"),
        upsert: write("upsert"),
        update: write("update"),
        delete: () => {
          q.operation = "delete";
          return builder;
        },
        maybeSingle: async () => run("maybeSingle"),
        single: async () => run("single"),
        then: (resolve, reject) =>
          Promise.resolve().then(() => run("list")).then(resolve, reject),
      });
      return builder;
    },
    rpc(name, args) {
      rpcCalls.push({ name, args });
      return Promise.resolve(
        options.rpc?.(name, args) ?? { data: null, error: null },
      );
    },
    functions: {
      async invoke(name, invokeOptions) {
        invokes.push({ name, ...invokeOptions });
        return options.invoke?.(name, invokeOptions) ?? {
          data: {},
          error: null,
        };
      },
    },
    storage: {
      from() {
        throw new Error("Unexpected storage access");
      },
    },
  };
  return client;
}

/**
 * Loads `entry` (a path under supabase/functions) and returns `send`.
 * Options: client (from createScriptedClient), env, externals (exports for
 * non-relative imports, by specifier), stubs (exports for relative modules,
 * by path under supabase/functions), fetch (answers network requests; without
 * it any request fails the test).
 */
export async function loadHandler(entry, options = {}) {
  const entryHref = href(entry);
  const stubbed = new Map([
    [SUPABASE_JS, { createClient: () => options.client }],
    [
      href("shared/edge-error-alert.ts"),
      {
        reportEdgeFunctionError: async () => {},
        reportEdgeFunctionErrorInBackground: () => {},
        withEdgeErrorReporting: (_functionName, handler) => handler,
        markEdgeErrorReported: (response) => response,
      },
    ],
  ]);
  // A test's stub replaces the exports it names; the defaults above remain.
  for (const [path, exports] of Object.entries(options.stubs ?? {}))
    stubbed.set(href(path), { ...(stubbed.get(href(path)) ?? {}), ...exports });
  for (const [specifier, exports] of Object.entries(options.externals ?? {}))
    stubbed.set(specifier, exports);
  const stubbedRelative = new Set(
    [...stubbed.keys()].filter((key) => key.startsWith("file:")),
  );
  const { compiled, importedNames } = await compileGraph(entryHref, stubbedRelative);

  const logs = [];
  const unreached = [];
  const env = {
    SUPABASE_URL: "https://example.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    SUPABASE_ANON_KEY: "test-anon-key",
    INTERNAL_SERVICE_SECRET: INTERNAL_KEY,
    ...options.env,
  };
  let handler;
  const log = (level) => (...args) =>
    logs.push(`${level} ${args.map((a) => {
      try {
        return typeof a === "string" ? a : JSON.stringify(a);
      } catch {
        return String(a);
      }
    }).join(" ")}`);
  let uuid = 0;
  const context = createContext({
    Request,
    Response,
    Headers,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    structuredClone,
    atob,
    btoa,
    crypto: {
      randomUUID: () =>
        `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      getRandomValues: (array) => webcrypto.getRandomValues(array),
      subtle: webcrypto.subtle,
    },
    console: {
      log: log("log"),
      info: log("info"),
      warn: log("warn"),
      error: log("error"),
      debug: log("debug"),
    },
    Deno: {
      env: { get: (key) => env[key] },
      serve(fn) {
        handler = fn;
      },
    },
    fetch: options.fetch ?? (() => {
      throw new Error("Unexpected network request");
    }),
  });

  const instances = new Map();
  const link = (specifier, referencing) => {
    const key = resolveSpecifier(specifier, referencing.identifier);
    if (instances.has(key)) return instances.get(key);
    let module;
    if (stubbed.has(key) || !compiled.has(key)) {
      const exports = stubbed.get(key) ?? {};
      const names = [...(importedNames.get(key) ?? [])].filter((n) => n !== "*");
      if (importedNames.get(key)?.has("*")) names.push(...Object.keys(exports));
      const unique = [...new Set(names)];
      module = new SyntheticModule(
        unique,
        function () {
          for (const name of unique)
            this.setExport(
              name,
              name in exports
                ? exports[name]
                : (...args) => {
                  unreached.push(`${key}#${name}`);
                  throw new Error(`Unexpected dependency ${key}#${name}`);
                },
            );
        },
        { context, identifier: key },
      );
    } else if (typeof compiled.get(key) !== "string") {
      const { json } = compiled.get(key);
      module = new SyntheticModule(
        ["default"],
        function () {
          this.setExport("default", json);
        },
        { context, identifier: key },
      );
    } else {
      module = new SourceTextModule(compiled.get(key), {
        context,
        identifier: key,
        importModuleDynamically,
      });
    }
    instances.set(key, module);
    return module;
  };
  // One after the other: modules that share a dependency cannot be linked at
  // the same time.
  let runtimeImport = Promise.resolve();
  const importModuleDynamically = (specifier, referencing) => {
    const loaded = runtimeImport.then(async () => {
      if (!isRelative(specifier)) throw new Error(`Unexpected run-time import ${specifier}`);
      const module = link(specifier, referencing);
      if (module.status === "unlinked") await module.link(link);
      if (module.status !== "evaluated") await module.evaluate();
      return module;
    });
    runtimeImport = loaded.catch(() => {});
    return loaded;
  };
  const root = new SourceTextModule(compiled.get(entryHref), {
    context,
    identifier: entryHref,
    importModuleDynamically,
  });
  instances.set(entryHref, root);
  await root.link(link);
  await root.evaluate();
  if (!handler) throw new Error(`${entry} did not register a handler`);

  const send = async (body, headers = {}, init = {}) => {
    const response = await handler(
      new Request(`https://example.invalid/${entry}`, {
        method: "POST",
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers: { "Content-Type": "application/json", ...headers },
        ...init,
      }),
    );
    const text = await response.text();
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Plain-text and markdown responses stay as text.
    }
    return { status: response.status, body: parsed };
  };
  return { send, logs, unreached };
}
