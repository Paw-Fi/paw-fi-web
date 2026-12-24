/**
 * Which Stripe Price a purchase or a plan change uses.
 *
 * Checkout and plan changes share this module, so a subscriber who changes
 * between monthly and yearly gets the price checkout sells in their currency.
 * Stripe never changes the currency of a subscription, so the currency of the
 * subscription decides the regional price.
 */
import { buildRegionalPriceCacheKey } from "./regional-checkout.ts";
import {
  DEFAULT_REGIONAL_PRICING_MARKET_ID,
  getRegionalStripePriceLookupKey,
  REGIONAL_PRICING_MARKETS,
  type RegionalPricingMarket,
} from "./regional-pricing.generated.ts";
import {
  getLifetimeStripePriceLookupKey,
  getPlanFromPriceId,
  getPriceId,
} from "./stripe-subscription-prices.ts";
import type { BillingInterval, PlanType } from "./subscription-constants.ts";

interface StripePrice {
  id: string;
  currency: string;
  unit_amount?: number | null;
  currency_options?:
    | Record<
      string,
      { unit_amount?: number | null } | undefined
    >
    | null;
  recurring?: { interval?: string | null } | null;
}

/** The part of the Stripe client this module needs. */
interface StripePriceReader {
  prices: {
    list(params: {
      lookup_keys: string[];
      active: boolean;
      expand: string[];
      limit: number;
    }): Promise<{ data: StripePrice[] }>;
    retrieve(id: string, params: { expand: string[] }): Promise<StripePrice>;
  };
}

/** The part of a Stripe subscription that decides its prices. */
interface StripeSubscriptionPricing {
  currency?: string | null;
  items?: { data?: Array<{ price?: StripePrice | null } | null> } | null;
}

interface ResolvedPrice {
  priceId: string;
  /** In the smallest unit of the currency; null when Stripe was not asked. */
  unitAmount: number | null;
}

/** Thrown when no regional price can be named for a subscription. */
export class PlanPricingUnavailableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "PlanPricingUnavailableError";
  }
}

const regionalPriceCache = new Map<string, ResolvedPrice>();
const priceAmountCache = new Map<string, number>();

function amountIn(price: StripePrice, currency: string): number | null {
  const amount = price.currency === currency
    ? price.unit_amount
    : price.currency_options?.[currency]?.unit_amount;
  return Number.isInteger(amount) && (amount ?? 0) > 0
    ? (amount as number)
    : null;
}

async function resolveRegionalPrice(
  stripe: StripePriceReader,
  plan: PlanType,
  billingInterval: BillingInterval | undefined,
  market: Pick<RegionalPricingMarket, "id" | "currencyCode">,
): Promise<ResolvedPrice> {
  const planTarget = plan === "lifetime"
    ? "lifetime"
    : billingInterval === "yearly"
    ? "plus_yearly"
    : "plus_monthly";
  const lookupKey = plan === "lifetime"
    ? getLifetimeStripePriceLookupKey()
    : getRegionalStripePriceLookupKey(planTarget);
  const cacheKey = buildRegionalPriceCacheKey(lookupKey, market.currencyCode);
  const cached = regionalPriceCache.get(cacheKey);
  if (cached) return cached;

  const matches = await stripe.prices.list({
    lookup_keys: [lookupKey],
    active: true,
    expand: ["data.currency_options"],
    limit: 2,
  });
  if (matches.data.length > 1) {
    throw new Error(`Multiple Stripe Prices found for ${lookupKey}`);
  }
  const regionalPrice = matches.data[0];
  if (regionalPrice) {
    const unitAmount = amountIn(
      regionalPrice,
      market.currencyCode.toLowerCase(),
    );
    if (unitAmount === null) {
      throw new Error(
        `Stripe Price does not support ${market.currencyCode} for ${lookupKey}`,
      );
    }
    const resolved = { priceId: regionalPrice.id, unitAmount };
    regionalPriceCache.set(cacheKey, resolved);
    return resolved;
  }

  // Keep the original USD recurring checkout available until the first catalog sync.
  // Lifetime checkout must use the generated regional catalog Price.
  if (market.id === DEFAULT_REGIONAL_PRICING_MARKET_ID && plan !== "lifetime") {
    return { priceId: getPriceId(plan, billingInterval), unitAmount: null };
  }
  throw new Error(
    `Regional Stripe Price not found for ${market.id}. Run pricing:stripe:sync.`,
  );
}

