import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

// Execute the actual backend helper, not a reimplementation of its algorithm.
const source = await readFile(new URL("../supabase/functions/shared/household-auto-split.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
const { buildHouseholdSplitRecords, fetchHouseholdAutoSplitSettings, resolveEffectiveSplit } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const fixtures = JSON.parse(await readFile(new URL("../../moneko-mobile/test/fixtures/household_split_allocation_cases.json", import.meta.url), "utf8"));
for (const fixture of fixtures) {
  test(`backend/mobile fixture ${fixture.type} ${fixture.cents} cents is stable and ID-keyed`, () => {
    const field = fixture.type === "amount" ? "amount" : fixture.type === "percentage" ? "percentage" : "shares";
    const custom = fixture.type === "equal" ? null : {
      splitType: fixture.type,
      memberSplits: fixture.members.map((userId, index) => ({ userId, [field]: fixture.values[index] })),
    };
    const original = JSON.stringify(custom);
    for (const reverse of [false, true]) {
      const result = buildHouseholdSplitRecords({
        householdId: "household", transactionId: "new-expense", payerUserId: "user-a",
        amountCents: fixture.cents, currency: "EUR", description: null,
        members: (reverse ? [...fixture.members].reverse() : fixture.members).map(user_id => ({ user_id })),
        customSplits: custom, splitGroupId: "new-group",
      });
      assert.equal(result.ok, true);
      assert.deepEqual(Object.fromEntries(result.lines.map(line => [line.user_id, line.amount_cents])), fixture.expected);
      assert.equal(result.lines.reduce((sum, line) => sum + line.amount_cents, 0), fixture.cents);
    }
    assert.equal(JSON.stringify(custom), original, "caller allocations are never mutated or reassigned by position");
  });
}

// A payer who is not in the Space used to become its first member (release
// audit L-7); the rounding by stable ID never depended on who paid.
test("stable rounding keeps the named payer, and a payer outside the Space is refused", () => {
  const build=payerUserId=>buildHouseholdSplitRecords({householdId:"household",transactionId:"new-expense",
    payerUserId,amountCents:10,currency:"EUR",description:null,
    members:[{user_id:"user-c"},{user_id:"user-b"},{user_id:"user-a"}],customSplits:null});
  const result=build("user-b");
  assert.equal(result.ok,true);
  assert.equal(result.group.payer_user_id,"user-b");
  assert.deepEqual(Object.fromEntries(result.lines.map(line=>[line.user_id,line.amount_cents])),
    {"user-a":4,"user-b":3,"user-c":3});
  assert.deepEqual(build("not-a-member"),{ok:false,code:"PAYER_NOT_MEMBER",error:"Payer must be a current household member"});
});

// B14: both apps show and project these splits before the server saves them.
const { cases: defaults } = JSON.parse(await readFile(new URL("./fixtures/space-default-split-cases.json", import.meta.url), "utf8"));
for (const { name, members, cents, config, type, values, expected } of defaults) {
  test(`the Space's default split: ${name}`, async () => {
    const row = { ai_use_default_split: true, ai_default_split_config: config };
    const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: row, error: null }) };
    const settings = fetchHouseholdAutoSplitSettings({ from: () => query }, "household");
    if (type === null) return assert.rejects(settings, /settings are invalid/);
    const split = resolveEffectiveSplit(undefined, await settings);
    const result = buildHouseholdSplitRecords({
      householdId: "household", transactionId: "moved", payerUserId: "a", amountCents: cents, currency: "EUR",
      description: null, members: members.map((user_id) => ({ user_id })), customSplits: split.customSplits,
      reconcileMemberChanges: split.source === "default", splitGroupId: "group",
    });
    assert.equal(result.ok, true);
    assert.equal(result.group.split_type, type);
    assert.deepEqual(Object.fromEntries(result.lines.map((line) => [line.user_id, line.amount_cents])), expected);
    if (type === "percentage" || type === "shares") {
      assert.deepEqual(Object.fromEntries(result.lines.map((line) => [line.user_id, line[type] ?? 0])), values);
    }
  });
}
