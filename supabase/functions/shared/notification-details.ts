import { parseSupportedCurrency } from "./currency-validator.ts";
import { reportEdgeFunctionError } from "./edge-error-alert.ts";
import { cleanName, cleanPersonName } from "./notification-copy.ts";
import { withAsciiDigits } from "./source-number-provenance.ts";
import {
  isPrivateToAnotherMember,
  isRestrictedTransaction,
} from "./transaction-privacy.ts";

interface Client {
  // deno-lint-ignore no-explicit-any
  from: (table: string) => any;
}

interface Row {
  // deno-lint-ignore no-explicit-any
  [column: string]: any;
}

export interface NotificationEvent {
  id: string;
  household_id: string | null;
  event_type: string;
  payload: Row;
}

export interface NotificationItem {
  /** What the apps call it; null when nothing about it suits a push. */
  name: string | null;
  category: string | null;
  /** The other members of its Space see it too. */
  isShared: boolean;
  /** Its own, by which the lists show it: a late slot can ask for another. */
  currency: string | null;
  /** What a recurring one asks for, in the words of its events. */
  terms: Row;
}

/** What a push says beyond its payload. Everything may be missing. */
export interface NotificationDetails {
  /** The transactions of the event that the recipient may see, in order. */
  items: Map<string, NotificationItem>;
  space: {
    name: string | null;
    isShared: boolean;
    coverImageUrl?: string;
  } | null;
  /** Who did what the event is about. */
  person: string | null;
  settlementNote: string | null;
}

async function read(query: PromiseLike<{ data: unknown; error: unknown }>) {
  const { data, error } = await query;
  if (error) throw error;
  // deno-lint-ignore no-explicit-any
  return data as any;
}

const itemColumns =
  "id, user_id, household_id, privacy_scope, type, amount_cents, currency, category, merchant, merchant_structured_name, raw_text, is_recurring, recurrence_rule, provider, bank_account_id, provider_fields, idempotency_key";

/**
 * Files and card terminals write account, card and reference numbers next to
 * the merchant. A name has no more digits than a year.
 */
function carriesNumber(text: unknown): boolean {
  const digits = [...withAsciiDigits(String(text ?? ""))].filter(
    (letter) => letter >= "0" && letter <= "9",
  );
  return digits.length > 4;
}

const shortName = (text: unknown) =>
  carriesNumber(text) ? null : cleanName(text, 40);

/** The merchant, else what somebody called the item. */
function itemName(row: Row): string | null {
  // A reminder is its text: it was written to be read here.
  if (row.recurrence_rule?.is_reminder === true) {
    return cleanName(row.raw_text, 120) ?? cleanName(row.merchant);
  }
  const isFromBank =
    row.provider ||
    row.bank_account_id ||
    ["plaid_recurring_template", "bank_recurring_template"].includes(
      row.provider_fields?.source,
    ) ||
    row.idempotency_key?.startsWith("bank-recurring:");
  const merchant = isFromBank
    ? (shortName(row.merchant_structured_name) ??
      shortName(row.is_recurring && row.merchant))
    : (shortName(row.merchant) ?? shortName(row.merchant_structured_name));

  // Not for a locked phone: a bank's own text, and what is long enough to be a
  // note. A series the bank sync made keeps the text it was made with.
  const generated = row.provider_fields?.template_fields;
  const isBankText =
    isFromBank && (!generated || generated.raw_text === row.raw_text);
  const description = String(row.raw_text ?? "").trim();
  const isNote = description.length > 40 || description.includes("\n");
  const title = isBankText ? null : shortName(description);
  if (!row.is_recurring) return merchant ?? (isNote ? null : title);

  // The apps list a recurring payment by its description, and one company can
  // have several of them: "Vodafone (Mum's phone)".
  if (!merchant || !title || isNote) return merchant ?? title;
  const [who, what] = [merchant, title].map((name) => name.toLocaleLowerCase());
  if (who.includes(what)) return merchant;
  return what.includes(who) ? title : `${merchant} (${title})`;
}

