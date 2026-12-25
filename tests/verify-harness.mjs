// Shared harness for the verification tests (tests/verify-*.test.mjs).
//
// An edge function and every shared module it imports are transpiled from
// source and run together in their own realm. Only what cannot run outside the
// platform is replaced: the Supabase client factory, the model client, and
// whatever else a test names. The Supabase stand-in works at the level of one
// database round trip: each awaited query or rpc becomes one request record
// handed to a scripted backend, so a test can count round trips, fail them,
// return malformed data, or never answer.
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import ts from "typescript";

export const SUPABASE_JS = "https://esm.sh/@supabase/supabase-js@2.39.7";

/**
 * Where the functions are read from. VERIFY_FUNCTIONS_DIR points the same
 * tests at another checkout (for example a copy of the production commit), so
 * a behaviour claimed to be unchanged can be shown on both trees.
 */
export const functionsDir = process.env.VERIFY_FUNCTIONS_DIR
  ? new URL(`file://${process.env.VERIFY_FUNCTIONS_DIR.replace(/\/?$/, "/")}`)
  : new URL("../supabase/functions/", import.meta.url);
export const onOtherTree = Boolean(process.env.VERIFY_FUNCTIONS_DIR);
export const href = (path) => new URL(path, functionsDir).href;

const resolveSpecifier = (specifier, from) =>
  specifier.startsWith(".") ? new URL(specifier, from).href : specifier;

/** The relative modules a file loads while it runs: `import("./fixed.ts")`. */
export function runtimeImports(ast) {
  const found = [];
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      node.arguments[0].text.startsWith(".")
    )
      found.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return found;
}

const graphs = new Map();

/** Transpile `entry` and everything it imports that is not stubbed. */
async function compileGraph(entry, stubbed) {
  const cacheKey = `${entry}\n${[...stubbed].sort().join("\n")}`;
  if (graphs.has(cacheKey)) return graphs.get(cacheKey);
  const compiled = new Map();
  const importedNames = new Map();
  const pending = [entry];
  // What only a run-time import reaches, after everything loaded at the start.
  const later = [];
  while (pending.length || later.length) {
    const atRunTime = !pending.length;
    const module = atRunTime ? later.pop() : pending.pop();
    if (compiled.has(module)) continue;
    if (!module.startsWith("file:")) {
      // A test that gets that far fails when the module is loaded.
      if (atRunTime) continue;
      throw new Error(`Import that must be stubbed: ${module}`);
    }
    const source = await readFile(new URL(module), "utf8");
    if (module.endsWith(".json")) {
      compiled.set(module, { json: JSON.parse(source) });
      continue;
    }
    const ast = ts.createSourceFile(module, source, ts.ScriptTarget.Latest, true);
    const note = (specifier, names, runTimeImport = false) => {
      const key = resolveSpecifier(specifier, module);
      const known = importedNames.get(key) ?? new Set();
      for (const name of names) known.add(name);
      importedNames.set(key, known);
      if (!stubbed.has(key)) (atRunTime || runTimeImport ? later : pending).push(key);
    };
    for (const node of ast.statements) {
      if (ts.isImportDeclaration(node)) {
        if (node.importClause?.isTypeOnly) continue;
        const bindings = node.importClause?.namedBindings;
        const names = [];
        if (node.importClause?.name) names.push("default");
        if (bindings && ts.isNamedImports(bindings))
          for (const element of bindings.elements)
            if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
        // A clause that imports only types is erased by the transpiler.
        if (
          node.importClause &&
          !names.length &&
          !(bindings && ts.isNamespaceImport(bindings))
        )
          continue;
        note(node.moduleSpecifier.text, names);
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        !node.isTypeOnly
      ) {
        const names = [];
        if (node.exportClause && ts.isNamedExports(node.exportClause))
          for (const element of node.exportClause.elements)
            if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
        note(node.moduleSpecifier.text, names);
      }
    }
    for (const specifier of runtimeImports(ast)) note(specifier, [], true);
    compiled.set(
      module,
      ts.transpileModule(source, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
        },
      }).outputText,
    );
  }
  const graph = { compiled, importedNames };
  graphs.set(cacheKey, graph);
  return graph;
}

