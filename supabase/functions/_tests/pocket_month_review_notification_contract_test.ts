/// <reference lib="deno.ns" />

import { buildNotificationMessage } from "../shared/notification-messages.ts";

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

const producerMigration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260910120000_harden_pockets_month_review_notification_delivery.sql",
    import.meta.url,
  ),
);
const fallbackWorker = await Deno.readTextFile(
  new URL("../households-process-notifications/index.ts", import.meta.url),
);
const pushDelivery = await Deno.readTextFile(
  new URL("../households-send-push-notification/index.ts", import.meta.url),
);

Deno.test(
  "pocket review reminders are created once on each local financial-cycle start",
  () => {
    assert(
      producerMigration.includes("financial_cycle_start_for_month") &&
        producerMigration.includes(
          "= (timezone(contact.timezone_name, now()))::date",
        ),
      "The producer must use each user's local financial-cycle start date",
    );
    assert(
      producerMigration.includes("'*/15 * * * *'") &&
        producerMigration.includes("ON CONFLICT DO NOTHING"),
      "The producer must retry throughout the morning without duplicate cycle events",
    );
    assert(
      producerMigration.includes("'expires_at'") &&
        producerMigration.includes("AT TIME ZONE candidate.timezone_name"),
      "The notification must expire at the next local day boundary",
    );
  },
);

Deno.test(
  "the fallback notification worker can deliver or expire a pocket review event",
  () => {
    assert(
      fallbackWorker.includes('case "pockets_month_review"') &&
        fallbackWorker.includes("buildNotificationMessage("),
      "The fallback worker must recognize pocket review events and retain the Pockets deep link",
    );
    const { data } = buildNotificationMessage(
      {
        id: "event-1",
        household_id: null,
        event_type: "pockets_month_review",
        payload: { cycle_start: "2026-10-01" },
      },
      { items: new Map(), space: null, person: null, settlementNote: null },
      { id: "user-1" },
    );
    assert(
      data.action === "openPocketsPage" &&
        data.type === "openPocketsPage" &&
        data.cycle_start === "2026-10-01" &&
        data.deep_link === "moneko://pockets",
      "A pocket review event must open Pockets",
    );
    assert(
      fallbackWorker.includes("Pocket month review expired before delivery"),
      "The fallback worker must not send a stale financial-cycle reminder",
    );
  },
);

Deno.test(
  "pocket review delivery sends one idempotent email with the Pockets CTA",
  () => {
    assert(
      pushDelivery.includes("sendPocketsMonthReviewEmail") &&
        pushDelivery.includes("notificationTemplate") &&
        pushDelivery.includes('const pocketsLink = "moneko://pockets"') &&
        pushDelivery.includes('actionText: t("Build My New Plan")') &&
        pushDelivery.includes(
          'subject: t("Your new budget cycle starts today ✨")',
        ) &&
        pushDelivery.includes("pockets-month-review:${notificationEventId}"),
      "The primary delivery path must use the shared notification template, compelling Pocket-plan CTA copy, the Pockets deep link, and an event-scoped idempotency key",
    );
  },
);
