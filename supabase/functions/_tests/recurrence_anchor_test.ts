import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { resolveRecurrenceAnchorUpdate } from "../shared/recurrence-anchor.ts";

// A template whose stored anchor drifted one day from its date (a legal,
// known state from older timezone handling).
const driftedTemplate = {
  date: "2026-03-15",
  is_recurring: true,
  recurrence_rule: {
    frequency: "monthly",
    interval: 1,
    anchor_date: "2026-03-14",
    occurrence_count: 12,
  },
};

Deno.test(
  "an amount edit with the 6.0.0 payload keeps a drifted stored anchor",
  () => {
    assertEquals(
      resolveRecurrenceAnchorUpdate(driftedTemplate, {
        date: "2026-03-15",
        recurrence_rule: {
          frequency: "monthly",
          interval: 1,
          anchor_date: "2026-03-15",
          due_time: "09:00:00",
        },
      }),
      {
        frequency: "monthly",
        interval: 1,
        anchor_date: "2026-03-14",
        due_time: "09:00:00",
      },
    );
  },
);

Deno.test(
  "a rule without a date in the request keeps the stored anchor",
  () => {
    assertEquals(
      resolveRecurrenceAnchorUpdate(driftedTemplate, {
        recurrence_rule: { frequency: "monthly", anchor_date: "2026-04-01" },
      }),
      { frequency: "monthly", anchor_date: "2026-03-14" },
    );
  },
);

Deno.test(
  "a stored timestamp-shaped date still compares as its calendar date",
  () => {
    assertEquals(
      resolveRecurrenceAnchorUpdate(
        { ...driftedTemplate, date: "2026-03-15T00:00:00+00:00" },
        {
          date: "2026-03-15",
          recurrence_rule: { frequency: "monthly", anchor_date: "2026-03-15" },
        },
      ),
      { frequency: "monthly", anchor_date: "2026-03-14" },
    );
  },
);

Deno.test("a start-date change moves the anchor to the new date", () => {
  assertEquals(
    resolveRecurrenceAnchorUpdate(driftedTemplate, {
      date: "2026-03-20",
      recurrence_rule: { frequency: "monthly", anchor_date: "2026-03-14" },
    }),
    { frequency: "monthly", anchor_date: "2026-03-20" },
  );
});

Deno.test("a frequency or interval change keeps the stored anchor", () => {
  assertEquals(
    resolveRecurrenceAnchorUpdate(driftedTemplate, {
      date: "2026-03-15",
      recurrence_rule: {
        frequency: "weekly",
        interval: 2,
        anchor_date: "2026-03-15",
      },
    }),
    { frequency: "weekly", interval: 2, anchor_date: "2026-03-14" },
  );
});

Deno.test(
  "a date-only change derives the stored rule with the new anchor",
  () => {
    assertEquals(
      resolveRecurrenceAnchorUpdate(driftedTemplate, { date: "2026-03-18" }),
      { ...driftedTemplate.recurrence_rule, anchor_date: "2026-03-18" },
    );
  },
);

Deno.test(
  "an edit that changes neither date nor rule leaves the request as is",
  () => {
    assertEquals(resolveRecurrenceAnchorUpdate(driftedTemplate, {}), undefined);
    assertEquals(
      resolveRecurrenceAnchorUpdate(driftedTemplate, { date: "2026-03-15" }),
      undefined,
    );
  },
);

Deno.test("a template without a stored anchor keeps the requested rule", () => {
  assertEquals(
    resolveRecurrenceAnchorUpdate(
      {
        date: "2026-03-15",
        is_recurring: true,
        recurrence_rule: { frequency: "monthly" },
      },
      {
        date: "2026-03-15",
        recurrence_rule: { frequency: "monthly", anchor_date: "2026-03-15" },
      },
    ),
    undefined,
  );
});

Deno.test(
  "a new template or a conversion to recurring keeps the requested anchor",
  () => {
    assertEquals(
      resolveRecurrenceAnchorUpdate(
        { date: "2026-03-15", is_recurring: false, recurrence_rule: null },
        {
          is_recurring: true,
          recurrence_rule: { frequency: "monthly", anchor_date: "2026-03-15" },
        },
      ),
      undefined,
    );
  },
);

Deno.test("ending the recurrence is left as requested", () => {
  assertEquals(
    resolveRecurrenceAnchorUpdate(driftedTemplate, {
      is_recurring: false,
      recurrence_rule: null,
    }),
    undefined,
  );
  assertEquals(
    resolveRecurrenceAnchorUpdate(driftedTemplate, { recurrence_rule: null }),
    undefined,
  );
});
