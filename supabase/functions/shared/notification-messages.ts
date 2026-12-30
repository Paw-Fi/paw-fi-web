import { fileImportMessage } from "./file-import-message.ts";
import { buildLogExpenseReminderMessage } from "./log-expense-reminder.ts";
import {
  cleanName,
  createNotificationCopy,
  itemLabels,
  type NotificationCopy,
} from "./notification-copy.ts";
import { buildNotificationDeepLink } from "./notification-delivery.ts";
import type {
  NotificationDetails,
  NotificationEvent,
  NotificationItem,
} from "./notification-details.ts";
import { buildSpecialNotificationMessage } from "./notification-special-messages.ts";
import {
  buildOpenRecurringNotification,
  buildRecurringReminderNotification,
} from "./recurring-reminder-notification.ts";

export interface NotificationRecipient {
  id: string;
  language?: string | null;
  timezone?: string | null;
}

type Wording = [title: string, body: string];

/** Something happened to the transactions of a shared Space. */
function describeActivity(
  { event_type: eventType, payload }: NotificationEvent,
  details: NotificationDetails,
  recipient: NotificationRecipient,
  copy: NotificationCopy,
  { who, space }: { who: string; space: string },
): Wording {
  const { t, sentences } = copy;
  const data = payload.expense_data ?? {};
  const isIncome = eventType.startsWith("income_");

  const count = Number(payload.batch_count ?? 1);
  if (count > 1) {
    const names = itemLabels(details.items.values(), copy);
    const list =
      names.length > 0 && copy.list([...new Set(names)], names.length < count);
    if (eventType === "expense_deleted") {
      return [
        t`Transactions removed from ${space}: ${count}`,
        list ? t`${who} removed: ${list}` : t`Removed by ${who}.`,
      ];
    }
    return [
      isIncome
        ? t`New income entries in ${space}: ${count}`
        : Number(payload.recurring_count) === count
          ? t`New recurring payments in ${space}: ${count}`
          : t`New expenses in ${space}: ${count}`,
      list ? t`${who} added: ${list}` : t`Added by ${who}.`,
    ];
  }

  const item = details.items.get(payload.expense_id);
  const label =
    copy.category(item?.category ?? data.category ?? data.new_category) ??
    (isIncome ? t("Income") : t("Expense"));
  const what = item?.name ?? label;
  // "Groceries" on its own could be the category or a Pocket.
  const which = (amount: string | null) =>
    item?.name ?? (amount ? `${label} (${amount})` : label);
  const amount = copy.amount(data.amount_cents, data.currency);

  switch (eventType) {
    case "expense_edited":
    case "income_edited": {
      const before = copy.amount(
        data.old_amount_cents,
        data.old_currency ?? data.currency,
      );
      const after = copy.amount(
        data.new_amount_cents,
        data.new_currency ?? data.currency,
      );
      const category = copy.category(data.new_category);
      const changes = sentences(
        before &&
          after &&
          before !== after &&
          t`It’s now ${after} instead of ${before}.`,
        category &&
          category !== copy.category(data.old_category) &&
          t`The category is now ${category}.`,
        data.new_date &&
          data.new_date !== data.old_date &&
          t`The date is now ${copy.day(data.new_date)}.`,
      );
      return [
        t`${who} updated ${which(before)} in ${space}`,
        changes ||
          ((data.new_note ?? "") !== (data.old_note ?? "")
            ? t("The note has changed.")
            : t("Some details have changed.")),
      ];
    }

    case "expense_deleted":
      return [
        t`${who} removed ${which(amount)}`,
        t`${amount ?? what} no longer counts in ${space}.`,
      ];

    case "income_acknowledged":
      return [
        t`${who} has seen your income`,
        amount
          ? t`${what}: ${amount} in ${space}.`
          : t`New activity in ${space}`,
      ];
  }

  const split = payload.recipient_split;
  const share =
    split?.recipient_user_id === recipient.id && split.share_cents > 0
      ? copy.amount(split.share_cents, split.currency)
      : null;
  const rest = sentences(
    data.is_recurring === true &&
      (isIncome ? t("It’s recurring income.") : t("It’s a recurring payment.")),
    share && t`Your share is ${share}.`,
  );
  const addedBy = sentences(
    amount ? t`${who} added ${amount}.` : t`Added by ${who}.`,
    rest,
  );
  if (!item?.name || !amount) return [t`New in ${space}: ${what}`, addedBy];
  const inSpace = sentences(t`${amount} in ${space}.`, rest);
  return isIncome
    ? copy.pick<Wording>([
        [t`${who} added income: ${what}`, inSpace],
        [t`New income in ${space}: ${what}`, addedBy],
      ])
    : copy.pick<Wording>([
        [t`${who} added ${what}`, inSpace],
        [t`New in ${space}: ${what}`, addedBy],
      ]);
}

