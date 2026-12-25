/// <reference lib="deno.ns" />
import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  buildSubscriptionRequiredMessage,
  hasPlusEntitlement,
  isSubscriptionRequired,
  PRICING_URL,
} from "../shared/plus-entitlement.ts";

const future = "2027-01-01T00:00:00.000Z";
const past = "2025-01-01T00:00:00.000Z";

Deno.test("plus entitlement denies missing and free subscriptions", () => {
  assertEquals(hasPlusEntitlement(null), false);
  assertEquals(
    hasPlusEntitlement({
      plan: "free",
      status: "active",
      currentPeriodEnd: future,
    }),
    false,
  );
});

Deno.test(
  "plus entitlement allows valid trialing, active, past_due, and lifetime access",
  () => {
    assertEquals(
      hasPlusEntitlement({
        plan: "plus",
        status: "trialing",
        currentPeriodEnd: future,
      }),
      true,
    );
    assertEquals(
      hasPlusEntitlement({
        plan: "premium",
        status: "active",
        currentPeriodEnd: future,
      }),
      true,
    );
    assertEquals(
      hasPlusEntitlement({
        plan: "plus",
        status: "past_due",
        currentPeriodEnd: future,
      }),
      true,
    );
    assertEquals(
      hasPlusEntitlement({
        plan: "lifetime",
        status: "active",
        currentPeriodEnd: null,
      }),
      true,
    );
  },
);

Deno.test(
  "plus entitlement denies expired or inactive paid subscriptions",
  () => {
    assertEquals(
      hasPlusEntitlement({
        plan: "plus",
        status: "trialing",
        currentPeriodEnd: past,
      }),
      false,
    );
    assertEquals(
      hasPlusEntitlement({
        plan: "plus",
        status: "active",
        currentPeriodEnd: past,
      }),
      false,
    );
    assertEquals(
      hasPlusEntitlement({
        plan: "plus",
        status: "canceled",
        currentPeriodEnd: future,
      }),
      false,
    );
  },
);

Deno.test(
  "payment capture follows the same rule: trials, active and late-paying subscriptions, Lifetime",
  () => {
    assertEquals(
      hasPlusEntitlement({
        plan: "plus",
        status: "trialing",
        currentPeriodEnd: future,
      }),
      true,
    );
    assertEquals(
      hasPlusEntitlement({
        plan: "plus",
        status: "active",
        currentPeriodEnd: future,
      }),
      true,
    );
    assertEquals(
      hasPlusEntitlement({
        plan: "plus",
        status: "past_due",
        currentPeriodEnd: future,
      }),
      true,
    );
    assertEquals(
      hasPlusEntitlement({
        plan: "lifetime",
        status: "active",
        currentPeriodEnd: null,
      }),
      true,
    );
  },
);

Deno.test(
  "payment capture follows the same rule: no access for free, expired, and canceled plans",
  () => {
    for (const subscription of [
      { plan: "free", status: "active", currentPeriodEnd: future },
      { plan: "plus", status: "trialing", currentPeriodEnd: past },
      { plan: "plus", status: "active", currentPeriodEnd: past },
      { plan: "plus", status: "past_due", currentPeriodEnd: past },
      { plan: "plus", status: "canceled", currentPeriodEnd: future },
    ]) {
      assertEquals(hasPlusEntitlement(subscription), false);
    }
  },
);

Deno.test("subscription required message always links pricing", () => {
  assertEquals(PRICING_URL, "https://moneko.io/pricing");
  assertEquals(isSubscriptionRequired(null), true);
  assertEquals(
    buildSubscriptionRequiredMessage("Telegram capture"),
    "To use Telegram capture, you'll need an active Moneko Plus plan. If your trial or subscription has ended, you can continue here: https://moneko.io/pricing",
  );
});
