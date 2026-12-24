/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { classifyBotToolResult } from "../shared/bot/error-reporting.ts";
import { executeManageRecurringTool } from "../shared/bot/recurring-tool.ts";
import { buildManageRecurringTool } from "../shared/bot/tool-definitions.ts";

const recurringParams = (supabase: unknown, args: Record<string, unknown>) => ({
  supabase,
  internalFunctionKey: "internal-key",
  userId: "11111111-1111-4111-8111-111111111111",
  userCurrency: "EUR",
  userTimezone: "UTC",
  userMessageContent: "manage my recurring payment",
  args,
  spaceMap: new Map(),
  lastListedTransactions: [],
  logPrefix: "test-bot",
});

Deno.test(
  "manage_recurring exposes reads and occurrence lifecycle actions",
  () => {
    const tool = buildManageRecurringTool({
      includeScheduleFields: true,
    }) as any;
    const properties = tool.parameters.properties;
    assertEquals(properties.action.enum, [
      "add",
      "update",
      "delete",
      "stop",
      "list_series",
      "list_history",
      "analyze_history",
      "confirm_occurrence",
      "update_occurrence",
      "unconfirm_occurrence",
      "skip_occurrence",
    ]);
    for (
      const field of [
        "recurring_id",
        "scheduled_occurrence_date",
        "paid_date",
        "before_scheduled_date",
        "limit",
        "update_future_amount",
        "account_id",
        "analytics_type",
        "include_chart",
      ]
    ) {
      assert(field in properties, `manage_recurring exposes ${field}`);
    }
  },
);

Deno.test("shared recurring executor lists and remembers series", async () => {
  let invoked: { name: string; options: any } | null = null;
  let remembered: any[] = [];
  const supabase = {
    functions: {
      invoke: (name: string, options: any) => {
        invoked = { name, options };
        return Promise.resolve({
          data: {
            success: true,
            data: {
              items: [
                {
                  id: "22222222-2222-4222-8222-222222222222",
                  amount_cents: 120000,
                  currency: "EUR",
                  date: "2026-08-01",
                  category: "Rent",
                  raw_text: "Apartment rent",
                  type: "expense",
                  household_id: null,
                },
              ],
            },
          },
          error: null,
        });
      },
    },
  };

  const result = await executeManageRecurringTool({
    ...recurringParams(supabase, {
      action: "list_series",
      space_scope: "personal",
      currencies: ["eur", "USD"],
      limit: 25,
    }),
    rememberListedTransactions: (items) => {
      remembered = items;
      return Promise.resolve();
    },
  });

  assertEquals(result.success, true);
  assertEquals((invoked as any).name, "recurring-read");
  assertEquals((invoked as any).options.body, {
    operation: "listSeries",
    userId: "11111111-1111-4111-8111-111111111111",
    currencies: ["EUR", "USD"],
    limit: 25,
  });
  assert((invoked as any).options.headers);
  assertEquals(
    remembered.map((item) => item.id),
    ["22222222-2222-4222-8222-222222222222"],
  );
});

