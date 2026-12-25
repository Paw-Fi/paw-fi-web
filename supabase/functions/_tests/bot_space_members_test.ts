/// <reference lib="deno.ns" />

// The bots' reads of Space members and writes of a Space's default split.
//
// household_members.user_id references auth.users, so PostgREST cannot embed
// public.users from household_members. The fake below answers such an embed
// the way PostgREST does, with PGRST200.

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  resolveHouseholdSplitConfig,
  resolveMemberIdByName,
} from "../shared/bot/household-utils.ts";
import {
  createBotSpace,
  updateBotSpaceSettings,
} from "../shared/bot/space-tools.ts";
import {
  buildHouseholdSplitRecords,
  fetchHouseholdAutoSplitSettings,
} from "../shared/household-auto-split.ts";

const SPACE = "11111111-1111-4111-8111-111111111111";
const ALICE = "aaaaaaaa-1111-4111-8111-111111111111";
const BOB = "bbbbbbbb-1111-4111-8111-111111111111";
const CHLOE = "cccccccc-1111-4111-8111-111111111111";

type Row = Record<string, unknown>;
type Write = { table: string; kind: "insert" | "update"; values: Row };

function fakeSupabase(options: { members?: string[]; household?: Row } = {}) {
  const members = options.members ?? [ALICE, BOB];
  const profiles: Row[] = [
    { id: ALICE, full_name: "Alice Martin", email: "alice@example.com" },
    { id: BOB, full_name: "Bob Tanaka", email: "bob@example.com" },
    { id: CHLOE, full_name: "Chloé Dubois", email: "chloe@example.com" },
  ];
  const household: Row = {
    id: SPACE,
    name: "Home",
    owner_id: ALICE,
    ai_use_default_split: true,
    ai_default_split_config: null,
    ...options.household,
  };
  const writes: Write[] = [];

  const query = (table: string) => {
    let columns = "";
    let pending: Write | null = null;
    const filters: Record<string, unknown> = {};
    const resolve = (): { data: unknown; error: unknown } => {
      if (pending) {
        writes.push(pending);
        if (pending.kind === "update") Object.assign(household, pending.values);
        return { data: { ...household, ...pending.values }, error: null };
      }
      if (table === "household_members") {
        if (/\busers\s*\(/.test(columns)) {
          return {
            data: null,
            error: {
              code: "PGRST200",
              message:
                "Could not find a relationship between 'household_members' and 'users' in the schema cache",
            },
          };
        }
        const rows = members.map((user_id) => ({
          user_id,
          role: user_id === ALICE ? "owner" : "member",
        }));
        return {
          data: filters.user_id
            ? rows.find((row) => row.user_id === filters.user_id) ?? null
            : rows,
          error: null,
        };
      }
      if (table === "users") {
        const ids = (filters.id as string[] | undefined) ?? [];
        return {
          data: profiles.filter((row) => ids.includes(String(row.id))),
          error: null,
        };
      }
      if (table === "households") return { data: household, error: null };
      return { data: null, error: { message: `unexpected table ${table}` } };
    };
    const builder = {
      select(value: string) {
        columns = value;
        return builder;
      },
      eq(column: string, value: unknown) {
        filters[column] = value;
        return builder;
      },
      in(column: string, values: unknown[]) {
        filters[column] = values;
        return builder;
      },
      insert(values: Row) {
        pending = { table, kind: "insert", values };
        return builder;
      },
      update(values: Row) {
        pending = { table, kind: "update", values };
        return builder;
      },
      maybeSingle: () => Promise.resolve(resolve()),
      single: () => Promise.resolve(resolve()),
      then(
        onfulfilled: (value: { data: unknown; error: unknown }) => unknown,
        onrejected?: (reason: unknown) => unknown,
      ) {
        return Promise.resolve(resolve()).then(onfulfilled, onrejected);
      },
    };
    return builder;
  };

  return { client: { from: query }, writes, household };
}

Deno.test("a named payer and member splits reach the save, in any script", async () => {
  const { client } = fakeSupabase();
  const config = await resolveHouseholdSplitConfig(
    client,
    SPACE,
    ALICE,
    100,
    {
      payer_name: "ＢＯＢ",
      member_splits: [
        { member_name: "Alice", percentage: 70 },
        { member_name: "bob", percentage: 30 },
      ],
    },
  );
  assertEquals(accepted(config).payerUserId, BOB);
  assertEquals(accepted(config).customSplits, {
    splitType: "percentage",
    memberSplits: [
      { userId: ALICE, percentage: 70 },
      { userId: BOB, percentage: 30 },
    ],
  });

  const paidByBob = await resolveHouseholdSplitConfig(
    client,
    SPACE,
    ALICE,
    100,
    { payer_name: "Bob Tanaka" },
  );
  assertEquals(paidByBob, { payerUserId: BOB });
});

/** The split that is sent; a refusal fails the test. */
const accepted = (
  config: Awaited<ReturnType<typeof resolveHouseholdSplitConfig>>,
) => {
  assert(!("error" in config), JSON.stringify(config));
  return config;
};
const resolve = (
  args: Record<string, unknown>,
  total = 100,
  members = [ALICE, BOB, CHLOE],
) =>
  resolveHouseholdSplitConfig(
    fakeSupabase({ members }).client,
    SPACE,
    ALICE,
    total,
    args,
  );
const refusalCode = async (...args: Parameters<typeof resolve>) => {
  const config = await resolve(...args);
  return "error" in config ? config.code : config;
};

Deno.test("a name that is no member of the Space is asked about", async () => {
  for (
    const args of [
      { payer_name: "カルラ" },
      { payer_name: "Кирилл", split_type: "equal" },
      // In the name of Alice and of Chloé.
      { payer_name: "l" },
      { member_splits: [{ member_name: "كارلا", amount: 20 }] },
      { split_type: "equal", member_splits: [{ member_name: "卡拉" }] },
      { member_splits: [{ amount: 20 }] },
    ]
  ) {
    assertEquals(
      await refusalCode(args),
      "MEMBER_NOT_FOUND",
      JSON.stringify(args),
    );
  }
  // Without a payer or a split there is nobody to look up.
  assertEquals(await resolve({ split_type: "amount" }), {});
});

Deno.test("a member named exactly is meant, also when another name contains it", async () => {
  const members = [
    { user_id: ALICE, users: { full_name: "Mariana" } },
    { user_id: BOB, users: { full_name: "Ana" } },
  ];
  assertEquals(resolveMemberIdByName(members, "ana"), BOB);
  assertEquals(resolveMemberIdByName(members, "an"), null);
});

Deno.test("members who cannot be read are not taken for a request without a split", async () => {
  const failing = {
    from: () => ({
      select: () => ({
        eq: () =>
          Promise.resolve({ data: null, error: { message: "timeout" } }),
      }),
    }),
  };
  for (const args of [{ payer_name: "Bob" }, { split_type: "equal" }]) {
    const config = await resolveHouseholdSplitConfig(
      failing,
      SPACE,
      ALICE,
      100,
      args,
    );
    assertEquals(
      "error" in config && [config.code, config.error_kind],
      ["SPACE_MEMBERS_UNAVAILABLE", "failure"],
    );
  }
});

Deno.test("values that do not make up the whole are asked about, not corrected", async () => {
  type Value = Record<string, unknown>;
  const alice = (value: Value) => ({ member_name: "Alice", ...value });
  const bob = (value: Value) => ({ member_name: "Bob", ...value });
  const chloe = (value: Value) => ({ member_name: "Chloé", ...value });
  for (
    const member_splits of [
      [alice({ amount: 30 }), bob({ amount: 30 }), chloe({ amount: 30 })],
      [bob({ amount: 120 })],
      [alice({ amount: -20 }), bob({ amount: 60 }), chloe({ amount: 60 })],
      [
        alice({ percentage: 33 }),
        bob({ percentage: 33 }),
        chloe({ percentage: 33 }),
      ],
      [alice({ percentage: 80 }), bob({ percentage: 40 })],
      [alice({ shares: 1.5 }), bob({ shares: 1 }), chloe({ shares: 1 })],
      // Chloé's part is not said.
      [alice({ shares: 2 }), bob({ shares: 1 })],
      [alice({ amount: 50 }), alice({ amount: 50 })],
      // An equal split covers every member: this one would add Chloé.
      [alice({}), bob({})],
    ]
  ) {
    assertEquals(
      await refusalCode({ member_splits }),
      "SPLIT_RULE",
      JSON.stringify(member_splits),
    );
  }
  assertEquals(
    await refusalCode({
      split_type: "equal",
      member_splits: [alice({}), bob({})],
    }),
    "SPLIT_RULE",
  );
  // Between two people an equal split is always between both.
  const between = await resolve(
    { split_type: "equal", member_splits: [bob({})] },
    100,
    [ALICE, BOB],
  );
  assertEquals(accepted(between).customSplits, {
    splitType: "equal",
    memberSplits: [{ userId: ALICE }, { userId: BOB }],
  });
});

Deno.test("a split is stored to the cent, and who takes no part owes nothing", async () => {
  const members = Array.from(
    { length: 7 },
    (_, index) => `${index}0000000-1111-4111-8111-111111111111`,
  );
  const config = await resolveHouseholdSplitConfig(
    fakeSupabase({ members }).client,
    SPACE,
    members[0],
    10,
    { member_splits: [{ member_name: "me", amount: 0 }] },
  );
  const lines = (
    memberIds: string[],
    amountCents: number,
    // deno-lint-ignore no-explicit-any
    customSplits: any,
  ) => {
    const built = buildHouseholdSplitRecords({
      householdId: SPACE,
      transactionId: SPACE,
      payerUserId: memberIds[0],
      amountCents,
      currency: "EUR",
      description: null,
      members: memberIds.map((user_id) => ({ user_id })),
      customSplits,
    });
    assert(built.ok, JSON.stringify(built));
    return built.lines.map((line) => line.amount_cents);
  };
  // 10.00 for six members: 1.67 six times would be 10.02.
  assertEquals(
    lines(members, 1000, accepted(config).customSplits),
    [0, 167, 167, 167, 167, 166, 166],
  );

  const shares = await resolve({
    member_splits: [
      { member_name: "me", shares: 1 },
      { member_name: "Bob", shares: 1 },
      { member_name: "Chloé", shares: 0 },
    ],
  });
  assertEquals(
    lines([ALICE, BOB, CHLOE], 10000, accepted(shares).customSplits),
    [5000, 5000, 0],
  );
});

Deno.test("without a named payer none is sent, so an edit keeps its own", async () => {
  const { client } = fakeSupabase();
  for (
    const args of [
      { split_type: "equal" },
      { member_splits: [{ member_name: "Alice", percentage: 70 }] },
      { split_type: "percentage" },
    ]
  ) {
    const config = await resolveHouseholdSplitConfig(
      client,
      SPACE,
      ALICE,
      100,
      args,
    );
    assertEquals(accepted(config).payerUserId, undefined, JSON.stringify(args));
  }
});

Deno.test("an equal split the user asked for is sent as equal, in every form", async () => {
  const { client } = fakeSupabase();
  const equal = {
    splitType: "equal",
    memberSplits: [{ userId: ALICE }, { userId: BOB }],
  };
  for (
    const args of [
      { split_type: "equal" },
      {
        member_splits: [
          { member_name: "Alice", percentage: 50 },
          { member_name: "Bob", percentage: 50 },
        ],
      },
      {
        split_type: "amount",
        member_splits: [
          { member_name: "Alice", amount: 40 },
          { member_name: "Bob", amount: 40 },
        ],
      },
      {
        split_type: "shares",
        member_splits: [
          { member_name: "Alice", shares: 1 },
          { member_name: "Bob", shares: 1 },
        ],
      },
    ]
  ) {
    const config = await resolveHouseholdSplitConfig(
      client,
      SPACE,
      ALICE,
      80,
      args,
    );
    assertEquals(accepted(config).customSplits, equal, JSON.stringify(args));
  }
});

Deno.test("a split without a value for any member leaves the Space default in place", async () => {
  const { client } = fakeSupabase();
  for (
    const member_splits of [
      [{ member_name: "Bob" }],
      [],
    ]
  ) {
    const config = await resolveHouseholdSplitConfig(
      client,
      SPACE,
      ALICE,
      80,
      { member_splits },
    );
    assertEquals(
      accepted(config).customSplits,
      undefined,
      JSON.stringify(member_splits),
    );
  }
});

Deno.test("a default split given by member names is stored as the app stores it, and saves can read it", async () => {
  const { client, writes, household } = fakeSupabase();
  const result = await updateBotSpaceSettings({
    supabase: client,
    userId: ALICE,
    args: {
      space_id: SPACE,
      ai_default_split_config: {
        split_type: "percentage",
        member_splits: [
          { member_name: "Alice", percentage: 60 },
          { member_name: "bob@example.com", percentage: 40 },
        ],
      },
    },
    spaceMap: new Map([[SPACE, { id: SPACE, name: "Home", isPortfolio: false }]]),
  });
  assert(!("error" in result), JSON.stringify(result));
  assertEquals(writes.length, 1);
  assertEquals(writes[0].values.ai_default_split_config, {
    splitType: "percentage",
    memberSplits: [
      { userId: ALICE, percentage: 60 },
      { userId: BOB, percentage: 40 },
    ],
  });

  // The save functions read the stored value back without failing.
  const settings = await fetchHouseholdAutoSplitSettings(
    { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: household, error: null }) }) }) }) } as never,
    SPACE,
  );
  assertEquals(settings.defaultConfig?.memberSplits.length, 2);

  // Equal needs no template: it is stored as no template.
  await updateBotSpaceSettings({
    supabase: client,
    userId: ALICE,
    args: { space_id: SPACE, ai_default_split_config: { split_type: "equal" } },
    spaceMap: new Map([[SPACE, { id: SPACE, name: "Home", isPortfolio: false }]]),
  });
  assertEquals(writes[1].values.ai_default_split_config, null);
});

