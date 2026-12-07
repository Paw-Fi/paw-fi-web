import assert from "node:assert/strict";
import { test } from "node:test";
import { positiveTransactionCents } from "../shared/positive-transaction-cents.ts";

test("posting requires safe positive cents after rounding", () => {
  for (const value of [0, -0, -0.01, 0.004, NaN, Infinity, Number.MAX_SAFE_INTEGER, "1", null]) {
    assert.equal(positiveTransactionCents(value), null);
  }
  assert.equal(positiveTransactionCents(0.005), 1);
  assert.equal(positiveTransactionCents(12.34), 1234);
});