/** How a logged value reads once it reaches a log drain. */
export function renderLogArgument(value) {
  if (typeof value === "string") return value;
  const seen = new Set();
  const expand = (_key, entry) => {
    if (entry && typeof entry === "object") {
      if (seen.has(entry)) return "[circular]";
      seen.add(entry);
      if (typeof entry.message === "string" && !Object.keys(entry).includes("message"))
        return {
          name: entry.name,
          message: entry.message,
          stack: entry.stack,
          cause: entry.cause,
          ...entry,
        };
    }
    return entry;
  };
  try {
    return JSON.stringify(value, expand) ?? String(value);
  } catch {
    return String(value);
  }
}

/** An AbortSignal.timeout that runs on the given (possibly mocked) timers. */
export function timeoutSignalOn(setTimeoutImpl, requested = []) {
  return (ms) => {
    requested.push(ms);
    const controller = new AbortController();
    setTimeoutImpl(
      () =>
        controller.abort(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        ),
      ms,
    );
    return controller.signal;
  };
}

const EDGE_ERROR_ALERT_DEFAULTS = {
  reportEdgeFunctionError: async () => true,
  reportEdgeFunctionErrorInBackground: () => {},
  withEdgeErrorReporting: (_functionName, handler) => handler,
  markEdgeErrorReported: (response) => response,
};

/**
 * Load an edge function (or any module) from source into its own realm.
 *
 * options.stubs: { [path relative to the functions dir, or a full specifier]:
 *   exports }. Every other import is the real module.
 * options.env: environment the code reads through Deno.env.get.
 * options.globals: extra or replacement globals for the realm.
 * options.main: load the entry as the program's main module, so a function
 *   that starts its server only under `import.meta.main` registers a handler.
 */
