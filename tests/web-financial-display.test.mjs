import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyRangePreset,
  buildCompareRange,
  buildNormalizedRange,
  getInclusiveDayCount,
} from "../src/lib/creator-date-range.ts";
import { hasPremiumDashboardAccess } from "../src/features/premium-dashboard/lib/premium-access.ts";
import { formatCompactCurrency, formatCurrency } from "../src/features/premium-dashboard/lib/formatters.ts";
import { isSystemGrantedPlusTrial } from "../src/utils/subscription.ts";

test("creator comparisons use equal calendar-day windows across leap day", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2024, 2, 2, 12) });
  assert.deepEqual(applyRangePreset("today"), { start: "2024-03-02", end: "2024-03-02" });
  assert.deepEqual(applyRangePreset("yesterday"), { start: "2024-03-01", end: "2024-03-01" });
  for (const days of [7, 14, 28, 30]) {
    const current = applyRangePreset(`last_${days}_days`);
    const previous = buildCompareRange(current);
    assert.equal(getInclusiveDayCount(current.start, current.end), days);
    assert.equal(getInclusiveDayCount(previous.start, previous.end), days);
    assert(previous.end < current.start);
  }
  assert.deepEqual(applyRangePreset("this_month"), { start: "2024-03-01", end: "2024-03-02" });
  assert.equal(applyRangePreset("custom"), null);
  const normalized = buildNormalizedRange("2024-03-02", "2024-02-29");
  assert.deepEqual(normalized, { start: "2024-02-29", end: "2024-03-02" });
  assert.deepEqual(buildCompareRange(normalized), { start: "2024-02-26", end: "2024-02-28" });
  assert.deepEqual(buildNormalizedRange("2024-02-30", ""), applyRangePreset("last_7_days"));
});

test("premium dashboard and system trial UI honor their distinct entitlement rules", () => {
  assert.equal(hasPremiumDashboardAccess({ plan: "LIFETIME", status: "Active" }), true);
  assert.equal(hasPremiumDashboardAccess({ plan: "premium", status: "trialing" }), true);
  for (const plan of ["plus", "free"]) {
    assert.equal(hasPremiumDashboardAccess({ plan, status: "active" }), false);
  }
  for (const status of ["canceled", "past_due", "incomplete"]) {
    assert.equal(hasPremiumDashboardAccess({ plan: "premium", status }), false);
  }
  assert.equal(hasPremiumDashboardAccess(null), false);
  assert.equal(isSystemGrantedPlusTrial({ plan: "PLUS", status: "Trialing" }), true);
  assert.equal(isSystemGrantedPlusTrial({ plan: "premium", status: "trialing" }), false);
  assert.equal(isSystemGrantedPlusTrial({ plan: "plus", status: "active" }), false);
  assert.equal(isSystemGrantedPlusTrial({ plan: null, status: "trialing" }), false);
  assert.equal(isSystemGrantedPlusTrial(undefined), false);
});

test("the premium dashboard keeps the currency, sign and scale for minor-unit amounts", () => {
  for (const [currency, expected] of [["EUR", -12.34], ["IQD", 32.5], ["JPY", 850], ["OMR", 0]]) {
    assert.equal(formatCurrency(expected * 100, currency), new Intl.NumberFormat(undefined, {
      style: "currency", currency, minimumFractionDigits: 0, maximumFractionDigits: 2,
    }).format(expected));
  }
  assert.equal(formatCompactCurrency(125_000, "EUR"), new Intl.NumberFormat(undefined, {
    style: "currency", currency: "EUR", notation: "compact", maximumFractionDigits: 1,
  }).format(1250));
});