Deno.test(
  "shared recurring executor invokes payment lifecycle functions",
  async () => {
    const invokes: Array<{ name: string; body: Record<string, unknown> }> = [];
    const supabase = {
      functions: {
        invoke: (name: string, options: any) => {
          invokes.push({ name, body: options.body });
          if (name === "recurring-read") {
            return Promise.resolve({
              data: {
                success: true,
                data: {
                  id: "22222222-2222-4222-8222-222222222222",
                  household_id: null,
                  account_id: "33333333-3333-4333-8333-333333333333",
                  amount_cents: 120000,
                  currency: "EUR",
                  recurrence_rule: { frequency: "monthly" },
                },
              },
              error: null,
            });
          }
          if (name === "list-recurring-occurrences") {
            // Return pending occurrences for confirm_occurrence to succeed
            return Promise.resolve({
              data: {
                success: true,
                data: {
                  items: [
                    {
                      id: "pending:22222222:2026-08-01",
                      recurring_id: "22222222-2222-4222-8222-222222222222",
                      scheduled_occurrence_date: "2026-08-01",
                      status: "pending",
                      amount_cents: 120000,
                      currency: "EUR",
                    },
                  ],
                },
              },
              error: null,
            });
          }
          return Promise.resolve({
            data: { success: true, data: {} },
            error: null,
          });
        },
      },
    };
    const recurringId = "22222222-2222-4222-8222-222222222222";
    const scheduled = "2026-08-01";
    const calls = [
      {
        action: "list_history",
        recurring_id: recurringId,
        before_scheduled_date: scheduled,
      },
      {
        action: "confirm_occurrence",
        recurring_id: recurringId,
        scheduled_occurrence_date: scheduled,
        paid_date: "2026-07-31",
        amount: 1200,
      },
      {
        action: "update_occurrence",
        recurring_id: recurringId,
        scheduled_occurrence_date: scheduled,
        description: "Corrected note",
      },
      {
        action: "unconfirm_occurrence",
        recurring_id: recurringId,
        scheduled_occurrence_date: scheduled,
      },
      {
        action: "skip_occurrence",
        recurring_id: recurringId,
        scheduled_occurrence_date: scheduled,
      },
      { action: "delete", recurring_id: recurringId },
    ];
    for (const args of calls) {
      await executeManageRecurringTool(recurringParams(supabase, args));
    }

    assertEquals(
      invokes
        .map((entry) => entry.name)
        .filter((name) => name !== "recurring-read"),
      [
        "list-recurring-occurrences",
        "list-recurring-occurrences",
        "confirm-recurring-occurrence",
        "update-recurring-occurrence",
        "unconfirm-recurring-occurrence",
        "skip-recurring-occurrence",
        "delete-recurring-template",
      ],
    );
    const confirmation = invokes.find(
      (entry) => entry.name === "confirm-recurring-occurrence",
    );
    assertEquals(confirmation?.body, {
      userId: "11111111-1111-4111-8111-111111111111",
      recurringId,
      scheduledOccurrenceDate: scheduled,
      paidDate: "2026-07-31",
      amount: 1200,
      accountId: "33333333-3333-4333-8333-333333333333",
    });
  },
);

Deno.test(
  "recurring selection failures stay internal for the model",
  async () => {
    const result = await executeManageRecurringTool({
      supabase: {},
      internalFunctionKey: "internal-key",
      userId: "user-1",
      userCurrency: "EUR",
      userTimezone: "UTC",
      userMessageContent: "update the first one",
      args: { action: "update", selection_index: 1 },
      spaceMap: new Map(),
      lastListedTransactions: [],
      logPrefix: "test-bot",
    });

    assertEquals(result, {
      status: "context_refresh_required",
      user_response_required: false,
      next_tool: "financial_insight",
      next_tool_purpose: "reload_projected_recurring_transactions",
      retry_tool: "manage_recurring",
      preserve_original_tool_args: true,
    });
    assertEquals("error" in result, false);
  },
);

Deno.test(
  "recurring backend failures are marked after detailed reporting",
  async () => {
    const failures: any[] = [];
    const result = await executeManageRecurringTool({
      ...recurringParams(
        {
          functions: {
            invoke: () =>
              Promise.resolve({
                data: null,
                error: new Error("Edge Function returned 404"),
              }),
          },
        },
        {
          action: "delete",
          recurring_id: "22222222-2222-4222-8222-222222222222",
        },
      ),
      reportFailure: (failure) => {
        failures.push(failure);
        return Promise.resolve(true);
      },
    });

    assertEquals(result._backend_failure_reported, true);
    assertEquals(result.action, "delete");
    assertEquals(failures.length, 1);
    assertEquals(failures[0].targetFunction, "delete-recurring-template");
  },
);

Deno.test(
  "deleting a series with history tells the model to stop it instead",
  async () => {
    const failures: unknown[] = [];
    const active: unknown[] = [];
    const refused = refusedInvoke(403, "RECURRING_HAS_HISTORY");
    const result = await executeManageRecurringTool({
      ...recurringParams(
        {
          functions: {
            invoke: () => Promise.resolve({ data: null, error: refused }),
          },
        },
        {
          action: "delete",
          recurring_id: "22222222-2222-4222-8222-222222222222",
        },
      ),
      reportFailure: (failure) => {
        failures.push(failure);
        return Promise.resolve(true);
      },
      setActiveRecurring: (context) => {
        active.push(context);
        return Promise.resolve();
      },
    });

    assertEquals(result.code, "RECURRING_HAS_HISTORY");
    assertEquals(result.error_kind, "refusal");
    assertEquals(result.action, "delete");
    // The model is told it can offer to stop the series instead.
    assert(String(result.error).includes("action stop"));
    assert(!String(result.error).includes("non-2xx"));
    // The user's answer resolves to the same series.
    assertEquals(active, [{
      recurring_id: "22222222-2222-4222-8222-222222222222",
    }]);
    // Reported once, from the classified tool result, as expected.
    assertEquals(failures.length, 0);
    assertEquals(result._backend_failure_reported, undefined);
    assertEquals(classifyBotToolResult(result), {
      severity: "expected",
      code: "RECURRING_HAS_HISTORY",
    });
  },
);

