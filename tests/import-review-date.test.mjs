import assert from "node:assert/strict";
import test from "node:test";
import { formatReviewDate } from "../src/lib/import-review-date.ts";

test("a transaction's date on the review page is its stored day in every time zone", () => {
  const saved = process.env.TZ;
  const written = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
  try {
    for (const zone of ["America/Los_Angeles", "UTC", "Asia/Tokyo", "Pacific/Kiritimati"]) {
      process.env.TZ = zone;
      assert.equal(formatReviewDate("2026-12-20"), written.format(Date.UTC(2026, 11, 20)), zone);
    }
    // The moment the email arrived is shown in the reader's own zone.
    process.env.TZ = "America/Los_Angeles";
    assert.equal(formatReviewDate("2026-12-20T03:00:00Z"), written.format(Date.UTC(2026, 11, 19)));
    process.env.TZ = "Asia/Tokyo";
    assert.equal(formatReviewDate("2026-12-20T03:00:00Z"), written.format(Date.UTC(2026, 11, 20)));
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
  assert.equal(formatReviewDate("someday"), "someday");
});
