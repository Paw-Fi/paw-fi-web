import { loadFinanceSpaces, readChatFinance } from "./bot/finance-rpc.ts";
import type { SupabaseClient as SupabaseJsClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

export type SupabaseClient = SupabaseJsClient;

export interface FetchExpensesOptions {
  limit?: number;
  startDate?: string;
  endDate?: string;
  householdId?: string | null;
  isPortfolio?: boolean;
  personalOnly?: boolean;
  sharedOnly?: boolean;
  type?: "expense" | "income";
  currency?: string;
}

export async function fetchExpensesDirect(
  supabase: SupabaseClient,
  userId: string,
  opts: FetchExpensesOptions,
) {
  const limit = Math.max(1, Math.min(100, opts.limit ?? 5));
  try {
    let scopes: Array<string | null> = [opts.householdId ?? null];
    if (!opts.householdId && !opts.personalOnly) {
      const spaces = [
        ...new Set((await loadFinanceSpaces(supabase, userId)).values()),
      ];
      scopes = spaces.filter((s) =>
        opts.sharedOnly ? !s.isPortfolio : !opts.isPortfolio || s.isPortfolio
      ).map((s) => s.id);
      if (!opts.sharedOnly && !opts.isPortfolio) scopes.unshift(null);
    }
    const pages = await Promise.all(
      [...new Set(scopes)].map((scope) =>
        readChatFinance(supabase, userId, "transactions", scope, {
          start_date: opts.startDate,
          end_date: opts.endDate,
          currency: opts.currency,
          type: opts.type,
          limit,
        })
      ),
    );
    if (pages.some((page) => !Array.isArray(page.items))) {
      throw new Error("Invalid transaction page");
    }
    const rows: any[] = pages.flatMap((page) => page.items);
    rows.sort((a, b) =>
      b.date.localeCompare(a.date) ||
      b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)
    );
    return {
      data: rows.slice(0, limit),
      hasMore: rows.length > limit || pages.some((page) => page.has_more),
      error: null,
    };
  } catch {
    return {
      data: null,
      hasMore: false,
      error: "Unable to read transactions in the requested scope.",
    };
  }
}

export interface MemberSplit {
  userId: string;
  amount?: number;
  percentage?: number;
  shares?: number;
}

export interface CustomSplits {
  splitType: "equal" | "amount" | "percentage" | "shares";
  memberSplits: MemberSplit[];
}
