import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import type {
  SplitGroupRecord,
  SplitLineRecord,
} from "./household-auto-split.ts";

export interface ExpenseNotificationAudience {
  hasSplit: boolean;
  involvedUserIds: string[];
  shareCentsByUser?: Record<string, number>;
  totalCents?: number;
  currency?: string;
}

export interface StoredSplit {
  group: SplitGroupRecord;
  lines: SplitLineRecord[];
}

interface ExpenseNotificationItem {
  id: string;
  /** Without an `actor_name` it is looked up here. */
  data: Record<string, unknown>;
  previousAudience?: ExpenseNotificationAudience | null;
  /**
   * The split this request has stored with the expense, null for none. Without
   * it the stored one is read, and that happens after the answer: a change that
   * follows at once would decide who hears about this one.
   */
  storedSplit?: StoredSplit | null;
}

interface SplitGroupRow {
  id: string;
  expense_id: string;
  /** Null for a series whose payer left the Space. */
  payer_user_id: string | null;
  total_amount_cents: number;
  currency: string;
}

interface SplitLineRow {
  split_group_id: string;
  user_id: string;
  amount_cents: number | null;
}

const pageSize = 200;

/**
 * The person's name, null for the many who gave none. A notice stored with
 * null says "Someone" in the reader's language.
 */
export async function readFullName(
  supabase: SupabaseClient,
  userId: string,
): Promise<string | null> {
  try {
    const { data } = await supabase
      .from("users")
      .select("full_name")
      .eq("id", userId)
      .maybeSingle();
    if (data?.full_name && String(data.full_name).trim().length > 0) {
      return data.full_name as string;
    }
  } catch (_) {
    // The members still hear about the change.
  }
  return null;
}

/** The name a notification shows for the person who made the change. */
export async function readActorName(
  supabase: SupabaseClient,
  userId: string,
): Promise<string> {
  return await readFullName(supabase, userId) ?? "Someone";
}

async function readAllRows<T>(
  query: (from: number, to: number) => PromiseLike<{
    data: T[] | null;
    error: { message: string } | null;
  }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0;; from += pageSize) {
    const { data, error } = await query(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    if (!data) throw new Error("Notification audience read returned no data");
    rows.push(...data);
    if (data.length < pageSize) return rows;
  }
}

/** Without a split everyone in the Space hears about the expense. */
const NO_SPLIT: ExpenseNotificationAudience = {
  hasSplit: false,
  involvedUserIds: [],
};

function audienceOfSplit(
  group: Pick<
    SplitGroupRow,
    "payer_user_id" | "total_amount_cents" | "currency"
  >,
  lines: Pick<SplitLineRow, "user_id" | "amount_cents">[],
): ExpenseNotificationAudience {
  const total = Number(group.total_amount_cents);
  if (
    !Number.isSafeInteger(total) || total <= 0 ||
    lines.length === 0 ||
    lines.some((line) =>
      !line.user_id || line.amount_cents == null ||
      !Number.isSafeInteger(Number(line.amount_cents)) ||
      Number(line.amount_cents) < 0
    ) ||
    lines.reduce((sum, line) => sum + Number(line.amount_cents), 0) !== total
  ) {
    throw new Error(
      "Cannot determine notification audience from incomplete split",
    );
  }
  return {
    hasSplit: true,
    shareCentsByUser: Object.fromEntries(
      lines.map((line) => [line.user_id, Number(line.amount_cents)]),
    ),
    totalCents: total,
    currency: group.currency,
    involvedUserIds: [
      ...new Set([
        ...(group.payer_user_id ? [group.payer_user_id] : []),
        ...lines.filter((line) => Number(line.amount_cents) > 0)
          .map((line) => line.user_id),
      ]),
    ],
  };
}

// Capture before edits/deletes: split replacement and soft-delete cleanup can
// remove the only record of someone whose financial allocation changed.
export async function loadHouseholdExpenseNotificationAudiences(
  supabase: SupabaseClient,
  householdId: string,
  expenseIds: string[],
): Promise<Map<string, ExpenseNotificationAudience>> {
  const ids = [...new Set(expenseIds)];
  const audiences = new Map<string, ExpenseNotificationAudience>(
    ids.map((id) => [id, NO_SPLIT]),
  );
  for (let offset = 0; offset < ids.length; offset += 100) {
    const chunk = ids.slice(offset, offset + 100);
    const groups = await readAllRows<SplitGroupRow>((from, to) =>
      supabase.from("expense_split_groups")
        .select("id, expense_id, payer_user_id, total_amount_cents, currency")
        .eq("household_id", householdId)
        .in("expense_id", chunk)
        .order("id")
        .range(from, to)
    );
    if (groups.length === 0) continue;
    const lines = await readAllRows<SplitLineRow>((from, to) =>
      supabase.from("expense_split_lines")
        .select("split_group_id, user_id, amount_cents")
        .in("split_group_id", groups.map((group) => group.id))
        .order("id")
        .range(from, to)
    );
    for (const group of groups) {
      audiences.set(
        group.expense_id,
        audienceOfSplit(
          group,
          lines.filter((line) => line.split_group_id === group.id),
        ),
      );
    }
  }
  return audiences;
}

