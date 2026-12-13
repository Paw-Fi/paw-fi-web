/// <reference lib="deno.ns" />
// A retried email-review submission replays each item's save key. When an
// earlier attempt saved the transaction but failed before recording it,
// save-transactions-batch answers {duplicate: true, duplicateKind: "request",
// id: <saved id>}; the review marked that item "duplicate" and counted it as
// one instead of as saved.
import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { reviewItemSaveStatus } from "../shared/email-import-review.ts";

Deno.test("a replay of the item's own save is saved, another transaction's is a duplicate", () => {
  assertEquals(
    reviewItemSaveStatus({ success: false, duplicate: true, duplicateKind: "request" }),
    "saved",
  );
  assertEquals(
    reviewItemSaveStatus({ success: false, duplicate: true, duplicateKind: "semantic" }),
    "duplicate",
  );
  assertEquals(reviewItemSaveStatus({ success: false, duplicate: true }), "duplicate");
  assertEquals(reviewItemSaveStatus({ success: true }), "saved");
  assertEquals(reviewItemSaveStatus({ success: false }), "failed");
});

Deno.test("email-import-review-submit records each item with that status", async () => {
  const source = await Deno.readTextFile(
    new URL("../email-import-review-submit/index.ts", import.meta.url),
  );
  assertStringIncludes(source, "save_status: reviewItemSaveStatus(resultItem)");
});