Deno.test("stop ends a series through the app's Stop schedule command", async () => {
  const invokes: Array<{ name: string; options: any }> = [];
  const result = await executeManageRecurringTool(recurringParams(
    {
      functions: {
        invoke: (name: string, options: any) => {
          invokes.push({ name, options });
          return Promise.resolve({
            data: { success: true, data: { stopped: true } },
            error: null,
          });
        },
      },
    },
    { action: "stop", recurring_id: "22222222-2222-4222-8222-222222222222" },
  ));

  assertEquals(result, { success: true, action: "stop" });
  assertEquals(invokes.map((entry) => entry.name), ["recurring-lifecycle"]);
  assertEquals(invokes[0].options.body, {
    userId: "11111111-1111-4111-8111-111111111111",
    operation: "stop",
    recurringId: "22222222-2222-4222-8222-222222222222",
  });
  assertEquals(
    invokes[0].options.headers["X-Moneko-Internal-Key"],
    "internal-key",
  );
});

Deno.test("a refused stop is an expected refusal the model can explain", async () => {
  const failures: unknown[] = [];
  const result = await executeManageRecurringTool({
    ...recurringParams(
      {
        functions: {
          invoke: () =>
            Promise.resolve({
              data: null,
              error: refusedInvoke(403, "OCCURRENCE_UNAUTHORIZED"),
            }),
        },
      },
      { action: "stop", recurring_id: "22222222-2222-4222-8222-222222222222" },
    ),
    reportFailure: (failure) => {
      failures.push(failure);
      return Promise.resolve(true);
    },
  });

  assertEquals(result.action, "stop");
  assertEquals(result.code, "OCCURRENCE_UNAUTHORIZED");
  assertEquals(result.error_kind, "refusal");
  assert(String(result.error).startsWith("Nothing was changed"));
  assertEquals(failures.length, 0);
  assertEquals(classifyBotToolResult(result), {
    severity: "expected",
    code: "OCCURRENCE_UNAUTHORIZED",
  });
});

Deno.test("another member's series: a refused stop or edit is an expected refusal", async () => {
  // Owner decision 2026-12-22: only its creator, the Space owner or a Space
  // admin stops, edits or deletes another member's Shared-Space series.
  const template = {
    id: "22222222-2222-4222-8222-222222222222",
    amount_cents: 50000,
    currency: "EUR",
    date: "2026-07-01",
    category: "food",
    raw_text: "Food",
    merchant: null,
    type: "expense",
    household_id: null,
    account_id: null,
    split_group_id: null,
    recurrence_rule: { frequency: "monthly", anchor_date: "2026-07-01" },
  };
  const query: Record<string, unknown> = {
    select: () => query,
    eq: () => query,
    is: () => query,
    maybeSingle: () => Promise.resolve({ data: template, error: null }),
  };
  for (
    // The occurrence and lifecycle endpoints answer under the OCCURRENCE_
    // prefix (final for installed apps); update-expense keeps the shared code.
    const [args, endpoint, code] of [
      [
        { action: "stop" },
        "recurring-lifecycle",
        "OCCURRENCE_SPACE_ROLE_REQUIRED",
      ],
      [
        { action: "update", amount: 12 },
        "update-expense",
        "SPACE_ROLE_REQUIRED",
      ],
    ] as const
  ) {
    const failures: unknown[] = [];
    const invoked: string[] = [];
    const result = await executeManageRecurringTool({
      ...recurringParams(
        {
          from: () => query,
          functions: {
            invoke: (name: string) => {
              invoked.push(name);
              return Promise.resolve(
                name === "recurring-read"
                  ? { data: { success: true, data: template }, error: null }
                  : {
                    data: null,
                    error: refusedInvoke(403, code),
                  },
              );
            },
          },
        },
        { ...args, recurring_id: template.id, expense_id: template.id },
      ),
      reportFailure: (failure) => {
        failures.push(failure);
        return Promise.resolve(true);
      },
    });

    assert(invoked.includes(endpoint), `${args.action}: ${invoked}`);
    assertEquals(result.action, args.action);
    assertEquals(result.code, code);
    assertEquals(result.error_kind, "refusal");
    assert(String(result.error).includes("Space admin"));
    assertEquals(failures.length, 0);
    assertEquals(classifyBotToolResult(result), {
      severity: "expected",
      code,
    });
  }
});

