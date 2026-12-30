import {
  type AnalyzeExpenseExecutionOptions,
  type AnalyzeRequestBody,
  type ProgressCallback,
  runAnalyzeExpense,
} from "./analyze-core.ts";
import { type MerchantAnalysisContext } from "./merchant-analysis.ts";
import { enrichSourceVerifiedMerchantItems } from "./merchant-source-verification.ts";
import { buildMerchantSourceProposals } from "./merchant-source-contract.ts";
import {
  blockAnalyzedMerchantIdentity,
  withMerchantDecision,
} from "./merchant-auto-resolution-policy.ts";

export {
  enrichAnalyzedMerchantItems,
  resolveAnalyzedMerchantIdentity,
} from "./merchant-analysis.ts";
export type {
  AnalyzedMerchantIdentity,
  MerchantAnalysisContext,
} from "./merchant-analysis.ts";

const MERCHANT_IDENTITY_FIELDS = [
  "merchant_id",
  "merchant_domain",
  "merchant_structured_name",
  "merchant_resolution_source",
] as const;

function transactionIdentityKey(item: Record<string, unknown>): string {
  return [
    item.type,
    item.date,
    Number(item.amount).toFixed(2),
    String(item.merchant ?? "")
      .trim()
      .toLocaleLowerCase(),
  ].join("|");
}

export function preserveAnalyzedMerchantIdentity(params: {
  items: Array<Record<string, unknown>>;
  analyzedItems: Array<Record<string, unknown>>;
}): Array<Record<string, unknown>> {
  const identities = new Map<string, Record<string, unknown>>();
  const ambiguous = new Set<string>();
  for (const analyzedItem of params.analyzedItems) {
    const key = transactionIdentityKey(analyzedItem);
    if (ambiguous.has(key)) continue;
    if (identities.has(key)) {
      identities.delete(key);
      ambiguous.add(key);
      continue;
    }
    identities.set(key, analyzedItem);
  }

  return params.items.map((item) => {
    const analyzedItem = identities.get(transactionIdentityKey(item));
    if (!analyzedItem || analyzedItem.merchant_auto_resolution_blocked === true)
      return blockAnalyzedMerchantIdentity(item);
    return {
      ...item,
      ...Object.fromEntries(
        MERCHANT_IDENTITY_FIELDS.flatMap((field) =>
          analyzedItem[field] == null ? [] : [[field, analyzedItem[field]]],
        ),
      ),
    };
  });
}

/** Everything of the items the merchant check reads and decides by. */
function merchantCheckInput(items: Record<string, unknown>[]): string {
  return JSON.stringify([items.length, buildMerchantSourceProposals(items)]);
}

export async function runEnrichedTransactionAnalysis(params: {
  body: AnalyzeRequestBody;
  apiKey: string;
  merchantContext: MerchantAnalysisContext;
  onProgress?: ProgressCallback;
  transformItems?: (items: any[]) => any[] | Promise<any[]>;
  merchantDeadlineAt?: number;
  execution?: AnalyzeExpenseExecutionOptions;
}): Promise<any> {
  const execution = {
    ...params.execution,
    deadlineAt: params.execution?.deadlineAt ?? Date.now() + 140000,
  };
  const merchantCheck = {
    body: params.body,
    merchantContext: params.merchantContext,
    deadlineAt: Math.min(
      params.merchantDeadlineAt ?? Infinity,
      execution.deadlineAt - 1000,
    ),
    signal: execution.signal,
    thinkingLevelForModel: execution.thinkingLevelForModel,
  };
  // Whether the source names a shop has nothing to do with the categories, so
  // the check runs while those are decided.
  let early:
    | { input: string; items: Promise<Record<string, unknown>[]> }
    | undefined;
  const result = await runAnalyzeExpense(
    {
      ...params.body,
      preferredTimezone: params.merchantContext.preferredTimezone,
    },
    params.apiKey,
    params.onProgress,
    {
      ...execution,
      onExtracted: (extracted) => {
        const items: Record<string, unknown>[] = extracted.map((item) => ({
          ...item,
        }));
        early ??= {
          input: merchantCheckInput(items),
          items: enrichSourceVerifiedMerchantItems({ ...merchantCheck, items }),
        };
      },
    },
  );
  if (!result.success || !Array.isArray(result.items)) return result;

  const transformedItems = params.transformItems
    ? await params.transformItems(result.items)
    : result.items;
  // It counts only for exactly the transactions that were checked.
  if (early?.input === merchantCheckInput(transformedItems)) {
    const checked = await early.items;
    return {
      ...result,
      items: transformedItems.map((item: Record<string, unknown>, index) =>
        withMerchantDecision(item, checked[index]),
      ),
    };
  }
  return {
    ...result,
    items: await enrichSourceVerifiedMerchantItems({
      ...merchantCheck,
      items: transformedItems,
    }),
  };
}
