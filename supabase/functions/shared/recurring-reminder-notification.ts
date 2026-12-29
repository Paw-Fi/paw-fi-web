import { cleanName, type NotificationCopy } from "./notification-copy.ts";

type Wording = [title: string, body: string];

/**
 * The push about one occurrence of a recurring payment, income or reminder.
 *
 * Everybody in a shared Space gets it, so no text says whose payment it is.
 * Before the day there is nothing to confirm; from the day on the texts ask,
 * and never claim that money moved.
 */
export function buildRecurringReminderNotification(
  // deno-lint-ignore no-explicit-any
  payload: Record<string, any>,
  copy: NotificationCopy,
  item: {
    /** What the item is called: "Netflix". */
    name?: string | null;
    /** In the recipient's language, for an item without a name. */
    category?: string | null;
    /** The shared Space it belongs to. */
    space?: string | null;
  } = {},
) {
  const { t, sentences } = copy;
  const occurrenceDate = String(payload.occurrence_date);
  const days = copy.daysUntil(occurrenceDate) ?? 0;
  const when = copy.relativeDay(days);
  const isOverdue = payload.phase === "overdue" || days < 0;
  // A reminder some hours before leaves on the day itself.
  const isUpcoming =
    days > 0 || (!isOverdue && payload.reminder_unit === "hours");
  const isFollowUp = days < -1;

  const { name } = item;
  const isIncome = payload.type === "income";
  const label =
    item.category ??
    (isIncome ? t("Recurring income") : t("Recurring payment"));
  const amount =
    Number(payload.amount_cents) > 0
      ? copy.amount(payload.amount_cents, payload.currency)
      : null;
  // A sentence about a named item reads wrong with a category in its place.
  const say = (unnamed: Wording, ...named: Wording[]) =>
    name ? copy.pick(named) : unnamed;

  const reminder = (): Wording => {
    // Of a late payment whose details cannot be read only the category is known.
    const title =
      name ??
      (item.category && !isUpcoming && payload.is_reminder !== true
        ? t`Still to confirm: ${item.category}`
        : t("A reminder for you"));
    if (isUpcoming) return [title, t`Coming up ${when}.`];
    if (isFollowUp) {
      return [
        title,
        sentences(
          t`Still on your list. It was due ${when}.`,
          t("Tap to check it off when it’s done."),
        ),
      ];
    }
    if (isOverdue) {
      return [
        title,
        sentences(
          t`This was due ${when}.`,
          t("All done? Tap to check it off."),
        ),
      ];
    }
    return copy.pick<Wording>([
      [
        title,
        sentences(
          t("On your list for today."),
          t("All done? Tap to check it off."),
        ),
      ],
      [
        title,
        sentences(
          t("A little reminder for today."),
          t("Tap to check it off when it’s done."),
        ),
      ],
    ]);
  };

  const income = (): Wording => {
    if (isUpcoming) {
      const lookForward = amount
        ? t`That’s ${amount} to look forward to.`
        : t("Nothing to confirm yet.");
      return say(
        [t`Expected ${when}: ${label}`, lookForward],
        [t`Expected ${when}: ${name}`, lookForward],
        [
          t`Something to look forward to: ${name}`,
          amount
            ? t`${amount} is expected ${when}.`
            : t`It’s expected ${when}.`,
        ],
      );
    }
    if (isOverdue) {
      const fact = amount
        ? t`${amount} was expected ${when}.`
        : t`It was expected ${when}.`;
      if (isFollowUp) {
        return [
          t`Still to confirm: ${name ?? label}`,
          sentences(fact, t("Once it’s there, confirm it whenever suits you.")),
        ];
      }
      const ask = t("If it’s there, tap to confirm.");
      return say(
        [t`Still to confirm: ${label}`, sentences(fact, ask)],
        [t`Checking in on ${name}`, sentences(fact, ask)],
        [
          t`${name} needs a quick check`,
          sentences(fact, t("Has it arrived? Tap to confirm.")),
        ],
      );
    }
    const itsAmount = amount && t`It’s ${amount}.`;
    const ask = t("Tap to confirm once it’s there.");
    return say(
      [t`Expected today: ${label}`, sentences(itsAmount, ask)],
      [
        t`Expected today: ${name}`,
        sentences(itsAmount, t("Already there? Let’s confirm it.")),
      ],
      [
        t`${name} is ready to confirm`,
        sentences(amount && t`${amount} should arrive today.`, ask),
      ],
    );
  };

  const payment = (): Wording => {
    if (isUpcoming) {
      const keepInMind = amount
        ? t`That’s ${amount} to keep in mind.`
        : t("Nothing to confirm yet.");
      return say(
        [t`Due ${when}: ${label}`, keepInMind],
        [t`Heads-up: ${name} is due ${when}`, keepInMind],
        [
          t`${name} is coming up ${when}`,
          amount
            ? t`Just a heads-up so ${amount} doesn’t catch you off guard.`
            : keepInMind,
        ],
      );
    }
    if (isOverdue) {
      const fact = amount
        ? t`${amount} was due ${when}.`
        : t`It was due ${when}.`;
      const ask = t("If it’s paid, tap to confirm.");
      const plain: Wording = [
        t`Still to confirm: ${label}`,
        sentences(fact, ask),
      ];
      return isFollowUp
        ? say(
            plain,
            [
              t`Still to confirm: ${name}`,
              sentences(
                fact,
                t("Once it’s paid, confirm it whenever suits you."),
              ),
            ],
            [t`${name} is still unconfirmed`, sentences(fact, ask)],
          )
        : say(
            plain,
            [t`Did ${name} go through?`, sentences(fact, ask)],
            [
              t`${name} needs a quick check`,
              sentences(fact, t("Already paid? Let’s confirm it.")),
            ],
          );
    }
    const itsAmount = amount && t`It’s ${amount}.`;
    const ask = t("Tap to confirm once it’s paid.");
    return say(
      [t`Due today: ${label}`, sentences(itsAmount, ask)],
      [
        t`${name} is due today`,
        sentences(
          amount && t`A little heads-up: it’s ${amount}.`,
          t("Already paid? Let’s confirm it."),
        ),
      ],
      [t`To tick off today: ${name}`, sentences(itsAmount, ask)],
      [
        t`${name} is ready to confirm`,
        sentences(amount && t`${amount} is due today.`, ask),
      ],
    );
  };

  // Without a type it is not known to be about money at all.
  const isMoney = payload.is_reminder !== true && Boolean(payload.type);
  const [title, body] = !isMoney ? reminder() : isIncome ? income() : payment();
  return {
    title,
    body: sentences(body, item.space && t`Shared in ${item.space}.`),
    data: {
      expense_id: String(payload.expense_id),
      occurrence_date: occurrenceDate,
      ...(isMoney ? { type: isIncome ? "income" : "expense" } : {}),
      deep_link: `moneko://recurring/${payload.expense_id}?occurrence_date=${encodeURIComponent(occurrenceDate)}`,
    },
  };
}