// A new future amount refused for another member's series, or because its
// shared split needs a review in the series editor first.
Deno.test("a refused new future amount is an expected refusal the model can explain", async () => {
  const recurringId = "22222222-2222-4222-8222-222222222222";
  const scheduled = "2026-08-01";
  for (
    const [status, code, explanation] of [
      [403, "OCCURRENCE_SPACE_ROLE_REQUIRED", "future amount"],
      [400, "OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED", "series editor"],
    ] as const
  ) for (
    const [args, endpoint] of [
      [
        { action: "confirm_occurrence", paid_date: scheduled, amount: 1300 },
        "confirm-recurring-occurrence",
      ],
      [
        { action: "update_occurrence", amount: 1300 },
        "update-recurring-occurrence",
      ],
    ] as const
  ) {
    const failures: unknown[] = [];
    const sent: Record<string, unknown>[] = [];
    const result = await executeManageRecurringTool({
      ...recurringParams(
        {
          functions: {
            invoke: (name: string, options: any) => {
              if (name === "recurring-read") {
                return Promise.resolve({
                  data: {
                    success: true,
                    data: {
                      id: recurringId,
                      household_id: null,
                      account_id: null,
                      amount_cents: 120000,
                      currency: "EUR",
                      recurrence_rule: { frequency: "monthly" },
                    },
                  },
                  error: null,
                });
              }
              if (name === "list-recurring-occurrences") {
                return Promise.resolve({
                  data: {
                    success: true,
                    data: {
                      items: [{
                        id: `pending:${recurringId}:${scheduled}`,
                        recurring_id: recurringId,
                        scheduled_occurrence_date: scheduled,
                        status: "pending",
                        amount_cents: 120000,
                        currency: "EUR",
                      }],
                    },
                  },
                  error: null,
                });
              }
              if (name === endpoint) sent.push(options.body);
              return Promise.resolve({
                data: null,
                error: refusedInvoke(status, code),
              });
            },
          },
        },
        {
          ...args,
          recurring_id: recurringId,
          scheduled_occurrence_date: scheduled,
          update_future_amount: true,
        },
      ),
      reportFailure: (failure) => {
        failures.push(failure);
        return Promise.resolve(true);
      },
    });

    assertEquals(sent.length, 1, args.action);
    assertEquals(sent[0].updateFutureAmount, true);
    assertEquals(result.action, args.action);
    assertEquals(result.code, code);
    assertEquals(result.error_kind, "refusal");
    assert(String(result.error).includes(explanation));
    assert(String(result.error).includes("without changing"));
    assertEquals(failures.length, 0);
    assertEquals(classifyBotToolResult(result), {
      severity: "expected",
      code,
    });
  }
});

// supabase-js answers a non-2xx response with an error holding the response.
function refusedInvoke(status: number, code: string) {
  return Object.assign(
    new Error("Edge Function returned a non-2xx status code"),
    {
      name: "FunctionsHttpError",
      context: new Response(
        JSON.stringify({ success: false, code, error: code }),
        { status, headers: { "Content-Type": "application/json" } },
      ),
    },
  );
}