export async function loadModule(entryPath, options = {}) {
  const entry = href(entryPath);
  const errorAlert = href("shared/edge-error-alert.ts");
  const stubs = new Map(
    Object.entries(options.stubs ?? {}).map(([key, value]) => {
      const resolved = key.includes(":") ? key : href(key);
      // A stubbed error reporter keeps pass-through versions of the exports
      // the test does not name (handler wrapper, background report).
      return [
        resolved,
        resolved === errorAlert && typeof value !== "function"
          ? { ...EDGE_ERROR_ALERT_DEFAULTS, ...value }
          : value,
      ];
    }),
  );
  // A stub given as a function wraps the real module: (real) => overrides.
  const replaced = [...stubs].filter(([, value]) => typeof value !== "function").map(([key]) => key);
  const { compiled, importedNames } = await compileGraph(entry, new Set(replaced));
  const env = options.env ?? {};
  const logs = [];
  const timeoutRequests = [];
  let handler = null;
  const log =
    (level) =>
    (...args) =>
      logs.push({ level, args, text: `${level} ${args.map(renderLogArgument).join(" ")}` });
  const sandbox = {
    Request,
    Response,
    Headers,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    DOMException,
    Intl,
    structuredClone,
    atob,
    btoa,
    queueMicrotask,
    // Timers and the clock are looked up on every use, so a test may install
    // mock timers after the module is loaded.
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (...args) => globalThis.clearInterval(...args),
    performance: { now: () => globalThis.Date.now() },
    crypto: {
      randomUUID: options.randomUUID ?? (() => webcrypto.randomUUID()),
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
      env: { get: (key) => env[key], toObject: () => ({ ...env }) },
      serve(...args) {
        handler = args.find((arg) => typeof arg === "function");
        return { finished: Promise.resolve() };
      },
    },
    fetch: () => {
      throw new Error("Unexpected network request");
    },
    ...options.globals,
  };
  Object.defineProperty(sandbox, "Date", {
    get: () => globalThis.Date,
    enumerable: true,
  });
  // The real class, except that timeouts run on the realm's timers so that
  // mock timers control them (Node's mock timers do not reach
  // AbortSignal.timeout). Every requested limit is recorded.
  sandbox.AbortSignal = {
    timeout: (ms) => timeoutSignalOn(sandbox.setTimeout, timeoutRequests)(ms),
    abort: (reason) => AbortSignal.abort(reason),
    any: (signals) => AbortSignal.any(signals),
  };
  const context = createContext(sandbox);

  const unexpected = [];
  const instances = new Map();
  // One after the other: modules that share a dependency cannot be linked at
  // the same time.
  let runtimeImport = Promise.resolve();
  const importModuleDynamically = (specifier, referencing) => {
    const loaded = runtimeImport.then(async () => {
      const module = link(specifier, referencing);
      if (module.status === "unlinked") await module.link(link);
      if (module.status !== "evaluated") await module.evaluate();
      return module;
    });
    runtimeImport = loaded.catch(() => {});
    return loaded;
  };
  const link = (specifier, referencing) => {
    const key = resolveSpecifier(specifier, referencing.identifier);
    if (instances.has(key)) return instances.get(key);
    let module;
    if (typeof compiled.get(key) === "string") {
      module = new SourceTextModule(compiled.get(key), {
        context,
        identifier: key,
        importModuleDynamically,
      });
    } else if (compiled.has(key)) {
      const { json } = compiled.get(key);
      module = new SyntheticModule(
        ["default"],
        function () {
          this.setExport("default", json);
        },
        { context, identifier: key },
      );
    } else if (stubs.has(key)) {
      // A dynamically imported stub exposes everything the test supplied.
      const names = [
        ...new Set([...(importedNames.get(key) ?? []), ...Object.keys(stubs.get(key))]),
      ];
      module = new SyntheticModule(
        names,
        function () {
          for (const name of names)
            this.setExport(
              name,
              name in stubs.get(key)
                ? stubs.get(key)[name]
                : () => {
                    unexpected.push(`${specifier}#${name}`);
                    throw new Error(`Unexpected dependency ${specifier}#${name}`);
                  },
            );
        },
        { context, identifier: key },
      );
    } else {
      // Also reached by a run-time import("...") of a module no test stubbed.
      throw new Error(`Import outside the scripted graph: ${key}`);
    }
    instances.set(key, module);
    return module;
  };
  // Partial stubs first: the real module is linked and evaluated on its own,
  // then stands in the graph with some of its exports overridden.
  for (const [key, wrap] of stubs) {
    if (typeof wrap !== "function" || typeof compiled.get(key) !== "string") continue;
    const real = new SourceTextModule(compiled.get(key), {
      context,
      identifier: key,
      importModuleDynamically,
    });
    await real.link(link);
    await real.evaluate();
    const overrides = wrap(real.namespace);
    const names = [...new Set([...Object.keys(real.namespace), ...Object.keys(overrides)])];
    instances.set(
      key,
      new SyntheticModule(
        names,
        function () {
          for (const name of names)
            this.setExport(name, name in overrides ? overrides[name] : real.namespace[name]);
        },
        { context, identifier: `${key}#partial` },
      ),
    );
  }
  const module = new SourceTextModule(compiled.get(entry), {
    context,
    identifier: entry,
    importModuleDynamically,
    initializeImportMeta: (meta) => {
      if (options.main) meta.main = true;
    },
  });
  instances.set(entry, module);
  await module.link(link);
  await module.evaluate();
  return {
    exports: module.namespace,
    get handler() {
      return handler;
    },
    logs,
    /** Every log line, rendered as it would be written. */
    logText: () => logs.map((entry) => entry.text).join("\n"),
    unexpected,
    timeoutRequests,
    context,
    /** Has the realm loaded this module (path relative to the functions dir)? */
    loaded: (path) => instances.has(href(path)),
    /** POST a JSON body to the function and read the JSON answer. */
    async send(body, headers = {}) {
      const response = await handler(
        new Request("https://example.invalid/function", {
          method: "POST",
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json", ...headers },
        }),
      );
      const text = await response.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      return { status: response.status, body: parsed };
    },
  };
}

/** What postgrest-js 1.9 (supabase-js 2.39.7) resolves with when fetch rejects. */
const fetchFailure = (error) => ({
  data: null,
  count: null,
  status: 0,
  statusText: "",
  error: {
    message: `${error?.name ?? "FetchError"}: ${error?.message}`,
    details: `${error?.stack ?? ""}`,
    hint: "",
    code: `${error?.code ?? ""}`,
  },
});

/**
 * Thrown by a scripted backend to make the awaited query itself reject, as a
 * client that throws would (supabase-js does not, unless asked to).
 */
export class RejectRoundTrip extends Error {}

/**
 * A Supabase client stand-in at the level of one round trip.
 *
 * `backend(request)` answers each round trip with { data, error, count } (or a
 * promise of it). A promise that never settles is a stalled connection: like
 * fetch, the round trip then ends only if the caller supplied an abort signal
 * and that signal fires; like postgrest-js, an aborted or failed round trip
 * resolves with an error and never rejects.
 *
 * request: { kind: "table" | "rpc" | "auth", name, operation, value, args,
 *   filters: [[method, ...args]], single, headers, signal, bounded }.
 */