/**
 * The one push of a day about several late payments: how many there are and
 * what the first ones are called. Payments, income and reminders can be mixed.
 */
export function buildOpenRecurringNotification(
  count: number,
  labels: string[],
  copy: NotificationCopy,
  space?: string | null,
  /** The page lists them by currency, and other ones can be selected there. */
  currencies: string[] = [],
) {
  const { t, sentences } = copy;
  const times = new Map<string, number>();
  for (const label of labels) {
    const name = cleanName(label, 60);
    if (name) times.set(name, (times.get(name) ?? 0) + 1);
  }
  const names = [...times].map(([name, count]) =>
    count > 1 ? `${name} ×${count}` : name,
  );
  // One more name takes as little room as saying that there is one more.
  const shown = names.slice(0, names.length > 4 ? 3 : 4);
  const hasMore = shown.length < names.length || labels.length < count;
  const [title, ask] = copy.pick<Wording>([
    [
      t`${count} recurring items still to confirm`,
      t("Tap to go through them."),
    ],
    [
      t`Let’s catch up on ${count} recurring items`,
      t("Confirm what’s done whenever it suits you."),
    ],
  ]);
  return {
    title,
    body: [
      names.length > 0 && copy.list(shown, hasMore),
      sentences(
        t("All from the last few days."),
        ask,
        space && t`Shared in ${space}.`,
      ),
    ]
      .filter(Boolean)
      .join("\n"),
    // With the id of one of them, only that one would open.
    data: {
      deep_link: "moneko://recurring",
      ...(currencies.length > 0 ? { currencies: currencies.join(",") } : {}),
    },
  };
}
