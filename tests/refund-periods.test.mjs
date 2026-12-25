// Refunds are 30 days for Lifetime and 14 days for Plus subscriptions (owner,
// release audit Q-11). Every text that explains refunds gives both periods, in
// every language, and no text promises another period.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { translations } from "./support/i18n.mjs";

const CODES = Object.keys(translations["pricing.lifetime"]);
/** The answers that explain refunds: the pricing FAQ and the Lifetime page FAQ. */
const EXPLAIN = [
  "pricing.monthly_subscriptions_can_be_canceled_anytime",
  "lifetime-deal.if_moneko_does_not_save_you_time",
];
/** Short labels of the Lifetime offer itself. */
const LIFETIME_LABELS = [
  "lifetime-deal.30_day_money_back_guarantee",
  "lifetime-deal.30_day_money_back_guarantee_2",
  "lifetime-deal.how_does_the_30_day_money_back",
  "pricing.one_time_payment_30_day_money_back",
];
const numbers = (text) => [...new Set(text.match(/\d+/g) ?? [])].sort();

test("the texts that explain refunds give both periods in all 15 languages", () => {
  assert.equal(CODES.length, 15);
  const wrong = [];
  for (const key of EXPLAIN) {
    for (const code of CODES) {
      if (numbers(translations[key][code]).join() !== "14,30") {
        wrong.push(`${code}:${key}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test("the labels of the Lifetime offer say 30 days in all 15 languages", () => {
  const wrong = [];
  for (const key of LIFETIME_LABELS) {
    for (const code of CODES) {
      const said = numbers(translations[key][code]);
      if (!said.includes("30") || said.includes("14")) {
        wrong.push(`${code}:${key}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test("the Lifetime card on the pricing page promises what the Lifetime page promises", () => {
  const wrong = CODES.filter((code) => {
    const promise = translations["pricing.one_time_payment_30_day_money_back"]
      [code].split(" · ").at(-1);
    return ![
      translations["lifetime-deal.30_day_money_back_guarantee"][code],
      translations["lifetime-deal.30_day_money_back_guarantee_2"][code],
    ].includes(promise);
  });
  assert.deepEqual(wrong, []);
});

test("no other text promises a refund period", () => {
  const promises = Object.entries(translations)
    .filter(([, values]) =>
      values.en
        .split(/(?<=[.!?])\s+|\n+/)
        .some(
          (sentence) =>
            /refund|money[- ]back/i.test(sentence) &&
            /\d+[- ]?days?\b/i.test(sentence),
        ),
    )
    .map(([key]) => key)
    .sort();
  assert.deepEqual(promises, [...EXPLAIN, ...LIFETIME_LABELS].sort());
});

test("the help text that is kept for later says both periods too", () => {
  const help = readFileSync(
    new URL("../src/data/help-center-data.ts", import.meta.url),
    "utf8",
  );
  const answers = help
    .split("\n")
    .filter((line) => /money-back guarantee/.test(line));
  assert.equal(answers.length, 1);
  assert.deepEqual(numbers(answers[0]), ["14", "30"]);
});