Deno.test(
  "shared recurring executor keeps Telegram and WhatsApp update payloads identical",
  async () => {
    let invokedBody: Record<string, unknown> | null = null;

    class ExpenseQuery {
      private columns = "";

      select(columns: string) {
        this.columns = columns;
        return this;
      }

      eq(_column: string, _value: unknown) {
        return this;
      }

      is(_column: string, _value: unknown) {
        return this;
      }

      maybeSingle() {
        if (this.columns.includes("recurrence_rule")) {
          return Promise.resolve({
            data: {
              id: "expense-1",
              amount_cents: 50000,
              currency: "EUR",
              date: "2026-07-01",
              household_id: null,
              account_id: "wallet-1",
              split_group_id: null,
              recurrence_rule: {
                frequency: "monthly",
                anchor_date: "2026-07-01",
                projection_enabled: false,
                reminder: { enabled: true, value: 1, unit: "days" },
              },
            },
            error: null,
          });
        }
        return Promise.resolve({
          data: {
            id: "expense-1",
            amount_cents: 50000,
            currency: "EUR",
            date: "2026-07-01",
            category: "food",
            raw_text: "Food",
            merchant: null,
            type: "expense",
            household_id: null,
          },
          error: null,
        });
      }
    }

    const supabase = {
      from: (_table: string) => new ExpenseQuery(),
      functions: {
        invoke: (name: string, options: { body: Record<string, unknown> }) => {
          if (name === "recurring-read") {
            return Promise.resolve({
              data: {
                success: true,
                data: {
                  id: "expense-1",
                  amount_cents: 50000,
                  currency: "EUR",
                  date: "2026-07-01",
                  household_id: null,
                  account_id: "wallet-1",
                  split_group_id: null,
                  recurrence_rule: {
                    frequency: "monthly",
                    anchor_date: "2026-07-01",
                    projection_enabled: false,
                    reminder: { enabled: true, value: 1, unit: "days" },
                  },
                },
              },
              error: null,
            });
          }
          invokedBody = options.body;
          return Promise.resolve({
            data: { success: true, data: { id: "expense-1" } },
            error: null,
          });
        },
      },
    };

    const result = await executeManageRecurringTool({
      supabase,
      internalFunctionKey: "internal-key",
      userId: "user-1",
      userCurrency: "EUR",
      userTimezone: "Asia/Shanghai",
      userMessageContent: "update the first one",
      args: {
        action: "update",
        expense_id: "expense-1",
        amount: 1000,
        frequency: "monthly",
        anchor_date: "2026-07-07",
        space_scope: "personal",
      },
      spaceMap: new Map(),
      lastListedTransactions: [],
      logPrefix: "test-bot",
    });

    assertEquals(result.success, true);
    assertEquals(invokedBody, {
      userId: "user-1",
      expenseId: "expense-1",
      clientTimezone: "Asia/Shanghai",
      updates: {
        amount_cents: 100000,
        date: "2026-07-07",
        household_id: null,
        is_recurring: true,
        recurrence_rule: {
          frequency: "monthly",
          anchor_date: "2026-07-07",
          projection_enabled: false,
          reminder: { enabled: true, value: 1, unit: "days" },
        },
      },
    });
  },
);

Deno.test(
  "confirm_occurrence falls back to active recurring context when recurring_id missing",
  async () => {
    const invokes: Array<{ name: string; body: Record<string, unknown> }> = [];
    let savedActiveRecurring: any = null;

    const supabase = {
      functions: {
        invoke: (name: string, options: any) => {
          invokes.push({ name, body: options.body });
          if (name === "recurring-read") {
            return Promise.resolve({
              data: {
                success: true,
                data: {
                  id: "33333333-3333-4333-8333-333333333333",
                  household_id: null,
                  account_id: null,
                  amount_cents: 5000,
                  currency: "EUR",
                  category: "subscriptions",
                  raw_text: "test subscription",
                  recurrence_rule: { frequency: "monthly" },
                },
              },
              error: null,
            });
          }
          if (name === "list-recurring-occurrences") {
            return Promise.resolve({
              data: {
                success: true,
                data: {
                  items: [
                    {
                      id: "pending:33333333:2026-07-30",
                      recurring_id: "33333333-3333-4333-8333-333333333333",
                      scheduled_occurrence_date: "2026-07-30",
                      status: "pending",
                      amount_cents: 5000,
                      currency: "EUR",
                    },
                  ],
                },
              },
              error: null,
            });
          }
          return Promise.resolve({
            data: { success: true, data: {} },
            error: null,
          });
        },
      },
    };

    // Simulate having an active recurring context in session state
    const sessionState = {
      moneko_state: {
        active_recurring: {
          recurring_id: "33333333-3333-4333-8333-333333333333",
          description: "test subscription",
          category: "subscriptions",
          amount: 50,
          currency: "EUR",
          saved_at: new Date().toISOString(),
        },
      },
    };

    // Call without recurring_id - should fall back to active context
    const result = await executeManageRecurringTool({
      supabase,
      internalFunctionKey: "internal-key",
      userId: "user-1",
      userCurrency: "EUR",
      userTimezone: "UTC",
      userMessageContent: "confirm them all",
      args: {
        action: "confirm_occurrence",
        scheduled_occurrence_date: "2026-07-30",
        paid_date: "2026-07-30",
        amount: 50,
      },
      spaceMap: new Map(),
      lastListedTransactions: [],
      sessionState,
      logPrefix: "test-bot",
      setActiveRecurring: async (context) => {
        savedActiveRecurring = context;
      },
    });

    assertEquals(result.success, true);
    // Verify it used the recurring_id from the active context
    const confirmInvoke = invokes.find(
      (i) => i.name === "confirm-recurring-occurrence",
    );
    assertEquals(
      confirmInvoke?.body?.recurringId,
      "33333333-3333-4333-8333-333333333333",
    );
  },
);