export function scriptedSupabase(backend) {
  const requests = [];
  const clients = [];
  const execute = (request) => {
    requests.push(request);
    request.bounded = Boolean(request.signal);
    let answer;
    try {
      answer = Promise.resolve(backend(request));
    } catch (error) {
      answer = Promise.reject(error);
    }
    const finish = (result) => {
      request.settled = true;
      return result;
    };
    const signal = request.signal;
    const failed = (error) => {
      request.settled = true;
      if (error instanceof RejectRoundTrip) throw error;
      return fetchFailure(error);
    };
    if (!signal) return answer.then(finish, failed);
    if (signal.aborted) return Promise.resolve(finish(fetchFailure(signal.reason)));
    return new Promise((resolve) => {
      const onAbort = () => resolve(finish(fetchFailure(signal.reason)));
      signal.addEventListener("abort", onAbort, { once: true });
      answer.then(
        (result) => {
          signal.removeEventListener("abort", onAbort);
          resolve(finish(result));
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          resolve(Promise.resolve().then(() => failed(error)));
        },
      );
    });
  };
  const builderFor = (request) => {
    const operations = new Set(["insert", "update", "upsert", "delete"]);
    const builder = new Proxy(
      {},
      {
        get(_target, method) {
          if (typeof method !== "string") return undefined;
          if (method === "then")
            return (resolve, reject) => execute(request).then(resolve, reject);
          return (...args) => {
            if (operations.has(method)) {
              request.operation = method;
              request.value = args[0];
              request.options = args[1];
            } else if (method === "select") {
              request.returning = true;
              request.columns = args[0];
              if (args[1]?.count) request.counted = args[1].count;
              if (args[1]?.head) request.head = true;
            } else if (method === "single" || method === "maybeSingle") {
              request.single = method;
            } else if (method === "abortSignal") {
              request.signal = args[0];
            } else if (method !== "returns" && method !== "throwOnError") {
              request.filters.push([method, ...args]);
            }
            return builder;
          };
        },
      },
    );
    return builder;
  };
  const createClient = (url, key, options) => {
    const headers = options?.global?.headers ?? {};
    clients.push({ url, key, headers });
    return {
      auth: {
        getUser: async (token) =>
          execute({ kind: "auth", name: "getUser", operation: "auth", token, filters: [], headers }),
        admin: new Proxy(
          {},
          {
            get: (_target, name) => async (...args) =>
              execute({ kind: "auth", name, operation: "auth", args, filters: [], headers }),
          },
        ),
      },
      from: (table) =>
        builderFor({ kind: "table", name: table, operation: "select", filters: [], headers }),
      rpc: (name, args) =>
        builderFor({ kind: "rpc", name, operation: "rpc", args, filters: [], headers }),
      functions: {
        invoke: async (name, invokeOptions) =>
          execute({
            kind: "function",
            name,
            operation: "invoke",
            value: invokeOptions,
            filters: [],
            headers,
          }),
      },
    };
  };
  return {
    createClient,
    requests,
    clients,
    /** "select user_transaction_categories", "rpc is_feature_enabled", ... */
    trips: () => requests.map(describeTrip),
    reads: () => requests.filter(isRead).map(describeTrip),
  };
}

export const describeTrip = (request) =>
  request.kind === "rpc"
    ? `rpc ${request.name}`
    : request.kind === "auth"
      ? `auth ${request.name}`
      : `${request.operation} ${request.name}`;
const isRead = (request) =>
  request.kind === "rpc" || (request.kind === "table" && request.operation === "select");

/** The value a request filters a column on with eq/is, or undefined. */
export const filterValue = (request, column) =>
  request.filters.find(
    ([method, name]) => (method === "eq" || method === "is") && name === column,
  )?.[2];

/**
 * A stand-in for the model client. `answer(body, config)` returns the category
 * for each transaction in the request (an array), or throws / never resolves.
 * Every generateContent call is one model call.
 */
export function scriptedModel(answer, usage) {
  const calls = [];
  const genAI = {
    getGenerativeModel: (config) => ({
      async generateContent(request, requestOptions) {
        const text = request?.contents?.[0]?.parts?.[0]?.text;
        let body = null;
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
        const call = { config, request, body, requestOptions };
        calls.push(call);
        const categories = await answer(body, config, requestOptions);
        return {
          response: {
            functionCalls: () => [
              { name: "categorize_transactions", args: { categories } },
            ],
            ...(usage ? { raw: { usageMetadata: usage(calls.length) } } : {}),
          },
        };
      },
    }),
  };
  return { genAI, calls };
}

export function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every already-scheduled microtask and immediate run. */
export async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}
