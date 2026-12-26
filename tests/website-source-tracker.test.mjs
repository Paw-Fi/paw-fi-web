// The creators' source pages read the whole table, 39,900 rows in 40 requests one
// after the other, and then used the rows of two weeks or of one source.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";

import { createClient } from "@supabase/supabase-js";
import * as dateFns from "date-fns";
import ts from "typescript";

import * as creatorDays from "../src/lib/creator-date-range.ts";

const SOURCES = [
  "direct",
  "google.com",
  "tiktok",
  'Jane, "the" (saver).x',
  "back\\slash",
  "name:with:colon",
  "日本語 & ümläut",
  "a+b%20c",
];
const WEEK = { start: "2026-10-26", end: "2026-11-01" };
const WEEK_BEFORE = { start: "2026-10-19", end: "2026-10-25" };

const timezone = process.env.TZ;
afterEach(() => {
  if (timezone === undefined) delete process.env.TZ;
  else process.env.TZ = timezone;
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const time = (value) => new Date(value).toISOString().replace("Z", "+00:00");

/** Sessions of ten weeks around the end of summer time, 90 a day. */
function createRows() {
  const rows = [];
  const add = (createdAt, sources) => {
    const n = rows.length;
    rows.push({
      id: `id-${String((n * 7919) % 100003).padStart(6, "0")}`,
      ...sources,
      created_at: createdAt,
      updated_at: time(Date.parse(createdAt) + ((n * 37) % 900) * 1000),
      page_view_count: 1 + (n % 3),
      download_click_count: n % 17 ? 0 : 1,
      downloaded: n % 17 === 0,
      clicked_platforms: n % 17 ? [] : ["ios"],
      ios_clicked_at: null,
      android_clicked_at: null,
    });
  };
  const start = Date.parse("2026-09-07T00:00:00Z");
  for (let n = 0; n < 70 * 90; n++) {
    const first = SOURCES[(n * 5) % 11] ?? "direct";
    const last = n % 9 ? first : SOURCES[n % SOURCES.length];
    // As the tracking stores it: `source` stays empty for direct visits.
    const source = [first, last].find((name) => name !== "direct") ?? null;
    add(time(start + n * 16 * 60 * 1000), {
      source: n % 13 ? source : "",
      first_source: first,
      last_source: last,
    });
  }
  // No source at all, and the last moment before midnight and midnight itself.
  for (const empty of [null, ""]) {
    add("2026-10-28T12:00:00+00:00", {
      source: empty,
      first_source: empty,
      last_source: null,
    });
  }
  for (let hour = 0; hour < 24; hour++) {
    const at = `T${String(hour).padStart(2, "0")}`;
    for (const day of ["2026-10-18", "2026-10-25", "2026-11-01"]) {
      const sources = { source: "tiktok", first_source: "x", last_source: "y" };
      add(`${day}${at}:59:59.999999+00:00`, sources);
      add(`${day}${at}:00:00+00:00`, sources);
    }
  }
  return rows;
}

const rows = createRows();
const byCreation = [...rows].sort(
  (a, b) =>
    Date.parse(a.created_at) - Date.parse(b.created_at) ||
    (a.id < b.id ? -1 : 1),
);
const sourceOf = (row) =>
  row.source || row.last_source || row.first_source || "direct";
const ids = (list) => list.map(({ id }) => id);
const latestFirst = (list) =>
  [...list].sort((a, b) =>
    a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0,
  );

function localDay(value) {
  const { year, month, day } = Object.fromEntries(
    new Intl.DateTimeFormat("en", {
      timeZone: process.env.TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(new Date(value))
      .map((part) => [part.type, part.value]),
  );
  return `${year}-${month}-${day}`;
}
const onDays = (...ranges) =>
  rows.filter((row) => {
    const day = localDay(row.created_at);
    return ranges.some(({ start, end }) => day >= start && day <= end);
  });

/** Splits "a,and(b,c)" at its outer commas, as PostgREST reads it. */
function conditions(text) {
  const found = [""];
  let depth = 0;
  let isQuoted = false;
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (isQuoted && character === "\\") {
      found[found.length - 1] += character + text[++i];
      continue;
    }
    if (character === '"') isQuoted = !isQuoted;
    if (!isQuoted && character === "(") depth++;
    if (!isQuoted && character === ")") depth--;
    if (!isQuoted && character === "," && depth === 0) found.push("");
    else found[found.length - 1] += character;
  }
  assert.equal(depth, 0, text);
  assert.equal(isQuoted, false, text);
  return found;
}

function unquoted(text) {
  if (!text.startsWith('"')) return text;
  let value = "";
  for (let i = 1; i < text.length - 1; i++) {
    value += text[i] === "\\" ? text[++i] : text[i];
  }
  return value;
}

/** One PostgREST condition as a check of a row. */
function check(condition) {
  for (const [name, method] of [
    ["or", "some"],
    ["and", "every"],
  ]) {
    if (condition.startsWith(`${name}(`)) {
      const checks = conditions(condition.slice(name.length + 1, -1)).map(
        check,
      );
      return (row) => checks[method]((isTrue) => isTrue(row));
    }
  }
  const [column, operator] = condition.split(".", 2);
  assert.ok(column in rows[0], `no column ${column}`);
  const text = unquoted(condition.slice(column.length + operator.length + 2));
  if (operator === "is" && text === "null")
    return (row) => row[column] === null;
  if (operator === "eq") return (row) => row[column] === text;
  const limit = Date.parse(text);
  assert.ok(!Number.isNaN(limit), condition);
  if (operator === "gte") return (row) => Date.parse(row[column]) >= limit;
  if (operator === "lt") return (row) => Date.parse(row[column]) < limit;
  throw new Error(`unknown operator ${operator}`);
}

/** The real client with a small stand-in for the server behind it. */
function createDatabase() {
  const database = { requests: [], active: 0, mostAtOnce: 0, failOnPage: null };
  const answer = (url, headers) => {
    const { searchParams } = new URL(url);
    const offset = Number(searchParams.get("offset"));
    const limit = Math.min(1000, Number(searchParams.get("limit")));
    if (database.failOnPage === offset / limit) {
      return Response.json({ message: "server is down" }, { status: 500 });
    }
    assert.equal(searchParams.get("order"), "created_at.asc,id.asc");
    const wanted = byCreation.filter(check(`or${searchParams.get("or")}`));
    const page = wanted.slice(offset, offset + limit);
    const total = /count=exact/.test(headers.get("prefer") ?? "")
      ? wanted.length
      : "*";
    return Response.json(page, {
      headers: {
        "content-range": `${offset}-${offset + page.length - 1}/${total}`,
      },
    });
  };
  database.client = createClient("https://example.supabase.co", "key", {
    auth: { persistSession: false },
    global: {
      fetch: async (url, { headers, signal }) => {
        database.requests.push(new URL(url).searchParams.get("offset"));
        database.active++;
        database.mostAtOnce = Math.max(database.mostAtOnce, database.active);
        try {
          const response = answer(url, new Headers(headers));
          // The longer the page, the longer it takes; an error comes at once.
          if (response.ok) {
            await pause((await response.clone().json()).length / 25);
          }
          signal?.throwIfAborted();
          return response;
        } finally {
          database.active--;
        }
      },
    },
  });
  return database;
}

/** Runs a hook like React: again after every change, its effects afterwards. */
function mount(database, name) {
  const cells = [];
  let next = 0;
  let isChanged = false;
  let effects = [];
  const react = {
    useState(initial) {
      const cell = (cells[next++] ??= { value: initial });
      const set = (value) => {
        isChanged ||= !Object.is(cell.value, value);
        cell.value = value;
      };
      return [cell.value, set];
    },
    useEffect(run, needs) {
      const cell = (cells[next++] ??= {});
      if (cell.needs?.every((need, i) => Object.is(need, needs[i]))) return;
      cell.needs = needs;
      effects.push(() => {
        cell.stop?.();
        cell.stop = run();
      });
    },
  };
  const modules = {
    react,
    "date-fns": dateFns,
    "@/lib/creator-date-range": creatorDays,
    "@/lib/supabase": { supabase: database.client },
  };
  const { outputText } = ts.transpileModule(
    readFileSync(
      new URL(
        "../src/hooks/use-download-attribution-sessions.ts",
        import.meta.url,
      ),
      "utf8",
    ),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: 99 } },
  );
  const exports = {};
  new Function("require", "exports", outputText)(
    (id) => modules[id] ?? assert.fail(`unexpected import ${id}`),
    exports,
  );

  let shown;
  let given;
  const render = () => {
    do {
      do {
        next = 0;
        isChanged = false;
        shown = exports[name](...given);
      } while (isChanged);
      const run = effects;
      effects = [];
      for (const effect of run) effect();
    } while (isChanged);
    return shown;
  };
  return {
    show(...values) {
      given = values;
      return render();
    },
    async loaded() {
      for (let tries = 0; tries < 2000; tries++) {
        await pause(5);
        if (!render().isLoading) return shown;
      }
      return assert.fail("still loading");
    },
  };
}

test("the overview gets every session of its days in the browser's time zone", async () => {
  for (const zone of [
    "UTC",
    "Europe/Dublin",
    "America/New_York",
    "Asia/Tokyo",
    "Pacific/Auckland",
    "Africa/Cairo",
  ]) {
    process.env.TZ = zone;
    const database = createDatabase();
    const page = mount(database, "useDownloadAttributionSessionsOnDays");
    assert.deepEqual(page.show([WEEK, WEEK_BEFORE]), {
      rows: [],
      isLoading: true,
      error: null,
    });
    const { rows: shown, isLoading } = await page.loaded();
    const wanted = latestFirst(onDays(WEEK, WEEK_BEFORE));
    assert.ok(wanted.length > 1000, String(wanted.length));
    assert.deepEqual(ids(shown), ids(wanted), zone);
    assert.equal(isLoading, false);
    assert.deepEqual(database.requests, ["0", "1000"]);
  }
});

test("two periods far apart do not load the time between them", async () => {
  process.env.TZ = "Europe/Dublin";
  const database = createDatabase();
  const page = mount(database, "useDownloadAttributionSessionsOnDays");
  const september = { start: "2026-09-10", end: "2026-09-12" };
  page.show([WEEK, september]);
  const { rows: shown } = await page.loaded();
  assert.deepEqual(ids(shown), ids(latestFirst(onDays(WEEK, september))));
});

test("a source page gets all sessions of its source, whatever its name", async () => {
  assert.ok(rows.some((row) => !row.source && !row.first_source));
  for (const source of [...SOURCES, "x", "y"]) {
    const page = mount(
      createDatabase(),
      "useDownloadAttributionSessionsOfSource",
    );
    page.show(source);
    const { rows: shown } = await page.loaded();
    // The page itself keeps the rows that count for the source.
    assert.deepEqual(
      ids(shown.filter((row) => sourceOf(row) === source)),
      ids(latestFirst(rows.filter((row) => sourceOf(row) === source))),
      source,
    );
  }
});

test("pages load side by side, four at a time, each once", async () => {
  process.env.TZ = "UTC";
  const database = createDatabase();
  const page = mount(database, "useDownloadAttributionSessionsOnDays");
  page.show([{ start: "2026-09-01", end: "2026-12-31" }]);
  const { rows: shown } = await page.loaded();
  assert.equal(shown.length, rows.length);
  assert.equal(new Set(ids(shown)).size, rows.length);
  assert.deepEqual(
    database.requests.sort(),
    Array.from({ length: 7 }, (_, index) => String(index * 1000)),
  );
  assert.equal(database.mostAtOnce, 4);
});

test("a period inside the loaded days asks nothing, another one shows no wrong numbers meanwhile", async () => {
  process.env.TZ = "Europe/Dublin";
  const database = createDatabase();
  const page = mount(database, "useDownloadAttributionSessionsOnDays");
  page.show([WEEK, WEEK_BEFORE]);
  const { rows: loaded } = await page.loaded();
  const before = database.requests.length;

  const day = { start: "2026-11-01", end: "2026-11-01" };
  const dayBefore = { start: "2026-10-31", end: "2026-10-31" };
  const inside = page.show([day, dayBefore]);
  assert.equal(inside.rows, loaded);
  assert.equal(inside.isLoading, false);
  assert.equal(database.requests.length, before);

  const month = { start: "2026-10-04", end: "2026-11-01" };
  const monthBefore = { start: "2026-09-05", end: "2026-10-03" };
  assert.deepEqual(page.show([month, monthBefore]), {
    rows: [],
    isLoading: true,
    error: null,
  });
  // Another choice while it loads: only the last one counts.
  await pause(5);
  const others = [
    { start: "2026-08-20", end: "2026-09-08" },
    { start: "2026-11-02", end: "2026-11-05" },
  ];
  page.show(others);
  await page.loaded();
  await pause(200);
  const { rows: shown, isLoading, error } = page.show(others);
  assert.deepEqual([isLoading, error], [false, null]);
  assert.deepEqual(ids(shown), ids(latestFirst(onDays(...others))));
});

test("refresh keeps the rows until the new ones are there; an error shows no partial numbers", async () => {
  process.env.TZ = "Europe/Dublin";
  const database = createDatabase();
  const page = mount(database, "useDownloadAttributionSessionsOnDays");
  page.show([WEEK, WEEK_BEFORE], 0);
  const { rows: loaded } = await page.loaded();

  const refreshing = page.show([WEEK, WEEK_BEFORE], 1);
  assert.equal(refreshing.rows, loaded);
  assert.equal(refreshing.isLoading, true);
  assert.deepEqual(ids((await page.loaded()).rows), ids(loaded));

  database.failOnPage = 1;
  page.show([WEEK, WEEK_BEFORE], 2);
  assert.deepEqual(await page.loaded(), {
    rows: [],
    isLoading: false,
    error: "Unable to load source tracker data",
  });

  database.failOnPage = null;
  page.show([WEEK, WEEK_BEFORE], 3);
  const again = await page.loaded();
  assert.equal(again.error, null);
  assert.deepEqual(ids(again.rows), ids(loaded));

  // Seven pages: the first, four side by side, and no more once one failed.
  database.failOnPage = 1;
  database.requests = [];
  page.show([{ start: "2026-09-01", end: "2026-12-31" }], 3);
  assert.equal((await page.loaded()).rows.length, 0);
  await pause(200);
  assert.equal(database.requests.length, 5);
});