Deno.test(
  "list_series auto-sets active recurring context when single recurring has pending occurrences",
  async () => {
    let savedActiveRecurring: any = null;
    let remembered: any[] = [];

    const supabase = {
      functions: {
        invoke: (name: string, options: any) => {
          if (name === "recurring-read") {
            return Promise.resolve({
              data: {
                success: true,
                data: {
                  items: [
                    {
                      id: "11111111-1111-4111-8111-111111111111",
                      amount_cents: 10000,
                      currency: "EUR",
                      date: "2026-07-01",
                      category: "subscriptions",
                      raw_text: "Netflix",
                      type: "expense",
                      household_id: null,
                      actionable_count: 0, // No pending
                      next_occurrence_date: "2026-08-01",
                    },
                    {
                      id: "22222222-2222-4222-8222-222222222222",
                      amount_cents: 50000,
                      currency: "EUR",
                      date: "2026-06-15",
                      category: "utilities",
                      raw_text: "Test subscription with pending",
                      merchant: "Test Co",
                      type: "expense",
                      household_id: null,
                      actionable_count: 3, // Has 3 pending occurrences
                      next_occurrence_date: "2026-07-15",
                    },
                    {
                      id: "33333333-3333-4333-8333-333333333333",
                      amount_cents: 80000,
                      currency: "EUR",
                      date: "2026-07-05",
                      category: "rent",
                      raw_text: "Apartment rent",
                      type: "expense",
                      household_id: null,
                      actionable_count: 0, // No pending
                      next_occurrence_date: "2026-08-05",
                    },
                  ],
                },
              },
              error: null,
            });
          }
          return Promise.resolve({
            data: { success: true, data: {} },
            error: null,
          });
        },
      },
    };

    const result = await executeManageRecurringTool({
      supabase,
      internalFunctionKey: "internal-key",
      userId: "user-1",
      userCurrency: "EUR",
      userTimezone: "UTC",
      userMessageContent: "show my recurring",
      args: {
        action: "list_series",
        space_scope: "personal",
      },
      spaceMap: new Map(),
      lastListedTransactions: [],
      logPrefix: "test-bot",
      rememberListedTransactions: async (items) => {
        remembered = items;
      },
      setActiveRecurring: async (context) => {
        savedActiveRecurring = context;
      },
    });

    assertEquals(result.success, true);
    // Should remember all 3 items
    assertEquals(remembered.length, 3);

    // Should auto-set active context to the one with pending occurrences
    assertEquals(savedActiveRecurring !== null, true);
    assertEquals(
      savedActiveRecurring?.recurring_id,
      "22222222-2222-4222-8222-222222222222",
    );
    assertEquals(
      savedActiveRecurring?.description,
      "Test subscription with pending",
    );
    assertEquals(savedActiveRecurring?.amount, 500);
    assertEquals(savedActiveRecurring?.currency, "EUR");
  },
);