/** Title, text and what the app needs besides the event's own ids. */
function compose(
  event: NotificationEvent,
  details: NotificationDetails,
  recipient: NotificationRecipient,
  copy: NotificationCopy,
): { title: string; body: string; data?: Record<string, string> } {
  const { t, pick } = copy;
  const { event_type: eventType, payload } = event;
  const who = details.person ?? t("Someone");
  const spaceName =
    details.space?.name ?? cleanName(payload.household_name, 40);
  const space = spaceName ?? t("your shared Space");
  const id = (value: unknown) => String(value ?? "");
  const say = ([title, body]: Wording, data?: Record<string, string>) => ({
    title,
    body,
    data,
  });
  // Without a name there is nobody to say hello to.
  const welcome = (...wordings: Wording[]) =>
    say(details.person ? pick(wordings) : wordings[0]);

  switch (eventType) {
    case "expense_added":
    case "expense_edited":
    case "expense_deleted":
    case "income_added":
    case "income_edited":
    case "income_acknowledged":
      return say(
        describeActivity(event, details, recipient, copy, { who, space }),
        payload.expense_id && { expense_id: id(payload.expense_id) },
      );

    case "split_created": {
      const item = details.items.get(payload.expense_id);
      const what = item?.name ?? copy.category(item?.category) ?? t("Expense");
      const share = copy.amount(payload.amount_cents, payload.currency);
      const total = copy.amount(payload.total_amount_cents, payload.currency);
      const splitId = id(payload.split_group_id ?? payload.split_id);
      return say(
        [
          t`You have a new split in ${space}`,
          share && total
            ? t`${what}: your share is ${share} of ${total}.`
            : what,
        ],
        {
          split_group_id: splitId,
          split_id: splitId,
          expense_id: id(payload.expense_id),
        },
      );
    }

    case "split_settled":
    case "settlement_completed": {
      const amount = copy.amount(
        payload.amount_cents ?? payload.amounts_before?.net_pay_cents,
        payload.currency,
      );
      // It may be a part of what is open, and either of the two may have paid.
      return say([
        amount
          ? t`${who} settled ${amount} with you`
          : t`A settlement with ${who}`,
        [t`Recorded in ${space}.`, details.settlementNote]
          .filter(Boolean)
          .join("\n"),
      ]);
    }

    case "member_reminded":
      return say([
        t`A little nudge from ${who}`,
        cleanName(payload.message, 240) ??
          t`A friendly reminder to keep an eye on spending in ${space}.`,
      ]);

    case "invite_accepted":
      return welcome(
        [t`${who} joined ${space} 🎉`, t("Your invitation was accepted.")],
        [
          t`Say hello to ${who} 🎉`,
          t`Your invitation to ${space} was accepted.`,
        ],
      );

    case "member_joined":
      return welcome(
        [
          t`${who} joined ${space} 🎉`,
          t("Now you can track shared expenses together."),
        ],
        [t`Say hello to ${who} 🎉`, t`There’s a new member in ${space}.`],
      );

    case "member_left":
    case "member_removed":
      return say([t`A change in ${space}`, t`${who} is no longer a member.`]);

    case "budget_warn":
    case "budget_alert": {
      const budget = cleanName(payload.budget_name, 40) ?? t("Budget");
      const amount = (cents: unknown) => copy.amount(cents, payload.currency);
      const spent = amount(payload.spent_cents);
      const total = amount(payload.budget_cents);
      const used = copy.percent(payload.percentage_used);
      const over =
        payload.spent_cents > payload.budget_cents &&
        amount(payload.spent_cents - payload.budget_cents);
      return say(
        [
          over
            ? t`${budget}: ${over} over budget`
            : used
              ? t`${budget}: ${used} used`
              : budget,
          spent && total
            ? t`${spent} of ${total} spent in ${space}.`
            : t`New activity in ${space}`,
        ],
        {
          budget_id: id(payload.budget_id),
          budget_name: id(payload.budget_name),
          spent_cents: id(payload.spent_cents),
          budget_cents: id(payload.budget_cents),
          percentage_used: Number(payload.percentage_used ?? 0).toFixed(0),
        },
      );
    }

    case "recurring_reminder": {
      const payments = payload.payments ?? [payload];
      // One that cannot be looked up goes by the category it came with.
      const items: NotificationItem[] = payments.map(
        ({ expense_id: id, category }: Record<string, string>) =>
          details.items.get(id) ?? {
            name: null,
            category,
            isShared: false,
            currency: null,
            terms: {},
          },
      );
      const sharedSpace =
        details.space?.isShared && items.every((item) => item.isShared)
          ? spaceName
          : null;
      if (payments.length > 1) {
        return buildOpenRecurringNotification(
          payments.length,
          itemLabels(items, copy),
          copy,
          sharedSpace,
          [...new Set(items.map((item) => item.currency))].filter(
            (currency) => currency !== null,
          ),
        );
      }
      const [item] = items;
      const payment = { ...payload, ...payments[0], ...item.terms };
      return buildRecurringReminderNotification(payment, copy, {
        name:
          item.name ??
          (payment.is_reminder === true
            ? cleanName(payment.reminder_label, 120)
            : null),
        category: copy.category(item.category),
        space: sharedSpace,
      });
    }

    case "pockets_month_review":
      return say(
        pick<Wording>([
          [
            t("Your new budget cycle is here ✨"),
            t(
              "See how the last one went and set up your Pockets for this one.",
            ),
          ],
          [
            t("A fresh start for your budget ✨"),
            t(
              "Keep what worked, adjust the rest. Your Pockets are ready for review.",
            ),
          ],
        ]),
        {
          type: "openPocketsPage",
          action: "openPocketsPage",
          cycle_start: id(payload.cycle_start),
        },
      );

    case "log_expense_reminder":
      return buildLogExpenseReminderMessage(payload, copy.locale);

    case "file_import_status":
      return {
        ...fileImportMessage(payload, copy.locale),
        data: { deep_link: "moneko://import" },
      };

    case "bank_sign_in_required":
    case "capture_plus_required":
    case "capture_ai_off":
    case "email_import_review_expiring":
    case "invite_reminder_inviter":
    case "invite_reminder_invitee":
      return buildSpecialNotificationMessage(eventType, payload, copy, space);

    default:
      return say([t("Moneko"), t`New activity in ${space}`]);
  }
}

/**
 * The push for an event: the same text and destination whichever of the two
 * senders delivers it, and on every retry.
 */
export function buildNotificationMessage(
  event: NotificationEvent,
  details: NotificationDetails,
  recipient: NotificationRecipient,
  now = new Date(),
): { title: string; body: string; data: Record<string, string> } {
  const copy = createNotificationCopy(recipient.language, {
    eventId: event.id,
    timezone: recipient.timezone,
    now,
  });
  const { title, body, data } = compose(event, details, recipient, copy);
  const routing: Record<string, string> = {
    event_type: event.event_type,
    household_id: event.household_id ?? "",
    notification_id: event.id,
    ...data,
  };
  return {
    title,
    body,
    data: {
      ...routing,
      deep_link:
        routing.deep_link ??
        buildNotificationDeepLink(event.event_type, routing),
    },
  };
}
