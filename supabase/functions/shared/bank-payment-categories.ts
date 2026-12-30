import { isGenericAiCategory } from "./ai-category-policy.ts";
import {
  loadCategoryContext,
  openCategoryResolverSession,
  resolveCategory,
} from "./category-resolution.ts";
import type { BankPayment } from "./plaid-client.ts";
import { matchConfirmedCategoryPreference } from "./user-categories.ts";

interface UserCategory extends Pick<BankPayment, "category"> {
  category_source?: BankPayment["category_source"];
}

/**
 * Puts the user's own categories on what a bank has sent: the one they had
 * remembered for the payee, else their rule for the bank's category. Where they
 * said nothing the bank's category stays, also one that is not on the user's
 * list. No model is asked.
 */
export async function applyUserCategories<
  T extends
    & UserCategory
    & Pick<BankPayment, "type" | "raw_text" | "merchant_structured_name">,
>(params: {
  supabase: Parameters<typeof openCategoryResolverSession>[0]["supabase"];
  userId: string;
  /** The Space of the bank connection; null is personal. */
  householdId: string | null;
  payments: T[];
}): Promise<T[]> {
  const { supabase, userId, householdId, payments } = params;
  if (!payments.length) return payments;
  const [ctx, session] = await Promise.all([
    loadCategoryContext({ supabase, userId, includeLegacyCategories: true }),
    openCategoryResolverSession({ supabase, userId }),
  ]);

  const decide = async (payment: T): Promise<UserCategory> => {
    const bank = payment.category ?? "uncategorized";
    let category: string;
    if (session) {
      const resolution = await session.resolve({
        ctx,
        householdId,
        transactionType: payment.type,
        transaction: {
          merchant: payment.merchant_structured_name,
          description: payment.raw_text,
        },
        hint: { category: bank, verified: true },
      });
      category = resolution.category;
      if (
        resolution.origin === "preference" ||
        resolution.origin === "remembered_description"
      ) {
        return { category, category_source: "memory" };
      }
    } else {
      for (
        const description of [
          payment.raw_text,
          payment.merchant_structured_name,
        ]
      ) {
        const remembered = matchConfirmedCategoryPreference({
          description,
          transactionType: payment.type,
          preferences: ctx.confirmedPreferences ?? [],
        });
        if (remembered) {
          return { category: remembered, category_source: "memory" };
        }
      }
      category = resolveCategory({
        initialGuess: bank,
        description: null,
        transactionType: payment.type,
        ctx,
      });
    }
    return {
      category: isGenericAiCategory(category) ? payment.category : category,
      category_source: null,
    };
  };

  // A bank sends the same payee many times.
  const decided = new Map<string, Promise<UserCategory>>();
  return await Promise.all(
    payments.map(async (payment) => {
      const key = JSON.stringify([
        payment.type,
        payment.category,
        payment.raw_text,
        payment.merchant_structured_name,
      ]);
      const category = decided.get(key) ?? decide(payment);
      decided.set(key, category);
      return { ...payment, ...(await category) };
    }),
  );
}
