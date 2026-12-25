/**
 * Subscription Constants - Production Ready
 *
 * Centralized constants for subscription management
 * Following Stripe best practices and API version 2023-10-16
 */

// Plan hierarchy for upgrade/downgrade detection
// NOTE: Lifetime is a one-time purchase (highest tier), not a recurring subscription
export const PLAN_HIERARCHY = {
  free: 0,
  plus: 1,
  premium: 2,
  lifetime: 3, // Highest tier - One-time payment, permanent access
} as const;

export type PlanType = keyof typeof PLAN_HIERARCHY;

// Billing intervals
export const BILLING_INTERVALS = {
  monthly: "monthly",
  yearly: "yearly",
} as const;

export type BillingInterval = keyof typeof BILLING_INTERVALS;

// Subscription change types for email notifications
export const CHANGE_TYPES = {
  created: "created",
  upgraded: "upgraded",
  downgraded: "downgraded",
  renewal: "renewal",
  canceled: "canceled",
  interval_changed: "interval_changed",
} as const;

export type ChangeType = keyof typeof CHANGE_TYPES;

/**
 * Determines if a plan change is an upgrade
 */
export function isUpgrade(fromPlan: PlanType, toPlan: PlanType): boolean {
  return PLAN_HIERARCHY[toPlan] > PLAN_HIERARCHY[fromPlan];
}

/**
 * Determines the change type for subscription updates
 */
export function getChangeType(
  fromPlan: PlanType,
  toPlan: PlanType,
  fromInterval?: BillingInterval,
  toInterval?: BillingInterval,
): ChangeType {
  if (fromPlan === "free" && toPlan !== "free") {
    return "created";
  }

  if (toPlan === "free") {
    return "canceled";
  }

  if (fromPlan !== toPlan) {
    return isUpgrade(fromPlan, toPlan) ? "upgraded" : "downgraded";
  }

  if (fromInterval && toInterval && fromInterval !== toInterval) {
    return "interval_changed";
  }

  return "renewal";
}

/**
 * Validate plan type
 */
export function isValidPlan(plan: string): plan is PlanType {
  return plan in PLAN_HIERARCHY;
}

/**
 * Validate billing interval
 */
export function isValidInterval(interval: string): interval is BillingInterval {
  return interval in BILLING_INTERVALS;
}
