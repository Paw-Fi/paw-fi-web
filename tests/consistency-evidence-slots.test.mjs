import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PAST_CHOICE_LIMIT } from "../supabase/functions/shared/ai-category-policy.ts";
import { resolveTransactionCategory } from "../supabase/functions/shared/category-resolver.ts";

// Past choices whose category the user has since hidden or deleted are
// dropped by the resolver. They used to be dropped AFTER the database had
// already cut the list to six, so they could use up every place. The resolver
// now reads more rows than it sends and trims to six after filtering.

const USER = "11111111-1111-4111-8111-111111111111";
const allowed = new Set(["groceries", "外食", "مطاعم", "किराना", "อาหาร", "продукты", "other"]);

function fakeDb(evidence) {
  const rpcCalls = [];
  const none = () => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      is: () => chain,
      in: () => chain,
      order: () => chain,
      limit: () => chain,
      abortSignal: () => chain,
      maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve, reject) =>
        Promise.resolve({ data: [], error: null }).then(resolve, reject),
    };
    return chain;
  };
  return {
    rpcCalls,
    from: none,
    rpc(name, args) {
      rpcCalls.push({ name, args });
      // As the database does: strongest first, cut at the requested limit.
      const result = Promise.resolve({
        data: evidence.slice(0, args.p_limit),
        error: null,
      });
      return { abortSignal: () => result, then: (a, b) => result.then(a, b) };
    },
  };
}

const row = (category, index) => ({
  category_name: category,
  signal: 2,
  merchant: "Corner Shop",
  raw_text: `choice ${index}`,
  amount_cents: 100 + index,
  currency: "EUR",
  date: "2026-11-01",
});

async function pastChoicesFor(evidence) {
  const db = fakeDb(evidence);
  const seen = [];
  const resolution = await resolveTransactionCategory({
    supabase: db,
    userId: USER,
    householdId: null,
    transactionType: "expense",
    allowed,
    transaction: { merchant: "Corner Shop", description: "weekly" },
    classify: async (pastChoices) => {
      seen.push(pastChoices);
      return { category: "groceries", reviewed: true };
    },
  });
  assert.equal(seen.length, 1, "exactly one model call, the existing one");
  return { db, pastChoices: seen[0], resolution };
}

test("the read is wider than what is sent, and within the database's ceiling", async () => {
  const { db } = await pastChoicesFor([]);
  assert.equal(db.rpcCalls.length, 1);
  const requested = db.rpcCalls[0].args.p_limit;
  assert.equal(requested, PAST_CHOICE_LIMIT * 4);
  const migration = await readFile(
    new URL(
      "../supabase/migrations/20261209130000_category_learning.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const ceiling = /limit least\(greatest\(coalesce\(p_limit, 6\), 0\), (\d+)\);/.exec(
    migration,
  );
  assert.ok(ceiling, "the limit clamp is where the resolver expects it");
  assert.equal(Number(ceiling[1]), requested);
});

test("hidden or deleted categories no longer use up the six places", async () => {
  const visible = ["groceries", "外食", "مطاعم", "किराना", "อาหาร", "продукты"];
  const evidence = [
    // Stronger and more recent, but none of these categories exists today.
    ...Array.from({ length: 10 }, (_, index) => row("hidden category", index)),
    ...visible.map((category, index) => row(category, 10 + index)),
    row("groceries", 99),
  ];
  const { pastChoices, resolution } = await pastChoicesFor(evidence);
  assert.deepEqual(
    pastChoices.map((choice) => choice.category),
    visible,
  );
  assert.deepEqual(
    pastChoices.map((choice) => choice.description),
    visible.map((_, index) => `choice ${10 + index}`),
  );
  assert.equal(resolution.log.evidenceCount, 6);
});

test("never more than six are sent, in the database's order", async () => {
  const evidence = Array.from({ length: 40 }, (_, index) => row("groceries", index));
  const { pastChoices } = await pastChoicesFor(evidence);
  assert.equal(pastChoices.length, PAST_CHOICE_LIMIT);
  assert.deepEqual(
    pastChoices.map((choice) => choice.description),
    [0, 1, 2, 3, 4, 5].map((index) => `choice ${index}`),
  );
});

test("when every row read is hidden the model gets no history at all", async () => {
  const { pastChoices, resolution } = await pastChoicesFor(
    Array.from({ length: 30 }, (_, index) => row("hidden category", index)),
  );
  assert.equal(pastChoices, undefined);
  assert.equal(resolution.log.evidenceCount, 0);
});