Deno.test(
  "list_series does NOT auto-set active context when multiple recurring have pending",
  async () => {
    let savedActiveRecurring: any = null;

    const supabase = {
      functions: {
        invoke: (name: string, options: any) => {
          if (name === "recurring-read") {
            return Promise.resolve({
              data: {
                success: true,
                data: {
                  items: [
                    {
                      id: "11111111-1111-4111-8111-111111111111",
                      amount_cents: 10000,
                      currency: "EUR",
                      date: "2026-07-01",
                      category: "subscriptions",
                      raw_text: "Netflix",
                      type: "expense",
                      household_id: null,
                      actionable_count: 2, // Has pending
                      next_occurrence_date: "2026-08-01",
                    },
                    {
                      id: "22222222-2222-4222-8222-222222222222",
                      amount_cents: 50000,
                      currency: "EUR",
                      date: "2026-06-15",
                      category: "utilities",
                      raw_text: "Electricity",
                      type: "expense",
                      household_id: null,
                      actionable_count: 3, // Also has pending
                      next_occurrence_date: "2026-07-15",
                    },
                  ],
                },
              },
              error: null,
            });
          }
          return Promise.resolve({
            data: { success: true, data: {} },
            error: null,
          });
        },
      },
    };

    const result = await executeManageRecurringTool({
      supabase,
      internalFunctionKey: "internal-key",
      userId: "user-1",
      userCurrency: "EUR",
      userTimezone: "UTC",
      userMessageContent: "show my recurring",
      args: {
        action: "list_series",
        space_scope: "personal",
      },
      spaceMap: new Map(),
      lastListedTransactions: [],
      logPrefix: "test-bot",
      rememberListedTransactions: async () => {},
      setActiveRecurring: async (context) => {
        savedActiveRecurring = context;
      },
    });

    assertEquals(result.success, true);
    // Should NOT auto-set because multiple have pending
    assertEquals(savedActiveRecurring, null);
  },
);
Deno.test("adding a recurring transaction already stored in a Space the user has left is not a failed save", async () => {
  const failures: unknown[] = [];
  const sent: string[] = [];
  const result = await executeManageRecurringTool({
    ...recurringParams(
      {
        functions: {
          invoke: (name: string) => {
            sent.push(name);
            return Promise.resolve({
              data: null,
              error: refusedInvoke(403, "SAVED_NOT_ACCESSIBLE"),
            });
          },
        },
      },
      {
        action: "add",
        type: "expense",
        amount: 9,
        category: "utilities",
        currency: "EUR",
        date: "2026-12-10",
        frequency: "monthly",
        description: "Internet",
      },
    ),
    reportFailure: (failure) => {
      failures.push(failure);
      return Promise.resolve(true);
    },
  });
  assertEquals(sent, ["save-expense"], JSON.stringify(result));
  assertEquals(result.code, "SAVED_NOT_ACCESSIBLE");
  assertEquals(result.outcome_unknown, true);
  assertEquals(failures, []);
});

// The member who pays a shared series is not the one who changes or confirms
// it through the bot.
Deno.test("a split given for a shared series keeps the series' own payer", async () => {
  const me = "11111111-1111-4111-8111-111111111111";
  const bob = "bbbbbbbb-1111-4111-8111-111111111111";
  const space = "44444444-4444-4444-8444-444444444444";
  const series = {
    id: "22222222-2222-4222-8222-222222222222",
    user_id: bob,
    household_id: space,
    split_group_id: "55555555-5555-4555-8555-555555555555",
    account_id: null,
    amount_cents: 90000,
    currency: "EUR",
    date: "2026-12-01",
    category: "rent",
    raw_text: "Rent",
    type: "expense",
    recurrence_rule: { frequency: "monthly", anchor_date: "2026-12-01" },
  };
  const members = [{ user_id: me, role: "member" }, {
    user_id: bob,
    role: "owner",
  }];
  const rows: Record<string, unknown[]> = {
    expenses: [series],
    expense_split_groups: [{ payer_user_id: bob }],
    household_members: members,
    users: [{ id: me, full_name: "Ana" }, { id: bob, full_name: "Bob" }],
  };
  const from = (table: string) => {
    let found = rows[table] ?? [];
    const query: any = {
      select: () => query,
      is: () => query,
      in: () => query,
      eq: (column: string, value: unknown) => {
        if (column === "user_id") {
          found = found.filter((row: any) => row.user_id === value);
        }
        return query;
      },
      maybeSingle: () =>
        Promise.resolve({ data: found[0] ?? null, error: null }),
      then: (done: any, failed: any) =>
        Promise.resolve({ data: found, error: null }).then(done, failed),
    };
    return query;
  };
  const run = async (args: Record<string, unknown>) => {
    const sent: Array<Record<string, any>> = [];
    const result = await executeManageRecurringTool({
      ...recurringParams({
        from,
        functions: {
          invoke: (name: string, options: any) => {
            if (name === "recurring-read") {
              return Promise.resolve({
                data: { success: true, data: series },
                error: null,
              });
            }
            if (name === "list-recurring-occurrences") {
              return Promise.resolve({
                data: {
                  success: true,
                  data: {
                    items: [{
                      id: "pending",
                      recurring_id: series.id,
                      scheduled_occurrence_date: "2026-12-01",
                      status: "pending",
                      amount_cents: 90000,
                      currency: "EUR",
                    }],
                  },
                },
                error: null,
              });
            }
            sent.push(options.body);
            return Promise.resolve({
              data: { success: true, data: {} },
              error: null,
            });
          },
        },
      }, { recurring_id: series.id, expense_id: series.id, ...args }),
      spaceMap: new Map([[space, { name: "Home", isPortfolio: false }]]) as any,
    });
    return { result, sent };
  };
  const split = {
    member_splits: [
      { member_name: "Ana", percentage: 60 },
      { member_name: "Bob", percentage: 40 },
    ],
  };
  const confirm = {
    action: "confirm_occurrence",
    scheduled_occurrence_date: "2026-12-01",
    paid_date: "2026-12-02",
    amount: 900,
  };

  // A confirmation creates the payment's split, so it names the payer.
  const confirmed = await run({ ...confirm, ...split });
  assertEquals(confirmed.sent.length, 1, JSON.stringify(confirmed.result));
  assertEquals(confirmed.sent[0].payerUserId, bob);

  // An edit of the series leaves the payer out: the stored one stays.
  const edited = await run({ action: "update", ...split });
  assertEquals(edited.sent.length, 1, JSON.stringify(edited.result));
  assertEquals(edited.sent[0].payerUserId, undefined);
  assertEquals(edited.sent[0].updates.payer_user_id, undefined);

  // Said together, the new split and the new amount both apply (B-41).
  assertEquals(edited.sent[0].splitUpdate.splitType, "percentage");
  assertEquals(edited.sent[0].reSplitRequested, true);

  // A payer the user names is still sent; an unknown name changes nothing.
  const named = await run({ ...confirm, ...split, payer_name: "Ana" });
  assertEquals(named.sent[0].payerUserId, me);
  for (const args of [confirm, { action: "update" }]) {
    const unknown = await run({ ...args, ...split, payer_name: "Carla" });
    assertEquals(unknown.sent, []);
    assertEquals(unknown.result.code, "MEMBER_NOT_FOUND");
  }
});

