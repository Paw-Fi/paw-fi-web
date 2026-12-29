// The Year in Review has one report, made by the server and read by a page
// that also runs inside the app. A change on one side alone would show empty
// scenes or dead buttons, so it fails here instead.
//
// The page is read from the sibling checkout ../moneko-desktop and the app from
// ../moneko-mobile; their checks are skipped when a checkout is absent.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { yearReviewRequest } from "../supabase/functions/shared/year-review/request.ts";

const here = (path) => new URL(path, import.meta.url);
const read = (path) => readFileSync(here(path), "utf8");
const PAGE = "../../moneko-desktop/src/features/year-review/";
const APP = "../../moneko-mobile/lib/features/year_review/";
const needs = (...folders) => ({
  skip: folders.every((folder) => existsSync(here(folder))) ? false : "a client is not next to this checkout",
});

/** The words in quotes between `start` and the next `end`. */
function wordsAfter(text, start, end) {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, `"${start}" is not there any more`);
  const part = text.slice(from + start.length, text.indexOf(end, from + start.length));
  return [...part.matchAll(/["']([a-zA-Z_]+)["']/g)].map((match) => match[1]);
}
/** The names the page and the app use between each other. */
const bridgeNames = (text) =>
  [...new Set([...text.matchAll(/["'](yearReview[A-Z][a-zA-Z]*)["']/g)].map((match) => match[1]))].sort();

test("the page reads the report the server makes", needs(PAGE), () => {
  assert.equal(
    read(`${PAGE}domain/report.ts`),
    read("../supabase/functions/shared/year-review/report.ts"),
    "After a change, copy the server's report.ts to the page",
  );
});

test("the server accepts every mark the page sends", needs(PAGE), () => {
  const events = wordsAfter(read(`${PAGE}api/year-review-api.ts`), "export type ReviewEvent =", ";");
  const sources = wordsAfter(read(`${PAGE}domain/address.ts`), "export const SOURCES = [", "]");
  assert(events.length >= 3 && sources.length > 3);
  for (const event of events) {
    for (const source of [...sources, null]) {
      const mark = { action: "mark", year: 2026, event, source };
      assert.deepEqual(yearReviewRequest(mark), mark);
    }
  }
});

test("the server accepts the requests behind the buttons", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  // As written in the page's review-store.ts.
  const requests = [
    { action: "read" },
    { action: "refresh" },
    { action: "update" },
    { action: "confirm_payments", paid: { [id]: ["2026-03-01"] }, notPaid: {} },
    { action: "confirm_payments", paid: {}, notPaid: { [id]: ["2026-02-28"] } },
    { action: "raise_pocket", limit: 30_000 },
    { action: "create_pocket", limit: 30_000, name: "食料品", icon: "restaurant", color: "#6547F5" },
    { action: "undo", actionId: id },
    { action: "test", step: "on", language: "zh_TW" },
  ].map((request) => ({ ...request, year: 2026 }));
  for (const request of requests) assert.deepEqual(yearReviewRequest(request), request);
});

test("the server refuses anything else before it asks the database", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const many = Array.from({ length: 201 }, () => "2026-03-01");
  for (const request of [
    null, [], "read", {},
    { action: "read" },
    { action: "read", year: "2026" },
    { action: "read", year: 1999 },
    { action: "drop", year: 2026 },
    { action: "test", year: 2026, step: "everyone" },
    { action: "mark", year: 2026, event: "amount:3415" },
    { action: "confirm_payments", year: 2026, paid: {}, notPaid: {} },
    { action: "confirm_payments", year: 2026, paid: { rent: ["2026-03-01"] } },
    { action: "confirm_payments", year: 2026, paid: { [id]: ["2026-02-30"] } },
    { action: "confirm_payments", year: 2026, paid: { [id]: many } },
    { action: "raise_pocket", year: 2026, limit: -1 },
    { action: "raise_pocket", year: 2026, limit: 12.5 },
    { action: "create_pocket", year: 2026, limit: 100, name: "  " },
    { action: "undo", year: 2026, actionId: "latest" },
  ]) {
    assert.equal(yearReviewRequest(request), null, JSON.stringify(request));
  }
  // Where somebody came from is only counted. What is not known is left out.
  const mark = { action: "mark", year: 2026, event: "opened", source: "robin@example.com" };
  assert.equal(yearReviewRequest(mark).source, null);
});

test("the page and the app call each other by the same names", needs(PAGE, APP), () => {
  const app = readdirSync(here(APP)).map((file) => read(APP + file)).join("\n");
  assert.deepEqual(bridgeNames(app), bridgeNames(read(`${PAGE}api/app-bridge.ts`)));
});

test("the clients read a status that the database gives", needs(PAGE, APP), () => {
  const sql = read("../supabase/migrations/20261231100000_year_in_review.sql");
  const [, body] = sql.split("function public.year_review_status_v1");
  const fields = [
    ...wordsAfter(read(`${APP}year_review_status.dart`), "=> switch (json) {", "=>"),
    "isCompleted",
  ];
  assert.deepEqual([...fields].sort(), ["isCompleted", "isOnHome", "isOpened", "year"]);
  for (const field of fields) assert(body.includes(`'${field}'`), `${field} is not in the status`);
});
