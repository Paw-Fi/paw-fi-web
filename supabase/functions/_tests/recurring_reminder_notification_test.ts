import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createNotificationCopy } from "../shared/notification-copy.ts";
import { buildRecurringReminderNotification } from "../shared/recurring-reminder-notification.ts";

const now = new Date("2026-10-04T09:00:00Z");

Deno.test(
  "overdue recurring notifications name the item and open its exact occurrence",
  () => {
    const message = buildRecurringReminderNotification(
      {
        expense_id: "series-1",
        occurrence_date: "2026-10-03",
        phase: "overdue",
        type: "expense",
      },
      createNotificationCopy("en", { now }),
      { name: "Netflix" },
    );

    assertStringIncludes(message.title, "Netflix");
    assertStringIncludes(message.body, "It was due yesterday.");
    assertStringIncludes(message.body, "confirm");
    assertEquals(
      message.data.deep_link,
      "moneko://recurring/series-1?occurrence_date=2026-10-03",
    );
  },
);

Deno.test(
  "upcoming recurring notifications say what is due, when and how much",
  () => {
    const message = buildRecurringReminderNotification(
      {
        expense_id: "series-1",
        occurrence_date: "2026-10-05",
        type: "expense",
        amount_cents: 1250,
        currency: "USD",
      },
      createNotificationCopy("en", { now }),
      { category: "Rent" },
    );

    assertEquals(message.title, "Due tomorrow: Rent");
    assertStringIncludes(message.body, "$12.50");
    assert(!message.body.includes("onfirm it"));
    assertEquals(message.data.occurrence_date, "2026-10-05");
  },
);
