// How often a function waits for the database before it answers.
//
// The real handler runs against a scripted client (verify-harness.mjs).
// Everything it has asked so far is answered together, then it goes on until
// it waits again: that is one step. The number of steps before the answer is
// the longest chain of calls that wait for each other, whatever the speed of
// the machine. SHOW_ROUND_TRIPS=1 prints them; VERIFY_FUNCTIONS_DIR runs the
// same on another checkout.
import {
  describeTrip,
  loadModule,
  scriptedSupabase,
  settle,
  SUPABASE_JS,
} from "./verify-harness.mjs";

const STD_SERVERS = [
  "https://deno.land/std@0.168.0/http/server.ts",
  "https://deno.land/std@0.177.0/http/server.ts",
];
const CLIENTS = [
  SUPABASE_JS,
  "https://esm.sh/@supabase/supabase-js@2",
  "https://esm.sh/@supabase/supabase-js@2.49.4",
];

/** Which rows a read of the members table asks for reads better with its filter. */
const describe = (request) =>
  request.kind === "service"
    ? request.name
    : request.name === "household_members" && request.operation === "select"
      ? `${describeTrip(request)}${request.single ? " (one)" : " (all)"}`
      : describeTrip(request);

/**
 * Loads `entry` once; `call()` sends one request to it and reports the steps.
 *
 * answer(request): what the database replies, as for scriptedSupabase; what
 *   it throws reaches the function as a lost connection.
 * options.background: false runs without EdgeRuntime.waitUntil.
 * options.services: (ask) => ({ stubs, globals }) for calls to others than the
 *   database (Stripe, fetch). `ask(name, ...args)` is counted and answered in
 *   the same way, as a request of kind "service".
 * options.stubs, env, main: as for loadModule.
 */
export async function countRoundTrips(entry, answer, options = {}) {
  let waiting = [];
  let served = null;
  const db = scriptedSupabase(
    (request) => new Promise((resolve, reject) => waiting.push({ request, resolve, reject })),
  );
  const services = options.services?.(
    (name, ...args) =>
      new Promise((resolve, reject) =>
        waiting.push({ request: { kind: "service", name, args }, resolve, reject }),
      ),
  );
  const background = [];
  const loaded = await loadModule(entry, {
    main: options.main,
    stubs: {
      ...Object.fromEntries(CLIENTS.map((client) => [client, { createClient: db.createClient }])),
      ...Object.fromEntries(STD_SERVERS.map((server) => [server, { serve: (handler) => (served = handler) }])),
      "shared/edge-error-alert.ts": {},
      ...options.stubs,
      ...services?.stubs,
    },
    env: {
      SUPABASE_URL: "https://example.invalid",
      SUPABASE_SERVICE_ROLE_KEY: "service-key",
      SUPABASE_ANON_KEY: "anon-key",
      INTERNAL_SERVICE_SECRET: "internal-key",
      ...options.env,
    },
    globals: {
      ...(options.background === false
        ? {}
        : { EdgeRuntime: { waitUntil: (task) => background.push(task) } }),
      ...options.globals,
      ...services?.globals,
    },
  });

  /** Answers step after step until `finished()`. */
  async function run(finished) {
    const steps = [];
    for (let idle = 0; ; ) {
      await settle();
      if (finished()) return steps;
      if (!waiting.length) {
        // Neither done nor asking: a timer or a slow machine.
        if (++idle > 2000) throw new Error("The function waits for something that never comes");
        await new Promise((resolve) => setTimeout(resolve, 1));
        continue;
      }
      idle = 0;
      const step = waiting;
      waiting = [];
      // Sorted: the order in which calls of one step are sent means nothing.
      steps.push(step.map(({ request }) => describe(request)).sort());
      for (const { request, resolve, reject } of step) {
        try {
          resolve(answer(request));
        } catch (error) {
          reject(error);
        }
      }
    }
  }

  return {
    ...loaded,
    requests: db.requests,
    async call(body, { method = "POST", headers = {}, path = "" } = {}) {
      background.length = 0;
      db.requests.length = 0;
      let response = null;
      let failure = null;
      const handler = served ?? loaded.handler;
      Promise.resolve(
        handler(
          new Request(`https://example.invalid/function${path}`, {
            method,
            headers: { Authorization: "Bearer token", "Content-Type": "application/json", ...headers },
            ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
          }),
        ),
      ).then(
        (value) => (response = value),
        (error) => (failure = error),
      );
      const steps = await run(() => response || failure);
      if (failure) throw failure;
      let finished = false;
      Promise.allSettled(background).then(() => (finished = true));
      const afterwards = await run(() => finished && !waiting.length);
      const text = await response.text();
      if (process.env.SHOW_ROUND_TRIPS)
        console.log(
          `${entry} ${response.status}: ${steps.length} steps, ${steps.flat().length} calls\n` +
            steps.map((step, index) => `  ${index + 1}. ${step.join(" + ")}`).join("\n") +
            (afterwards.length ? `\n  after the answer: ${afterwards.map((step) => step.join(" + ")).join("; ")}` : ""),
        );
      return {
        status: response.status,
        body: text ? JSON.parse(text) : null,
        steps,
        afterwards,
        calls: steps.flat().length,
      };
    },
  };
}