/** The Price checkout sells in a market. */
export async function resolveRegionalPriceId(
  stripe: StripePriceReader,
  plan: PlanType,
  billingInterval: BillingInterval | undefined,
  market: Pick<RegionalPricingMarket, "id" | "currencyCode">,
): Promise<string> {
  return (await resolveRegionalPrice(stripe, plan, billingInterval, market))
    .priceId;
}

function marketOfCurrency(
  currency: string | null | undefined,
): RegionalPricingMarket | null {
  const currencyCode = currency?.trim().toUpperCase();
  if (!currencyCode) return null;
  const markets = Object.values(
    REGIONAL_PRICING_MARKETS,
  ) as RegionalPricingMarket[];
  // Recurring prices have one amount per currency, so any market of the
  // currency names the same Price. The market named like the currency comes
  // first: for dollars it is the one with the fixed-price fallback.
  return (
    markets.find(
      (market) =>
        market.currencyCode === currencyCode &&
        market.id === currencyCode.toLowerCase(),
    ) ??
      markets.find((market) => market.currencyCode === currencyCode) ??
      null
  );
}

async function resolvePlanChangePrice(
  stripe: StripePriceReader,
  params: {
    plan: PlanType;
    billingInterval: BillingInterval;
    subscription: StripeSubscriptionPricing;
  },
): Promise<ResolvedPrice> {
  const { plan, billingInterval, subscription } = params;
  const currentPriceId = subscription.items?.data?.[0]?.price?.id;
  // A subscription on one of the fixed prices of the settings stays in that
  // family, as before regional prices. Only Plus has regional prices.
  if (plan !== "plus" || getPlanFromPriceId(currentPriceId)) {
    return { priceId: getPriceId(plan, billingInterval), unitAmount: null };
  }

  try {
    const market = marketOfCurrency(subscription.currency);
    if (!market) {
      throw new Error(
        `Moneko Plus is not sold in the subscription currency ${
          subscription.currency ?? "none"
        }`,
      );
    }
    return await resolveRegionalPrice(stripe, plan, billingInterval, market);
  } catch (error) {
    throw new PlanPricingUnavailableError(error);
  }
}

/**
 * The Price a subscription moves to when its plan or billing period changes:
 * the one checkout sells in the subscription's currency.
 *
 * @throws PlanPricingUnavailableError when no regional price can be named.
 */
export async function resolvePlanChangePriceId(
  stripe: StripePriceReader,
  params: {
    plan: PlanType;
    billingInterval: BillingInterval;
    subscription: StripeSubscriptionPricing;
  },
): Promise<string> {
  return (await resolvePlanChangePrice(stripe, params)).priceId;
}

async function readAmount(
  stripe: StripePriceReader,
  price: StripePrice,
  currency: string,
): Promise<number | null> {
  const cacheKey = `${price.id}:${currency}`;
  const cached = priceAmountCache.get(cacheKey);
  if (cached !== undefined) return cached;
  // A Price inside a subscription comes without its other currencies.
  const amount = amountIn(price, currency) ??
    amountIn(
      await stripe.prices.retrieve(price.id, { expand: ["currency_options"] }),
      currency,
    );
  if (amount !== null) priceAmountCache.set(cacheKey, amount);
  return amount;
}

/**
 * What Stripe charges a Plus subscriber per billing period, in the
 * subscription's currency and its smallest unit: the current period at the
 * price paid now, the other one at the price a change would move to.
 * Null when an amount is not known.
 */
export async function readPlusPlanPrices(
  stripe: StripePriceReader,
  subscription: StripeSubscriptionPricing,
): Promise<{ currency: string; monthly: number; yearly: number } | null> {
  const currency = subscription.currency?.toLowerCase();
  const currentPrice = subscription.items?.data?.[0]?.price;
  if (!currency || !currentPrice) return null;
  const currentInterval = currentPrice.recurring?.interval === "year"
    ? "yearly"
    : "monthly";

  const amounts: Partial<Record<BillingInterval, number | null>> = {};
  for (const billingInterval of ["monthly", "yearly"] as const) {
    if (billingInterval === currentInterval) {
      amounts[billingInterval] = await readAmount(
        stripe,
        currentPrice,
        currency,
      );
      continue;
    }
    const target = await resolvePlanChangePrice(stripe, {
      plan: "plus",
      billingInterval,
      subscription,
    });
    amounts[billingInterval] = target.unitAmount ??
      (await readAmount(
        stripe,
        { id: target.priceId, currency: "" },
        currency,
      ));
  }
  return amounts.monthly && amounts.yearly
    ? { currency, monthly: amounts.monthly, yearly: amounts.yearly }
    : null;
}