export async function notifyHouseholdExpenseBatch({
  supabase,
  householdId,
  actorUserId,
  eventType,
  expenses,
}: {
  supabase: SupabaseClient;
  householdId: string;
  actorUserId: string;
  eventType: "expense_added" | "expense_edited" | "expense_deleted";
  expenses: ExpenseNotificationItem[];
}): Promise<{ error: unknown }> {
  try {
    if (expenses.length === 0) return { error: null };
    if (
      eventType !== "expense_added" &&
      expenses.some((expense) => expense.previousAudience == null)
    ) {
      throw new Error("Previous notification audience is unavailable");
    }
    const unread = expenses.filter((expense) =>
      expense.storedSplit === undefined
    );
    const [current, members, actorName] = await Promise.all([
      eventType === "expense_deleted" || unread.length === 0
        ? new Map<string, ExpenseNotificationAudience>()
        : loadHouseholdExpenseNotificationAudiences(
          supabase,
          householdId,
          unread.map((expense) => expense.id),
        ),
      readAllRows<{ user_id: string }>((from, to) =>
        supabase.from("household_members").select("user_id")
          .eq("household_id", householdId)
          .order("user_id")
          .range(from, to)
      ),
      Object.hasOwn(expenses[0].data, "actor_name")
        ? expenses[0].data.actor_name
        : readActorName(supabase, actorUserId),
    ]);
    for (const { id, storedSplit } of expenses) {
      if (storedSplit === undefined) continue;
      // Like the read, a split counts only in the Space that is told.
      current.set(
        id,
        storedSplit?.group.household_id === householdId
          ? audienceOfSplit(storedSplit.group, storedSplit.lines)
          : NO_SPLIT,
      );
    }
    const audiences = new Map(expenses.map((expense) => {
      const before = expense.previousAudience;
      const after = current.get(expense.id);
      return [expense.id, {
        hasSplit: before?.hasSplit === true || after?.hasSplit === true,
        involvedUserIds: new Set([
          ...(before?.involvedUserIds ?? []),
          ...(after?.involvedUserIds ?? []),
        ]),
      }];
    }));
    if (eventType === "expense_added") {
      for (const expense of unread) {
        const audience = current.get(expense.id)!;
        if (
          audience.hasSplit &&
          (audience.totalCents !== Number(expense.data.amount_cents) ||
            audience.currency !== expense.data.currency)
        ) {
          throw new Error(
            "Expense changed before its notification audience was captured",
          );
        }
      }
    }
    const rows = [];
    for (const userId of new Set(members.map((member) => member.user_id))) {
      if (userId === actorUserId) continue;
      const included = expenses.filter((expense) => {
        const audience = audiences.get(expense.id)!;
        return !audience.hasSplit || audience.involvedUserIds.has(userId);
      });
      if (included.length === 0) continue;
      const addedAudience =
        eventType === "expense_added" && included.length === 1
          ? current.get(included[0].id)
          : undefined;
      // A recipient may be involved in only one row of a larger batch. Give
      // that event its real single-expense payload, never an amount-less count.
      const payload = included.length === 1
        ? {
          expense_id: included[0].id,
          actor_user_id: actorUserId,
          expense_data: { actor_name: actorName, ...included[0].data },
          ...(addedAudience
            ? {
              recipient_split: {
                version: 1,
                recipient_user_id: userId,
                has_split: addedAudience.hasSplit,
                share_cents: addedAudience.shareCentsByUser?.[userId] ?? 0,
                total_cents: addedAudience.totalCents ?? null,
                currency: addedAudience.currency ?? null,
              },
            }
            : {}),
        }
        : {
          actor_name: actorName,
          actor_user_id: actorUserId,
          batch_count: included.length,
          // The push names the first ones, but not those of an import: they
          // hold the text of a statement.
          ...(included[0].data.is_import
            ? {}
            : {
              expense_ids: included.slice(0, 3).map((expense) => expense.id),
            }),
          recurring_count: included.filter((expense) =>
            expense.data.is_recurring === true
          ).length,
          household_id: householdId,
        };
      rows.push({
        household_id: householdId,
        user_id: userId,
        event_type: eventType,
        payload,
      });
    }
    for (let offset = 0; offset < rows.length; offset += pageSize) {
      const { error } = await supabase.from("notification_events")
        .insert(rows.slice(offset, offset + pageSize));
      if (error) return { error };
    }
    return { error: null };
  } catch (error) {
    // Notification failures must neither broadcast to an unknown audience nor
    // turn a successfully saved financial mutation into a client retry.
    return { error };
  }
}

// Preserve the established RPC input/payload contract at existing call sites.
// Income and acknowledgement events retain their current recipient policy.
export async function notifyHouseholdTransactionMembers(
  supabase: SupabaseClient,
  params: {
    p_household_id: string | null;
    p_expense_id: string;
    p_actor_user_id: string;
    p_event_type: string;
    p_expense_data: Record<string, unknown>;
  },
  previousAudience?: ExpenseNotificationAudience | null,
  storedSplit?: StoredSplit | null,
): Promise<{ error: unknown }> {
  if (
    params.p_event_type !== "expense_added" &&
    params.p_event_type !== "expense_edited" &&
    params.p_event_type !== "expense_deleted"
  ) {
    return await supabase.rpc("notify_household_members_expense", {
      ...params,
      p_expense_data: {
        ...(!Object.hasOwn(params.p_expense_data, "actor_name") && {
          actor_name: await readActorName(supabase, params.p_actor_user_id),
        }),
        ...params.p_expense_data,
      },
    });
  }
  if (!params.p_household_id) {
    return { error: new Error("Notification household is unavailable") };
  }
  return await notifyHouseholdExpenseBatch({
    supabase,
    householdId: params.p_household_id,
    actorUserId: params.p_actor_user_id,
    eventType: params.p_event_type,
    expenses: [{
      id: params.p_expense_id,
      data: params.p_expense_data,
      previousAudience,
      storedSplit,
    }],
  });
}