// B-13: a series the user names is never replaced by the only listed one or by
// the one discussed before.
Deno.test("a described series is searched for, asked about or not found, never replaced", async () => {
  const series = (id: string, raw_text: string, merchant: string | null = null) => ({
    id,
    amount_cents: 1299,
    currency: "EUR",
    date: "2026-01-05",
    category: "subscriptions",
    raw_text,
    merchant,
    type: "expense",
    household_id: null,
  });
  const gym = "11111111-aaaa-4111-8111-111111111111";
  const netflix = "22222222-aaaa-4222-8222-222222222222";
  const netflixKids = "33333333-aaaa-4333-8333-333333333333";
  const run = async (
    args: Record<string, unknown>,
    stored: Array<Record<string, unknown>>,
    discussed: string | null = gym,
  ) => {
    const stopped: unknown[] = [];
    const result = await executeManageRecurringTool({
      ...recurringParams({
        functions: {
          invoke: (name: string, options: any) => {
            if (name === "recurring-read") {
              return Promise.resolve({
                data: { success: true, data: { items: stored } },
                error: null,
              });
            }
            stopped.push(options.body.recurringId);
            return Promise.resolve({
              data: { success: true, data: {} },
              error: null,
            });
          },
        },
      }, { action: "stop", ...args }),
      lastListedTransactions: [{
        id: gym,
        amountMajor: 30,
        currency: "EUR",
        date: "2026-01-01",
        category: "gym",
        description: "Gym",
        type: "expense" as const,
        household_id: null,
      }],
      sessionState: discussed
        ? {
          moneko_state: {
            active_recurring: {
              recurring_id: discussed,
              saved_at: new Date().toISOString(),
            },
          },
        }
        : null,
    });
    return { result, stopped };
  };
  const named = { match: { description_contains: "netflix" } };

  const missing = await run(named, [series(gym, "Gym")]);
  assertEquals(missing.stopped, []);
  assertEquals(missing.result.code, "NOT_FOUND");

  const found = await run(named, [
    series(gym, "Gym"),
    series(netflix, "Subscription", "Netflix"),
  ]);
  assertEquals(found.stopped, [netflix]);

  const two = [series(netflix, "Netflix"), series(netflixKids, "Netflix Kids")];
  const several = await run(named, two);
  assertEquals(several.stopped, []);
  assertEquals(several.result.needs_disambiguation, true);
  // Of several, the one the conversation is about is meant.
  assertEquals((await run(named, two, netflixKids)).stopped, [netflixKids]);

  // A number outside the list is not the series discussed before either.
  const outside = await run({ selection_index: 4 }, [series(gym, "Gym")]);
  assertEquals(outside.stopped, []);
  assertEquals(outside.result.code, "INVALID_ARGUMENT");

  // "Stop the first one" and "stop it" still work.
  assertEquals((await run({ selection_index: 1 }, [])).stopped, [gym]);
  assertEquals((await run({}, [])).stopped, [gym]);
});