async function loadItems(
  client: Client,
  { household_id: spaceId, payload }: NotificationEvent,
  recipientId: string,
) {
  const items: NotificationDetails["items"] = new Map();
  const wanted: Row[] =
    payload.payments ??
    (payload.expense_ids ?? [payload.expense_id]).map((id: string) => ({
      expense_id: id,
      occurrence_date: payload.occurrence_date,
    }));
  const ids = wanted.map((item) => item.expense_id);
  if (!ids[0]) return items;

  // The rule of notification_payload_visible_v1.
  const [rows, membership] = await Promise.all([
    read(client.from("expenses").select(itemColumns).in("id", ids)),
    spaceId
      ? read(
          client
            .from("household_members")
            .select("user_id")
            .eq("household_id", spaceId)
            .eq("user_id", recipientId)
            .limit(1),
        )
      : [],
  ]);
  // A slot that was due before its series changed keeps its former terms.
  const formerTerms = rows.some(
    (row: Row) => row.recurrence_rule?.has_dated_terms,
  )
    ? await read(
        client
          .from("recurring_series_terms")
          .select("series_id, through_date, terms")
          .in("series_id", ids)
          .order("through_date"),
      )
    : [];
  for (const { expense_id: id, occurrence_date: day } of wanted) {
    const row = rows.find((row: Row) => row.id === id);
    const isVisible =
      row?.user_id === recipientId ||
      (membership.length > 0 &&
        row?.household_id === spaceId &&
        !isPrivateToAnotherMember(row, recipientId));
    if (!isVisible) continue;

    const former = formerTerms.find(
      (former: Row) => former.series_id === id && former.through_date >= day,
    );
    const item = { ...row, ...former?.terms };
    items.set(id, {
      // The rows of an imported file hold the text of a statement.
      name: payload.expense_data?.is_import ? null : itemName(item),
      category: item.category,
      isShared: !isRestrictedTransaction(row.privacy_scope),
      currency: parseSupportedCurrency(row.currency),
      terms: {
        type: item.type,
        amount_cents: item.amount_cents,
        currency: item.currency,
        is_reminder: item.recurrence_rule?.is_reminder === true,
      },
    });
  }
  return items;
}

async function loadSpace(client: Client, spaceId: string | null) {
  if (!spaceId) return null;
  const space = await read(
    client
      .from("households")
      .select("name, is_portfolio, cover_image_url")
      .eq("id", spaceId)
      .maybeSingle(),
  );
  const cover = String(space?.cover_image_url ?? "");
  return (
    space && {
      name: cleanName(space.name, 40),
      isShared: space.is_portfolio !== true,
      ...(cover.startsWith("https://") || cover.startsWith("http://")
        ? { coverImageUrl: cover }
        : {}),
    }
  );
}

async function loadPerson(client: Client, { payload }: NotificationEvent) {
  const stored = [
    payload.expense_data?.actor_name,
    payload.expense_data?.acknowledger_name,
    payload.actor_name,
    payload.sender_name,
    payload.member_name,
  ];
  const name = stored.map(cleanPersonName).find(Boolean);
  const id = payload.actor_user_id ?? payload.from_user_id;
  if (name || !id) return name ?? null;
  const person = await read(
    client.from("users").select("full_name, email").eq("id", id).maybeSingle(),
  );
  return cleanPersonName(person?.full_name) ?? cleanPersonName(person?.email);
}

/** What the person who paid wrote to the recipient. */
async function loadSettlementNote(
  client: Client,
  { household_id: spaceId, event_type, payload }: NotificationEvent,
  recipientId: string,
) {
  if (event_type !== "split_settled" && event_type !== "settlement_completed")
    return null;
  const [settlement] = await read(
    client
      .from("household_settlement_events")
      .select("settlement_note")
      .eq("household_id", spaceId)
      .eq("actor_user_id", payload.from_user_id)
      .or(
        `payer_user_id.eq.${recipientId},participant_user_id.eq.${recipientId}`,
      )
      .eq(
        "amount_cents",
        payload.amount_cents ?? payload.amounts_before?.net_pay_cents,
      )
      .eq("currency", payload.currency)
      .order("created_at", { ascending: false })
      .limit(1),
  );
  return cleanName(settlement?.settlement_note, 100);
}

/**
 * Names for a push, read when it leaves: an event only stores ids and amounts,
 * and a renamed item is called what it is called now. A part that cannot be
 * read is missing in the push; the push itself still goes out.
 */
export async function loadNotificationDetails(
  client: Client,
  event: NotificationEvent,
  recipientId: string,
): Promise<NotificationDetails> {
  const optional = async <T>(part: Promise<T>): Promise<T | null> => {
    try {
      return await part;
    } catch (error) {
      await reportEdgeFunctionError({
        functionName: "shared/notification-details",
        error,
        severity: "warning",
        code: "NOTIFICATION_DETAILS_UNAVAILABLE",
        phase: "load_notification_details",
        recovery: "degraded",
        userId: recipientId,
        context: { eventId: event.id, eventType: event.event_type },
      });
      return null;
    }
  };
  const [items, space, person, settlementNote] = await Promise.all([
    optional(loadItems(client, event, recipientId)),
    optional(loadSpace(client, event.household_id)),
    optional(loadPerson(client, event)),
    optional(loadSettlementNote(client, event, recipientId)),
  ]);
  return { items: items ?? new Map(), space, person, settlementNote };
}