Deno.test("three times 33.33 percent is a default split, three times 33.3 is not", async () => {
  for (const [percentage, stored] of [[33.33, 1], [33.3, 0]]) {
    const { client, writes } = fakeSupabase({ members: [ALICE, BOB, CHLOE] });
    const result = await updateBotSpaceSettings({
      supabase: client,
      userId: ALICE,
      args: {
        space_id: SPACE,
        ai_default_split_config: {
          split_type: "percentage",
          member_splits: ["Alice", "Bob", "Chloé"].map((member_name) => ({
            member_name,
            percentage,
          })),
        },
      },
      spaceMap: new Map([[SPACE, { id: SPACE, name: "Home", isPortfolio: false }]]),
    });
    assertEquals("error" in result, stored === 0, JSON.stringify(result));
    assertEquals(writes.length, stored);
  }
});

Deno.test("a default split the saves could not use is refused, and nothing is written", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["a member is missing", {
      split_type: "shares",
      member_splits: [{ member_name: "Alice", shares: 2 }],
    }],
    ["a name matches no member", {
      split_type: "percentage",
      member_splits: [
        { member_name: "Alice", percentage: 50 },
        { member_name: "Zed", percentage: 50 },
      ],
    }],
    ["percentages do not total 100", {
      split_type: "percentage",
      member_splits: [
        { member_name: "Alice", percentage: 60 },
        { member_name: "Bob", percentage: 60 },
      ],
    }],
    ["fixed amounts cannot fit every expense", {
      split_type: "amount",
      member_splits: [
        { member_name: "Alice", amount: 10 },
        { member_name: "Bob", amount: 10 },
      ],
    }],
    ["the same member twice", {
      split_type: "shares",
      member_splits: [
        { member_name: "Alice", shares: 1 },
        { member_name: "alice@example.com", shares: 1 },
      ],
    }],
  ];
  for (const [label, config] of cases) {
    const { client, writes } = fakeSupabase();
    const result = await updateBotSpaceSettings({
      supabase: client,
      userId: ALICE,
      args: { space_id: SPACE, ai_default_split_config: config },
      spaceMap: new Map([[SPACE, { id: SPACE, name: "Home", isPortfolio: false }]]),
    });
    assert("error" in result, `${label}: ${JSON.stringify(result)}`);
    assertEquals(writes, [], label);
  }
});

Deno.test("a new Space takes an equal default only, because nobody else has joined yet", async () => {
  const custom = fakeSupabase();
  const refused = await createBotSpace({
    supabase: custom.client,
    userId: ALICE,
    defaultCurrency: "EUR",
    args: {
      name: "Trip",
      ai_default_split_config: {
        split_type: "percentage",
        member_splits: [{ member_name: "Bob", percentage: 100 }],
      },
    },
  });
  assert("error" in refused, JSON.stringify(refused));
  assertEquals(custom.writes, []);

  const equal = fakeSupabase();
  const created = await createBotSpace({
    supabase: equal.client,
    userId: ALICE,
    defaultCurrency: "EUR",
    args: { name: "Trip", ai_default_split_config: { split_type: "equal" } },
  });
  assert(!("error" in created), JSON.stringify(created));
  assertEquals(equal.writes[0].values.ai_default_split_config, null);
});
