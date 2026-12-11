/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  completeDeferredMerchantIdentity,
  type MerchantSourceVerdict,
  resolveInteractiveMerchantIdentity,
} from "../shared/merchant-source-verification.ts";
import {
  enrichAnalyzedMerchantItems,
  lookupInternalMerchantIdentity,
  recordAnalyzedMerchantEvidence,
  settleDeferredMerchantJobs,
} from "../shared/merchant-analysis.ts";
import {
  AI_ANALYSIS_EVIDENCE_CONTEXT,
  resolveMerchantInternally,
  searchMerchantCandidates,
} from "../shared/merchant-resolver.ts";

// The interactive merchant lane runs the real source-gated pipeline against
// an in-memory database. It must keep every previous outcome (verdict
// gating, suppressions, user corrections, the regional check, candidate
// review, per-row abstention) while never starting external discovery inside
// the request, and it must never give inferred evidence a user's precedence.

interface Row extends Record<string, unknown> {}

function database(seed: {
  overrides?: Row[];
  aliases?: Row[];
  merchants?: Row[];
  cache?: Row[];
  jobs?: Row[];
  expenses?: Row[];
} = {}) {
  const tables: Record<string, Row[]> = {
    merchant_user_overrides: [...(seed.overrides ?? [])],
    merchant_aliases: [...(seed.aliases ?? [])],
    merchants: [...(seed.merchants ?? [])],
    merchant_search_cache: [...(seed.cache ?? [])],
    merchant_resolution_jobs: [...(seed.jobs ?? [])],
    expenses: [...(seed.expenses ?? [])],
  };
  const calls = { rpc: [] as string[], writes: [] as string[] };
  const value = (row: Row, column: string): unknown => {
    if (!column.includes(".")) return row[column];
    const [relation, field] = column.split(".");
    // merchant_resolution_jobs -> expenses (inner join on transaction_id).
    const related = tables[relation].find((entry) =>
      entry.id === row.transaction_id
    );
    return related ? related[field] : Symbol("no related row");
  };
  const supabase = {
    rpc(name: string, args: Record<string, unknown>) {
      calls.rpc.push(name);
      if (name === "merchant_resolution_descriptor_key") {
        const text = String(args.p_merchant ?? "").trim().toLowerCase();
        return Promise.resolve({ data: text || null, error: null });
      }
      if (name === "consume_merchant_search_quota") {
        return Promise.resolve({ data: true, error: null });
      }
      if (name === "claim_merchant_search_refresh") {
        return Promise.resolve({ data: true, error: null });
      }
      if (name === "complete_merchant_search_refresh") {
        tables.merchant_search_cache.push({
          normalized_query: args.p_normalized_query,
          provider: "logo_dev",
          candidates: args.p_candidates,
          expires_at: args.p_expires_at,
        });
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = [];
      let mode: "select" | "update" | "upsert" | "insert" = "select";
      let payload: Row = {};
      let conflict: string[] = [];
      let max = Infinity;
      const rows = () => tables[table].filter((row) => filters.every((f) => f(row)));
      const run = () => {
        if (mode === "update") {
          calls.writes.push(`update:${table}`);
          for (const row of rows()) Object.assign(row, payload);
          return { data: null, error: null };
        }
        if (mode === "upsert") {
          calls.writes.push(`upsert:${table}`);
          const existing = tables[table].find((row) =>
            conflict.every((column) => row[column] === payload[column])
          );
          if (existing) Object.assign(existing, payload);
          else tables[table].push({ ...payload });
          return { data: null, error: null };
        }
        if (mode === "insert") {
          calls.writes.push(`insert:${table}`);
          const created = { id: `${table}-${tables[table].length + 1}`, ...payload };
          tables[table].push(created);
          return { data: created, error: null };
        }
        return { data: rows().slice(0, max), error: null };
      };
      const query: Record<string, unknown> = {
        select: () => query,
        eq: (column: string, expected: unknown) => {
          filters.push((row) => value(row, column) === expected);
          return query;
        },
        is: (column: string, expected: unknown) => {
          filters.push((row) => (value(row, column) ?? null) === expected);
          return query;
        },
        in: (column: string, expected: unknown[]) => {
          filters.push((row) => expected.includes(value(row, column)));
          return query;
        },
        gt: (column: string, expected: string) => {
          filters.push((row) => String(value(row, column)) > expected);
          return query;
        },
        gte: (column: string, expected: string) => {
          filters.push((row) => String(value(row, column)) >= expected);
          return query;
        },
        not: () => query,
        limit: (count: number) => {
          max = count;
          return query;
        },
        update: (next: Row) => {
          mode = "update";
          payload = next;
          return query;
        },
        upsert: (next: Row, options: { onConflict: string }) => {
          mode = "upsert";
          payload = next;
          conflict = options.onConflict.split(",");
          return Promise.resolve(run());
        },
        insert: (next: Row) => {
          mode = "insert";
          payload = next;
          return query;
        },
        maybeSingle: () => {
          const result = run();
          return Promise.resolve({
            data: Array.isArray(result.data)
              ? result.data[0] ?? null
              : result.data,
            error: null,
          });
        },
        then: (resolve: (result: unknown) => unknown) => resolve(run()),
      };
      return query;
    },
  };
  return { supabase, tables, calls };
}

const tesco = { id: "m-tesco", canonical_name: "Tesco", domain: "tesco.com" };
const item = (merchant?: string, extra: Record<string, unknown> = {}) => ({
  type: "expense",
  amount: 12.5,
  currency: "GBP",
  ...(merchant ? { merchant } : {}),
  ...extra,
});
const approved = (merchant: string, extra = {}): MerchantSourceVerdict => ({
  approved: true,
  merchant,
  evidence: merchant,
  ...extra,
});

interface Harness {
  db: ReturnType<typeof database>;
  discoveries: string[];
  selections: Array<{ merchant: string; domains: string[] }>;
}

function harness(
  seed: Parameters<typeof database>[0],
  options: {
    discovered?: Array<{ name: string; domain: string }>;
    select?: (domains: string[]) => string | null;
    selectDelayMs?: number;
  } = {},
) {
  const state: Harness = { db: database(seed), discoveries: [], selections: [] };
  const merchantContext = {
    supabase: state.db.supabase,
    userId: "user",
    logoDevSecretKey: "secret",
    preferredTimezone: "Europe/London",
  };
  const pipeline: typeof enrichAnalyzedMerchantItems = (params) =>
    enrichAnalyzedMerchantItems({
      ...params,
      dependencies: {
        discoverCandidates: (merchant) => {
          state.discoveries.push(merchant);
          return Promise.resolve(options.discovered ?? []);
        },
        selectCandidate: async ({ merchant, candidates }) => {
          state.selections.push({
            merchant,
            domains: candidates.map((candidate) => candidate.domain),
          });
          if (options.selectDelayMs) {
            await new Promise((resolve) =>
              setTimeout(resolve, options.selectDelayMs)
            );
          }
          const domain = options.select
            ? options.select(candidates.map((candidate) => candidate.domain))
            : null;
          return candidates.find((candidate) => candidate.domain === domain) ??
            null;
        },
      },
    });
  const lookup = (merchant: string) =>
    lookupInternalMerchantIdentity({
      supabase: state.db.supabase,
      userId: "user",
      merchant,
    });
  const resolve = (
    items: Record<string, unknown>[],
    verdicts: (MerchantSourceVerdict | null)[],
    budgetMs = 500,
  ) =>
    resolveInteractiveMerchantIdentity({
      items,
      verdicts,
      merchantContext,
      lookup,
      budgetMs,
      pipeline,
    });
  const complete = (
    items: Record<string, unknown>[],
    verdicts: (MerchantSourceVerdict | null)[],
    deferred: number[],
    since = "2026-12-10T10:00:00.000Z",
  ) =>
    completeDeferredMerchantIdentity({
      items,
      verdicts,
      deferred,
      merchantContext,
      lookup,
      since,
      timeoutMs: 500,
      settleDelayMs: 0,
      pipeline,
    });
  return { ...state, resolve, complete, merchantContext };
}

const userMap = (merchantId: string, extra: Row = {}): Row => ({
  user_id: "user",
  normalized_pattern: "tesco",
  evidence_context_key: "merchant_text",
  evidence_type: "user_confirmed_transaction",
  action: "map",
  merchant_id: merchantId,
  ...extra,
});
const future = "2099-01-01T00:00:00.000Z";

Deno.test("verdict gating is unchanged: no approved grounded verdict means a per-row abstention", async () => {
  const h = harness({ overrides: [userMap(tesco.id)], merchants: [tesco] });
  const result = await h.resolve(
    [item(), item("Tesco"), item("Tesco"), item("Tesco")],
    [
      null,
      null,
      approved("Tesco Extra"),
      { ...approved("Tesco"), approved: false } as never,
    ],
  );
  for (const row of result.items) {
    assertEquals(row.merchant_auto_resolution_blocked, true);
    assertEquals(row.merchant_id, undefined);
  }
  assertEquals(result.deferred, []);
  assertEquals(h.discoveries, []);
});

Deno.test("a user's own correction is returned at once and is never re-checked; a suppression abstains", async () => {
  const mapped = harness({ overrides: [userMap(tesco.id)], merchants: [tesco] });
  const known = await mapped.resolve([item("Tesco")], [approved("Tesco")]);
  assertEquals(known.items[0].merchant_id, tesco.id);
  assertEquals(known.items[0].merchant_domain, "tesco.com");
  assertEquals(known.items[0].merchant_resolution_source, "user_exact");
  assertEquals(known.items[0].merchant_auto_resolution_blocked, undefined);
  assertEquals(mapped.selections, []);

  const suppressed = harness({
    overrides: [userMap(null as never, { action: "suppress", merchant_id: null })],
    aliases: [{ normalized_pattern: "tesco", is_trusted: true, merchant_id: tesco.id }],
    merchants: [tesco],
  });
  const blocked = await suppressed.resolve([item("Tesco")], [approved("Tesco")]);
  assertEquals(blocked.items[0].merchant_auto_resolution_blocked, true);
  assertEquals(blocked.items[0].merchant_id, undefined);
  assertEquals(blocked.deferred, []);
});

Deno.test("a trusted alias still needs the regional check: approved is assigned, declined is a per-row abstention", async () => {
  const seed = {
    aliases: [{ normalized_pattern: "tesco", is_trusted: true, merchant_id: tesco.id }],
    merchants: [tesco],
  };
  const fits = harness(seed, { select: () => "tesco.com" });
  const assigned = await fits.resolve([item("Tesco")], [approved("Tesco")]);
  assertEquals(assigned.items[0].merchant_id, tesco.id);
  assertEquals(assigned.items[0].merchant_resolution_source, "trusted_exact");
  assertEquals(fits.selections.length, 1);
  assertEquals(assigned.deferred, []);

  const declined = harness(seed, { select: () => null });
  const abstained = await declined.resolve([item("Tesco")], [approved("Tesco")]);
  assertEquals(abstained.items[0].merchant_id, undefined);
  assertEquals(abstained.items[0].merchant_auto_resolution_blocked, true);
  // The row is saved blocked, so the worker can never assign the alias.
  assertEquals(abstained.deferred, []);
});

Deno.test("automatically recorded evidence is verified like an alias, never trusted as the user's", async () => {
  for (
    const overrides of [
      [userMap(tesco.id, { evidence_type: "automatic_evidenced_domain" })],
      [userMap(tesco.id, {
        evidence_context_key: AI_ANALYSIS_EVIDENCE_CONTEXT,
        evidence_type: "automatic_ai_analysis",
      })],
    ]
  ) {
    const declined = harness({ overrides, merchants: [tesco] }, {
      select: () => null,
    });
    const result = await declined.resolve([item("Tesco")], [approved("Tesco")]);
    assertEquals(declined.selections.length, 1);
    assertEquals(result.items[0].merchant_id, undefined);
    assertEquals(result.items[0].merchant_auto_resolution_blocked, true);

    const fits = harness({ overrides, merchants: [tesco] }, {
      select: () => "tesco.com",
    });
    const assigned = await fits.resolve([item("Tesco")], [approved("Tesco")]);
    assertEquals(assigned.items[0].merchant_id, tesco.id);
    assertEquals(
      String(assigned.items[0].merchant_resolution_source).startsWith("user_"),
      false,
    );
  }
});

Deno.test("cached candidates keep candidate review and abstention without any external request", async () => {
  const cache = (candidates: unknown[]) => [{
    normalized_query: "tesco",
    provider: "logo_dev",
    candidates,
    expires_at: future,
  }];
  // One cached candidate: offered for review, row abstains (as before).
  const one = harness({ cache: cache([{ name: "Tesco", domain: "tesco.com" }]) });
  const review = await one.resolve([item("Tesco")], [approved("Tesco")]);
  assertEquals(review.items[0].merchant_auto_resolution_blocked, true);
  assertEquals(review.items[0].merchant_candidates, [
    { name: "Tesco", domain: "tesco.com" },
  ]);
  assertEquals(review.deferred, []);
  assertEquals(one.discoveries, []);
  assertEquals(one.db.calls.rpc.includes("consume_merchant_search_quota"), false);

  // Several cached candidates: the regional selection decides, in the request.
  const several = [
    { name: "Tesco", domain: "tesco.com" },
    { name: "Tesco Ireland", domain: "tesco.ie" },
  ];
  const chosen = harness({ cache: cache(several) }, { select: () => "tesco.ie" });
  const selected = await chosen.resolve([item("Tesco")], [approved("Tesco")]);
  assertEquals(selected.items[0].merchant_domain, "tesco.ie");
  assertEquals(selected.items[0].merchant_auto_resolution_blocked, undefined);
  assertEquals(chosen.discoveries, []);

  const unsure = harness({ cache: cache(several) }, { select: () => null });
  const ambiguous = await unsure.resolve([item("Tesco")], [approved("Tesco")]);
  assertEquals(ambiguous.items[0].merchant_auto_resolution_blocked, true);
  assertEquals(ambiguous.items[0].merchant_candidates, several);

  // A cached empty result is a decided abstention, not a reason to defer.
  const none = harness({ cache: cache([]) });
  const empty = await none.resolve([item("Tesco")], [approved("Tesco")]);
  assertEquals(empty.items[0].merchant_auto_resolution_blocked, true);
  assertEquals(empty.deferred, []);
});

Deno.test("a merchant that needs discovery is deferred: no identity, no abstention, no external request in the request", async () => {
  const h = harness({}, { discovered: [{ name: "Tesco", domain: "tesco.com" }] });
  const result = await h.resolve(
    [item("Tesco"), item(), item("Bloom")],
    [approved("Tesco"), null, approved("Bloom")],
  );
  assertEquals(result.deferred, [0, 2]);
  for (const index of [0, 2]) {
    assertEquals(result.items[index].merchant_id, undefined);
    assertEquals(result.items[index].merchant_auto_resolution_blocked, undefined);
    assertEquals("merchant_discovery_deferred" in result.items[index], false);
  }
  assertEquals(result.items[1].merchant_auto_resolution_blocked, true);
  assertEquals(h.discoveries, []);
  assertEquals(h.db.calls.rpc.includes("consume_merchant_search_quota"), false);
  assertEquals(h.db.calls.rpc.includes("claim_merchant_search_refresh"), false);
  assertEquals(h.db.calls.writes, []);
});

Deno.test("an undecided item keeps the previous timeout outcome and never delays the others", async () => {
  const h = harness({
    overrides: [userMap(tesco.id)],
    aliases: [{ normalized_pattern: "bloom", is_trusted: true, merchant_id: "m-bloom" }],
    merchants: [tesco, { id: "m-bloom", canonical_name: "Bloom", domain: "bloom.example" }],
  }, { select: () => "bloom.example", selectDelayMs: 300 });
  const started = Date.now();
  const result = await h.resolve(
    [item("Tesco"), item("Bloom")],
    [approved("Tesco"), approved("Bloom")],
    60,
  );
  assertEquals(Date.now() - started < 250, true);
  assertEquals(result.items[0].merchant_id, tesco.id);
  assertEquals(result.items[1].merchant_id, undefined);
  assertEquals(result.items[1].merchant_auto_resolution_blocked, true);
  assertEquals(result.deferred, []);
  await new Promise((resolve) => setTimeout(resolve, 300));
});

const savedRow = (id: string, extra: Row = {}): Row => ({
  id,
  user_id: "user",
  merchant_id: null,
  deleted_at: null,
  ...extra,
});
const job = (transactionId: string, extra: Row = {}): Row => ({
  transaction_id: transactionId,
  descriptor_key: "tesco",
  evidence_context_key: "merchant_text",
  status: "unresolved",
  created_at: "2026-12-10T10:00:05.000Z",
  next_attempt_at: "2027-01-09T10:00:05.000Z",
  ...extra,
});

Deno.test("background discovery records inferred evidence in its own context and re-arms only the owner's rows", async () => {
  const h = harness({
    expenses: [
      savedRow("mine"),
      savedRow("theirs", { user_id: "someone-else" }),
      savedRow("resolved", { merchant_id: "m-other" }),
      savedRow("deleted", { deleted_at: "2026-12-10T10:00:06.000Z" }),
      savedRow("older"),
      savedRow("pending"),
    ],
    jobs: [
      job("mine"),
      job("theirs"),
      job("resolved"),
      job("deleted"),
      job("older", { created_at: "2026-12-01T00:00:00.000Z" }),
      job("pending", { status: "pending", next_attempt_at: null }),
    ],
  }, {
    discovered: [
      { name: "Tesco", domain: "tesco.com" },
      { name: "Tesco Ireland", domain: "tesco.ie" },
    ],
    select: () => "tesco.com",
  });
  const outcome = await h.complete([item("Tesco")], [approved("Tesco")], [0]);
  assertEquals(outcome, { resolved: 1, abstained: 0 });
  assertEquals(h.discoveries, ["Tesco"]);

  const evidence = h.db.tables.merchant_user_overrides;
  assertEquals(evidence.length, 1);
  assertEquals(evidence[0].evidence_context_key, AI_ANALYSIS_EVIDENCE_CONTEXT);
  assertEquals(evidence[0].evidence_type, "automatic_ai_analysis");
  assertEquals(evidence[0].user_id, "user");
  // The resolver reads it only as inferred evidence, never as a user choice.
  const resolution = await resolveMerchantInternally(h.db.supabase, {
    userId: "user",
    descriptorKey: "tesco",
    evidenceContextKey: "merchant_text",
    structuredKey: null,
    mode: "INTERNAL_ONLY",
  });
  assertEquals(resolution.source, "auto_analysis");
  assertEquals(resolution.merchantId, evidence[0].merchant_id);

  const jobs = Object.fromEntries(
    h.db.tables.merchant_resolution_jobs.map((row) => [row.transaction_id, row]),
  );
  // Only this user's unresolved, still-unassigned row from this request.
  assertEquals(jobs.mine.next_attempt_at !== "2027-01-09T10:00:05.000Z", true);
  for (const untouched of ["theirs", "resolved", "deleted", "older"]) {
    assertEquals(jobs[untouched].next_attempt_at, "2027-01-09T10:00:05.000Z");
  }
  // A pending row needs nothing: the worker finds the evidence when it runs.
  assertEquals(jobs.pending.status, "pending");
});

Deno.test("inferred evidence can never replace or outrank a user's correction or suppression", async () => {
  for (
    const [override, expected] of [
      [userMap("m-user-choice"), { merchantId: "m-user-choice", source: "user_exact" }],
      [
        userMap(null as never, { action: "suppress", merchant_id: null }),
        { merchantId: null, source: "suppressed" },
      ],
    ] as const
  ) {
    const db = database({ overrides: [{ ...override }] });
    await recordAnalyzedMerchantEvidence({
      supabase: db.supabase,
      userId: "user",
      descriptorKey: "tesco",
      merchantId: "m-inferred",
    });
    // The user's row is untouched; the inferred row sits beside it.
    assertEquals(db.tables.merchant_user_overrides.length, 2);
    assertEquals(db.tables.merchant_user_overrides[0], override);
    const resolution = await resolveMerchantInternally(db.supabase, {
      userId: "user",
      descriptorKey: "tesco",
      evidenceContextKey: "merchant_text",
      structuredKey: null,
      mode: "INTERNAL_ONLY",
    });
    assertEquals(resolution.merchantId, expected.merchantId);
    assertEquals(resolution.source, expected.source);
  }
  // A later analysis updates its own inferred row; it never adds a second.
  const db = database();
  for (const merchantId of ["m-first", "m-second"]) {
    await recordAnalyzedMerchantEvidence({
      supabase: db.supabase,
      userId: "user",
      descriptorKey: "tesco",
      merchantId,
    });
  }
  assertEquals(db.tables.merchant_user_overrides.length, 1);
  assertEquals(db.tables.merchant_user_overrides[0].merchant_id, "m-second");
});

Deno.test("a declined background identity stops the worker for the owner's rows, as the per-row abstention did", async () => {
  const h = harness({
    expenses: [savedRow("mine"), savedRow("waiting"), savedRow("theirs", { user_id: "someone-else" })],
    jobs: [
      job("mine"),
      job("waiting", { status: "pending", next_attempt_at: null }),
      job("theirs", { status: "pending", next_attempt_at: null }),
    ],
  }, { discovered: [] });
  const outcome = await h.complete([item("Tesco")], [approved("Tesco")], [0]);
  assertEquals(outcome, { resolved: 0, abstained: 1 });
  assertEquals(h.db.tables.merchant_user_overrides, []);
  const jobs = Object.fromEntries(
    h.db.tables.merchant_resolution_jobs.map((row) => [row.transaction_id, row]),
  );
  for (const mine of ["mine", "waiting"]) {
    assertEquals(jobs[mine].status, "unresolved");
    assertEquals(jobs[mine].next_attempt_at, null);
    assertEquals(jobs[mine].last_error, "analysis_abstained");
  }
  assertEquals(jobs.theirs.status, "pending");
  // No transaction row is ever written by the background lane.
  assertEquals(h.db.calls.writes.some((write) => write.endsWith(":expenses")), false);
});

Deno.test("a row the worker was still processing is settled by the second pass", async () => {
  const db = database({
    expenses: [savedRow("mine")],
    jobs: [job("mine", { status: "processing" })],
  });
  const settle = () =>
    settleDeferredMerchantJobs({
      supabase: db.supabase,
      userId: "user",
      descriptorKey: "tesco",
      since: "2026-12-10T10:00:00.000Z",
      outcome: "resolved",
    });
  assertEquals(await settle(), 0);
  // The worker finishes without the evidence it read too early.
  db.tables.merchant_resolution_jobs[0].status = "unresolved";
  assertEquals(await settle(), 1);
  assertEquals(
    db.tables.merchant_resolution_jobs[0].next_attempt_at !==
      "2027-01-09T10:00:05.000Z",
    true,
  );
});

Deno.test("a failed or timed out background run records nothing and leaves rows untouched", async () => {
  const h = harness({ expenses: [savedRow("mine")], jobs: [job("mine")] });
  const failing = await completeDeferredMerchantIdentity({
    items: [item("Tesco")],
    verdicts: [approved("Tesco")],
    deferred: [0],
    merchantContext: h.merchantContext,
    since: "2026-12-10T10:00:00.000Z",
    timeoutMs: 20,
    settleDelayMs: 0,
    pipeline: () => new Promise(() => {}),
  });
  assertEquals(failing, { resolved: 0, abstained: 0 });
  assertEquals(h.db.tables.merchant_user_overrides, []);
  assertEquals(h.db.tables.merchant_resolution_jobs[0].status, "unresolved");
  assertEquals(
    h.db.tables.merchant_resolution_jobs[0].next_attempt_at,
    "2027-01-09T10:00:05.000Z",
  );
});

Deno.test("the user's own merchant search is never narrowed to an inferred identity", async () => {
  const wrong = { id: "m-wrong", canonical_name: "Apple Inc", domain: "apple.com", normalized_name: "apple inc" };
  const right = { id: "m-right", canonical_name: "Apple Market", domain: "applemarket.example", normalized_name: "apple" };
  const search = (overrides: Row[]) =>
    searchMerchantCandidates({
      supabase: database({ overrides, merchants: [wrong, right] }).supabase,
      input: {
        userId: "user",
        descriptorKey: "apple",
        evidenceContextKey: "merchant_text",
        structuredKey: "apple",
        mode: "INTERACTIVE_SEARCH",
      },
      normalizedQuery: "apple",
    });
  // Analysis inferred the wrong merchant for this text. Searching to correct
  // it still shows the ordinary results, not only the inferred one.
  const inferred = await search([{
    user_id: "user",
    normalized_pattern: "apple",
    evidence_context_key: AI_ANALYSIS_EVIDENCE_CONTEXT,
    evidence_type: "automatic_ai_analysis",
    action: "map",
    merchant_id: wrong.id,
  }]);
  assertEquals(inferred.candidates.map((candidate) => candidate.id), [right.id]);
  // A merchant the user confirmed is still the single known answer.
  const confirmed = await search([{
    user_id: "user",
    normalized_pattern: "apple",
    evidence_context_key: "merchant_text",
    evidence_type: "user_confirmed_transaction",
    action: "map",
    merchant_id: wrong.id,
  }]);
  assertEquals(confirmed.candidates.map((candidate) => candidate.id), [wrong.id]);
});
