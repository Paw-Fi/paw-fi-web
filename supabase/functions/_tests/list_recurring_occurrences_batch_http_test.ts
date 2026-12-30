import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

Deno.test("list-recurring-occurrences reads many series in one request and keeps the single-series contract", async () => {
  const originalServe = Deno.serve;
  const originalFetch = globalThis.fetch;
  const env = [
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "INTERNAL_SERVICE_SECRET",
  ];
  const prior = env.map((name) => Deno.env.get(name));
  let handler: (req: Request) => Response | Promise<Response> = () =>
    new Response();
  Deno.serve = ((callback: typeof handler) => {
    handler = callback;
  }) as typeof Deno.serve;
  Deno.env.set("SUPABASE_URL", "https://test.invalid");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-only-service-key");
  Deno.env.set("INTERNAL_SERVICE_SECRET", "test-only-internal-secret");

  const user = "00000000-0000-4000-8000-000000000001";
  const rent = "00000000-0000-4000-8000-000000000002";
  const gym = "00000000-0000-4000-8000-000000000003";
  const foreign = "00000000-0000-4000-8000-000000000004";
  const reads: Array<Record<string, unknown>> = [];
  let batchFails = false;
  const refusal = { code: "P0001", message: "OCCURRENCE_UNAUTHORIZED" };
  const history = (id: string) => ({
    items: [
      {
        recurring_id: id,
        status: "confirmed",
        scheduled_occurrence_date: "2026-11-01",
      },
      {
        recurring_id: id,
        status: "completed_no_transaction",
        is_reminder: true,
        scheduled_occurrence_date: "2026-10-01",
      },
    ],
    has_more: false,
  });
  const answer = (body: unknown, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  // The two reads as the database answers them.
  globalThis.fetch = (input, init) => {
    const params = JSON.parse(String(init?.body ?? "{}"));
    reads.push(params);
    if (String(input).endsWith("/rpc/list_recurring_occurrences_batch_v1")) {
      if (batchFails) {
        return answer({ code: "57014", message: "statement timeout" }, 500);
      }
      return answer(
        params.p_recurring_ids.map((id: string) =>
          id === foreign ? { error: refusal } : { data: history(id) }
        ),
      );
    }
    if (!String(input).endsWith("/rpc/list_recurring_occurrences_v2")) {
      return answer({}, 500);
    }
    return params.p_recurring_id === foreign
      ? answer(refusal, 400)
      : answer(history(params.p_recurring_id));
  };
  const request = (payload: unknown) =>
    new Request("https://test.invalid", {
      method: "POST",
      headers: { "X-Moneko-Internal-Key": "test-only-internal-secret" },
      body: JSON.stringify(payload),
    });

  try {
    await import(
      new URL("../list-recurring-occurrences/index.ts", import.meta.url).href
    );

    // One request, one read of the database, with the caller as the actor.
    const batch = await handler(
      request({
        userId: user,
        recurringIds: [rent, gym, rent, foreign],
        reminderHistoryVersion: 1,
        limit: 100,
      }),
    );
    assertEquals(batch.status, 200);
    const reply = await batch.json();
    assertEquals(reply.success, true);
    assertEquals(Object.keys(reply.data.series).sort(), [rent, gym, foreign].sort());
    assertEquals(reads, [
      {
        p_actor_user_id: user,
        p_recurring_ids: [rent, gym, foreign],
        p_limit: 100,
      },
    ]);
    assertEquals(reply.data.series[rent].success, true);
    assertEquals(reply.data.series[rent].data.items[0].recurring_id, rent);
    assertEquals(reply.data.series[gym].data.items[0].recurring_id, gym);
    // A series the caller may not read fails alone.
    assertEquals(reply.data.series[foreign], {
      success: false,
      code: "OCCURRENCE_UNAUTHORIZED",
      error: "OCCURRENCE_UNAUTHORIZED",
    });

    // A single-series request answers exactly as before.
    const single = await handler(
      request({ userId: user, recurringId: rent, reminderHistoryVersion: 1 }),
    );
    assertEquals(single.status, 200);
    assertEquals(await single.json(), reply.data.series[rent]);
    const denied = await handler(request({ userId: user, recurringId: foreign }));
    assertEquals(denied.status, 403);

    // Each series in a batch gets the same legacy reminder shape a single
    // request without the version gets.
    const legacySingle = await (await handler(
      request({ userId: user, recurringId: rent }),
    )).json();
    const legacyBatch = await (await handler(
      request({ userId: user, recurringIds: [rent] }),
    )).json();
    assertEquals(legacyBatch.data.series[rent], legacySingle);

    // When the read itself fails, every series says so, as before.
    batchFails = true;
    const failed = await handler(
      request({ userId: user, recurringIds: [rent, gym] }),
    );
    assertEquals(failed.status, 200);
    const failure = {
      success: false,
      code: "OCCURRENCE_FAILED",
      error: "statement timeout",
    };
    assertEquals((await failed.json()).data.series, {
      [rent]: failure,
      [gym]: failure,
    });
    batchFails = false;

    for (
      const invalid of [
        { userId: user, recurringIds: [] },
        { userId: user, recurringIds: [rent, "not-an-id"] },
        { userId: user, recurringIds: "nope" },
        { userId: user, recurringIds: [rent], recurringId: gym },
        { userId: user, recurringIds: [rent], beforeScheduledDate: "2026-01-01" },
        {
          userId: user,
          recurringIds: Array.from(
            { length: 51 },
            (_, n) => `00000000-0000-4000-8000-${String(n + 100).padStart(12, "0")}`,
          ),
        },
      ]
    ) {
      const response = await handler(request(invalid));
      assertEquals(response.status, 400, JSON.stringify(invalid).slice(0, 80));
      assertEquals((await response.json()).code, "VALIDATION_ERROR");
    }
  } finally {
    Deno.serve = originalServe;
    globalThis.fetch = originalFetch;
    env.forEach((name, index) => {
      const value = prior[index];
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    });
  }
});
