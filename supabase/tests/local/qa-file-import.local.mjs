import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { crc32 } from "node:zlib";
import { anonKey, api } from "./actors.mjs";
import { actor, call, grantPlus, literal, ok, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Background file import, end to end: the Mobile wizard's job path
// (lib/features/import/data/file_import_jobs.dart) against real Storage,
// PostgreSQL and Edge Functions, processed by the real Dart worker
// (moneko-mobile/server/file_import/worker.dart, its production HTTP entry
// point). POST /tick stands in for the pg_cron schedule, and the two Vault
// entries stand in for the operator's worker configuration. Persisted rows are
// read back by SQL. PDF statements need the AI analyzer (no provider
// credentials exist locally) and are not covered here.
//
// Endpoints: "save-transactions-batch" (worker lease path), "file-import-maintenance",
// "save-wallet", "list-wallets", "households-create-invite", "households-accept-invite".

const mobile = realpathSync(fileURLToPath(new URL("../../../../moneko-mobile/", import.meta.url)));
const workerPort = Number(api.port) + 11;
const workerSecret = randomBytes(24).toString("hex");
let worker;
let workerLog = "";

// The worker reads PostgREST and Storage with the service role. The disposable
// stack signs its legacy keys with the CLI's documented local JWT secret;
// verify that on the anon key before signing the service key the same way.
function localServiceRoleKey() {
  const [header, payload, signature] = anonKey.split(".");
  const secret = "super-secret-jwt-token-with-at-least-32-characters-long";
  const sign = (text) => createHmac("sha256", secret).update(text).digest("base64url");
  assert.equal(JSON.parse(Buffer.from(header, "base64url")).alg, "HS256", "legacy HS256 anon key expected");
  assert.equal(signature, sign(`${header}.${payload}`), "the disposable stack must use the CLI's local JWT secret");
  const claims = { ...JSON.parse(Buffer.from(payload, "base64url")), role: "service_role" };
  const body = `${Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")}.${
    Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
  return `${body}.${sign(body)}`;
}

function dartBinary() {
  const found = process.env.PATH.split(delimiter).map((directory) => join(directory, "dart")).find(existsSync);
  assert(found, "Dart (Flutter SDK) is required on PATH to run the import worker");
  const sdk = join(dirname(realpathSync(found)), "cache", "dart-sdk", "bin", "dart");
  return existsSync(sdk) ? sdk : found;
}

async function tick() {
  const response = await fetch(`http://127.0.0.1:${workerPort}/tick`, {
    method: "POST", headers: { authorization: `Bearer ${workerSecret}` }, signal: AbortSignal.timeout(280_000),
  });
  await response.arrayBuffer();
  assert.equal(response.status, 204, `worker tick failed: ${workerLog.slice(-2000)}`);
}

before(async () => {
  await sql(`select vault.create_secret('https://file-import-worker.invalid', 'file_import_worker_url')
      where not exists (select from vault.secrets where name = 'file_import_worker_url');
    select vault.create_secret(${literal(workerSecret)}, 'file_import_worker_secret')
      where not exists (select from vault.secrets where name = 'file_import_worker_secret');`);
  worker = spawn(dartBinary(), [
    `--packages=${join(mobile, ".dart_tool", "package_config.json")}`, join(mobile, "server", "file_import", "worker.dart"),
  ], {
    cwd: mobile,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      PORT: String(workerPort), SUPABASE_URL: api.origin, SUPABASE_SERVICE_ROLE_KEY: localServiceRoleKey(),
      INTERNAL_SERVICE_SECRET: process.env.MONEKO_LOCAL_INTERNAL_SECRET, FILE_IMPORT_WORKER_SECRET: workerSecret,
    },
  });
  for (const stream of [worker.stdout, worker.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk) => { workerLog = (workerLog + chunk).slice(-20_000); });
  }
  const deadline = Date.now() + 120_000;
  for (;;) {
    assert.equal(worker.exitCode, null, `worker exited: ${workerLog}`);
    try {
      const probe = await fetch(`http://127.0.0.1:${workerPort}/tick`, { method: "POST" });
      assert.equal(probe.status, 403, "an unauthenticated tick is refused");
      return;
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      assert(Date.now() < deadline, `worker did not start: ${workerLog}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    }
  }
});

after(() => worker?.kill());

// What file_import_jobs.dart sends: the device's local day, zone and offset.
const settings = (overrides = {}) => ({
  p_name: "statement.csv", p_format: "csv", p_household: null, p_portfolio: false, p_account: null,
  p_account_currency: null, p_currency: "KRW", p_language: "ko-KR", p_date: "2026-12-16",
  p_timezone: "Asia/Seoul", p_offset: 540, p_skip: true, ...overrides,
});
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function begin(user, bytes, overrides = {}, byteCount = bytes.length) {
  const { data, error } = await user.client.rpc("begin_file_import", {
    ...settings(overrides), p_hash: sha256(bytes), p_bytes: byteCount,
  });
  if (error) return { error };
  assert.equal(data.length, 1);
  return { id: data[0].job_id, status: data[0].job_status };
}

const accept = async (user, id) => {
  const { data, error } = await user.client.rpc("accept_file_import", { p_id: id });
  return error ? { error } : data;
};
const sourcePath = (user, id) => `${user.id}/${id}/source`;
const upload = (user, path, bytes) => user.client.storage.from("file-imports")
  .upload(path, bytes, { contentType: "application/octet-stream", upsert: false });

// The Mobile simple-upload path (files up to 6 MiB): begin, upload, accept.
async function submit(user, bytes, overrides) {
  const job = await begin(user, bytes, overrides);
  assert.ifError(job.error);
  assert.equal(job.status, "uploading");
  assert.ifError((await upload(user, sourcePath(user, job.id), bytes)).error);
  assert.equal(await accept(user, job.id), "queued");
  return job.id;
}

const jobRow = async (id) => (await sqlJson(`select status, total, processed, imported, skipped, error_message,
  retryable, generation from public.file_import_jobs where id = ${literal(id)}`))[0];

// Ticks until the job is final. A retry's backoff delay is skipped by making
// the job available now (stands in for time passing).
async function finish(id, maxTicks = 12) {
  for (let attempt = 0; attempt < maxTicks; attempt++) {
    const job = await jobRow(id);
    if (job.status === "completed" || job.status === "failed") return job;
    await sql(`update public.file_import_jobs set available_at = now() where id = ${literal(id)} and available_at > now()`);
    await tick();
  }
  assert.fail(`import ${id} did not finish: ${JSON.stringify(await jobRow(id))} ${workerLog.slice(-2000)}`);
}

const stored = (where) => sqlJson(`select type, amount_cents::bigint as cents, currency, date::text as date, raw_text,
  merchant, account_id, household_id, import_request_key from public.expenses where deleted_at is null and ${where}
  order by date, amount_cents, raw_text collate "C", merchant collate "C"`);
const ofJob = (id) => `import_request_key like ${literal(`file-import-v1:${id}:%`)}`;
const receipts = async (id) => Number(await sql(`select count(*) from public.file_import_row_receipts where job_id = ${literal(id)}`));
const row = (type, cents, currency, date, text, extra = {}) => ({
  type, cents, currency, date, raw_text: text, merchant: text, account_id: null, household_id: null, ...extra,
});
const withoutKeys = (rows) => rows.map(({ import_request_key, ...rest }) => rest);
const csv = (lines) => Buffer.from(`${lines.join("\n")}\n`, "utf8");

test("integration: background imports of Korean, German, Philippine and Chinese statements store exactly their rows and report truthful counts", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const korean = csv([
    "날짜,금액,설명,카테고리,통화,유형",
    "2026. 12. 16.,\"4,500\",스타벅스 강남점,,KRW,지출",
    "2026. 12. 16.,\"4,500\",GS25 편의점,,KRW,지출",
    "",
    "2026. 12. 15.,\"3,200,000\",12월 급여,,KRW,소득",
    "2026. 12. 14.,\"1,400\",지하철,,KRW,지출",
  ]);
  const german = csv([
    "Datum;Beschreibung;Betrag;Währung",
    "16.12.2026;Rewe Markt;-1.234,56;EUR",
    "15.12.2026;Gehalt Dezember;2.500,00;EUR",
    "14.12.2026;Café Müller;-4,50;EUR",
  ]);
  const philippine = csv([
    "Date,Description,Debit,Credit,Currency",
    "16/12/2026,Jollibee Makati,\"1,250.00\",,PHP",
    "03/12/2026,Salary December,,\"45,000.00\",PHP",
    "05/12/2026,Grab ride,320.50,,PHP",
  ]);
  // Two different shops, same day and amount, named only in Chinese.
  const chinese = xlsx([
    ["日期", "商户", "金额", "币种", "类型"],
    ["2026-12-16", "星巴克", "180.00", "PHP", "支出"],
    ["2026-12-16", "全家便利店", "180.00", "PHP", "支出"],
    ["2026-12-15", "工资", "50,000.00", "PHP", "收入"],
  ]);
  const jobs = {
    korean: await submit(owner, korean),
    german: await submit(owner, german, { p_currency: "EUR", p_language: "de-DE", p_timezone: "Europe/Berlin", p_offset: 60 }),
    philippine: await submit(owner, philippine, { p_currency: "PHP", p_language: "en-PH", p_timezone: "Asia/Manila", p_offset: 480 }),
    chinese: await submit(owner, chinese, { p_name: "账单.xlsx", p_format: "xlsx", p_currency: "PHP", p_language: "zh-CN" }),
  };
  const expected = {
    korean: [
      row("expense", 140_000, "KRW", "2026-12-14", "지하철"),
      row("income", 320_000_000, "KRW", "2026-12-15", "12월 급여"),
      row("expense", 450_000, "KRW", "2026-12-16", "GS25 편의점"),
      row("expense", 450_000, "KRW", "2026-12-16", "스타벅스 강남점"),
    ],
    german: [
      row("expense", 450, "EUR", "2026-12-14", "Café Müller"),
      row("income", 250_000, "EUR", "2026-12-15", "Gehalt Dezember"),
      row("expense", 123_456, "EUR", "2026-12-16", "Rewe Markt"),
    ],
    philippine: [
      row("income", 4_500_000, "PHP", "2026-12-03", "Salary December"),
      row("expense", 32_050, "PHP", "2026-12-05", "Grab ride"),
      row("expense", 125_000, "PHP", "2026-12-16", "Jollibee Makati"),
    ],
    // A merchant-only sheet has no description: raw_text stays empty.
    chinese: [
      row("income", 5_000_000, "PHP", "2026-12-15", "", { merchant: "工资" }),
      row("expense", 18_000, "PHP", "2026-12-16", "", { merchant: "全家便利店" }),
      row("expense", 18_000, "PHP", "2026-12-16", "", { merchant: "星巴克" }),
    ],
  };
  for (const [name, id] of Object.entries(jobs)) {
    const job = await finish(id);
    const rows = await stored(`user_id = ${literal(owner.id)} and ${ofJob(id)}`);
    assert.deepEqual(withoutKeys(rows), expected[name], name);
    assert.deepEqual(job, {
      status: "completed", total: rows.length, processed: rows.length, imported: rows.length, skipped: 0,
      error_message: null, retryable: false, generation: 1,
    }, name);
    assert.equal(await receipts(id), rows.length, `${name}: one receipt per stored row`);
  }
  // Nothing else was written for this user.
  assert.equal((await stored(`user_id = ${literal(owner.id)}`)).length, 13);
  // The user's history (the query file_import_jobs.dart polls) shows the same
  // counts the notification reports.
  const history = unwrap(await owner.client.from("file_import_jobs")
    .select("id,file_name,status,total,processed,imported,skipped,error_message,retryable,files_removed,fingerprint,format")
    .eq("user_id", owner.id).order("created_at", { ascending: false }).limit(40));
  assert.equal(history.length, 4);
  assert(history.every((job) => job.status === "completed" && job.files_removed === false));
  const events = await sqlJson(`select payload->>'job_id' as job, payload->>'status' as status,
    (payload->>'imported')::int as imported, (payload->>'skipped')::int as skipped from public.notification_events
    where user_id = ${literal(owner.id)} and event_type::text = 'file_import_status' order by created_at`);
  for (const job of history) {
    assert.deepEqual(events.filter((event) => event.job === job.id).map(({ status }) => status), ["processing", "completed"]);
    const done = events.find((event) => event.job === job.id && event.status === "completed");
    assert.deepEqual([done.imported, done.skipped], [job.imported, job.skipped]);
  }
});

test("regression: re-importing skips only rows already stored; a different shop with the same day and amount is imported", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const first = csv([
    "날짜,금액,설명,통화,유형",
    "2026. 12. 16.,\"4,500\",스타벅스 강남점,KRW,지출",
    "2026. 12. 14.,\"1,400\",지하철,KRW,지출",
  ]);
  const firstJob = await submit(owner, first);
  assert.equal((await finish(firstJob)).imported, 2);

  // The same file again (another tap, another device): the finished job is
  // returned and nothing is uploaded or saved again.
  const again = await begin(owner, first);
  assert.deepEqual(again, { id: firstJob, status: "completed" });

  // The next statement overlaps the first. 이디야커피 shares the day and amount
  // of 스타벅스 강남점 but is another purchase.
  const next = csv([
    "날짜,금액,설명,통화,유형",
    "2026. 12. 16.,\"4,500\",스타벅스 강남점,KRW,지출",
    "2026. 12. 16.,\"4,500\",이디야커피,KRW,지출",
    "2026. 12. 14.,\"1,400\",지하철,KRW,지출",
    "2026. 12. 17.,\"12,000\",교보문고,KRW,지출",
  ]);
  const nextJob = await submit(owner, next);
  const job = await finish(nextJob);
  assert.deepEqual(withoutKeys(await stored(`user_id = ${literal(owner.id)} and ${ofJob(nextJob)}`)), [
    row("expense", 450_000, "KRW", "2026-12-16", "이디야커피"),
    row("expense", 1_200_000, "KRW", "2026-12-17", "교보문고"),
  ]);
  assert.equal((await stored(`user_id = ${literal(owner.id)}`)).length, 4);
  // Every row is sent; the server skips the two stored ones.
  assert.deepEqual([job.status, job.total, job.imported, job.skipped], ["completed", 4, 2, 2]);
  assert.equal(job.imported + job.skipped, 4, "every row of the file is counted once");
});

test("regression: identical rows in one file are separate transactions; only rows already stored are skipped, once each", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const ride = "2026. 12. 16.,\"1,400\",지하철,KRW,지출";
  const first = await submit(owner, csv(["날짜,금액,설명,통화,유형", ride, ride]));
  const firstJob = await finish(first);
  assert.deepEqual([firstJob.status, firstJob.imported, firstJob.skipped], ["completed", 2, 0], "both rides are imported");
  // The next export repeats both stored rides and adds a third that day.
  const next = await submit(owner, csv(["날짜,금액,설명,통화,유형", ride, ride, ride, "2026. 12. 17.,\"1,400\",지하철,KRW,지출"]));
  const nextJob = await finish(next);
  assert.deepEqual([nextJob.status, nextJob.imported, nextJob.skipped], ["completed", 2, 2]);
  assert.deepEqual((await stored(`user_id = ${literal(owner.id)}`)).map(({ date, cents }) => [date, cents]), [
    ["2026-12-16", 140_000], ["2026-12-16", 140_000], ["2026-12-16", 140_000], ["2026-12-17", 140_000],
  ]);
});

// Desktop's import request (moneko-desktop src/features/import/api/import-api.ts
// buildImportBatchBody): one durable batch, stable per-row keys, and the
// server deciding which rows are already stored.
const desktopBatch = (user, batchId, rows) => call(user, "save-transactions-batch", {
  userId: user.id,
  manualImportMode: true,
  skipSemanticDuplicates: true,
  transactions: rows.map(([description, amount], index) => ({
    type: "expense", amount, category: "uncategorized", currency: "EUR", date: "2026-12-16",
    description, merchant: description, accountId: null,
    clientRecordId: `${batchId}-${index}`,
    clientMutationId: `desktop:${batchId}-${index}`,
    idempotencyKey: `desktop:${batchId}-${index}`,
  })),
});
const outcomes = (reply) => reply.body.results
  .map(({ index, success, duplicate, duplicateKind }) => [index, success ? "saved" : duplicate ? duplicateKind : "failed"])
  .sort(([a], [b]) => a - b).map(([, outcome]) => outcome);

test("regression: Desktop's import keeps identical rows of one statement and adds no duplicate from an overlapping one", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const rides = () => sqlJson(`select raw_text, count(*)::int as count from public.expenses
    where user_id = ${literal(owner.id)} and deleted_at is null group by raw_text order by raw_text`);
  const first = await desktopBatch(owner, randomUUID(), [["Synthetic U-Bahn", 3.2], ["Synthetic U-Bahn", 3.2], ["Synthetic Mittag", 9.5]]);
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(outcomes(first), ["saved", "saved", "saved"], "two identical rides are two rides");
  const overlapping = [["Synthetic U-Bahn", 3.2], ["Synthetic U-Bahn", 3.2], ["Synthetic U-Bahn", 3.2],
    ["Synthetic Mittag", 9.5], ["Synthetic Abend", 14]];
  const batchId = randomUUID();
  const next = await desktopBatch(owner, batchId, overlapping);
  assert.deepEqual(outcomes(next), ["semantic", "semantic", "saved", "semantic", "saved"]);
  const expected = [
    { raw_text: "Synthetic Abend", count: 1 }, { raw_text: "Synthetic Mittag", count: 1 }, { raw_text: "Synthetic U-Bahn", count: 3 },
  ];
  assert.deepEqual(await rides(), expected);
  // The same request again (its reply was lost): nothing more is stored.
  const resent = await desktopBatch(owner, batchId, overlapping);
  assert.deepEqual(outcomes(resent), ["semantic", "semantic", "request", "semantic", "request"]);
  assert.deepEqual(await rides(), expected);
});

// Same steps as shared/category-colors.ts normalizePreferenceMatchKey.
const matchKey = (text) => Array.from(text.normalize("NFKC").toLowerCase().trim()
  .replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s{2,}/g, " ").trim()).slice(0, 80).join("");

test("regression: an overlapping statement adds no duplicate when the server files stored rows under the user's preferred category", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const bakery = "Synthetic Bäckerei Ölmühle";
  await sql(`insert into public.user_category_preferences (user_id, transaction_type, match_key, category_name, is_user_confirmed)
    values (${literal(owner.id)}, 'expense', ${literal(matchKey(bakery))}, 'groceries', true)`);
  const line = `14.12.2026;${bakery};-4,50;EUR`;
  const first = await finish(await submit(owner, csv(["Datum;Beschreibung;Betrag;Währung", line]),
    { p_currency: "EUR", p_language: "de-DE", p_timezone: "Europe/Berlin", p_offset: 60 }));
  assert.equal(first.imported, 1);
  const next = await finish(await submit(owner, csv(["Datum;Beschreibung;Betrag;Währung", line,
    "15.12.2026;Synthetic Kiosk;-2,00;EUR"]), { p_currency: "EUR", p_language: "de-DE", p_timezone: "Europe/Berlin", p_offset: 60 }));
  assert.deepEqual([next.imported, next.skipped], [1, 1]);
  const rows = await sqlJson(`select raw_text, category from public.expenses where user_id = ${literal(owner.id)}
    and deleted_at is null order by date`);
  assert.deepEqual(rows.map(({ raw_text }) => raw_text), [bakery, "Synthetic Kiosk"], "the bakery is stored once");
  assert.equal(rows[0].category, "groceries", "the server filed the stored row under the user's choice");
});

test("regression: identical rows at a 50-row group boundary are counted per occurrence across the whole file", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const ride = "2026-12-16,Synthetic subway,-1.40,EUR";
  assert.equal((await finish(await submit(owner, csv(["Date,Description,Amount,Currency", ride]),
    { p_currency: "EUR" }))).imported, 1);
  // 49 other purchases, then three rides: rows 49, 50 and 51 of the plan.
  const lines = ["Date,Description,Amount,Currency"];
  const shops = ["Aldi", "Bakery", "Cinema", "Deli", "Edeka", "Florist", "Garage", "Hardware", "Ikea", "Juice bar",
    "Kiosk", "Laundry", "Market", "Newsagent", "Optician", "Pharmacy", "Quick lunch", "Rewe", "Shoe repair", "Tailor",
    "Udon bar", "Vet", "Wine shop", "Xerox copy", "Yoga studio", "Zoo shop"];
  for (let index = 0; index < 49; index++) {
    const cents = 500 + ((index * 7919) % 15_000);
    lines.push(`2026-11-${String(1 + ((index * 11) % 30)).padStart(2, "0")},${shops[index % shops.length]} ${
      ["Mitte", "Kreuzberg"][Math.floor(index / shops.length)]},-${(cents / 100).toFixed(2)},EUR`);
  }
  lines.push(ride, ride, ride);
  const job = await finish(await submit(owner, csv(lines), { p_currency: "EUR" }));
  assert.deepEqual([job.status, job.total, job.imported, job.skipped], ["completed", 52, 51, 1]);
  assert.equal(Number(await sql(`select count(*) from public.expenses where user_id = ${literal(owner.id)}
    and raw_text = 'Synthetic subway' and deleted_at is null`)), 3, "one stored ride plus two new ones");
});

test("regression: a retry after a partial write stores the identical row the first attempt missed, once", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const ride = "2026. 12. 16.,\"1,400\",지하철,KRW,지출";
  const id = await submit(owner, csv(["날짜,금액,설명,통화,유형", ride, ride]));
  assert.equal((await finish(id)).imported, 2);
  // Only the first ride's write had committed when the worker stopped.
  await sql(`delete from public.file_import_row_receipts where job_id = ${literal(id)} and row_index = 1;
    delete from public.expenses where import_request_key = ${literal(`file-import-v1:${id}:1`)};
    update public.file_import_jobs set status = 'failed', retryable = true, processed = 0, imported = 0, skipped = 0,
      lease = null, lease_until = null, finished_at = now() where id = ${literal(id)};`);
  assert.ifError((await owner.client.rpc("retry_file_import", { p_id: id })).error);
  const retried = await finish(id);
  assert.deepEqual([retried.status, retried.imported, retried.skipped], ["completed", 2, 0]);
  assert.equal((await stored(`user_id = ${literal(owner.id)}`)).length, 2);
  assert.equal(await receipts(id), 2);
});

test("regression: a bare dollar sign takes the chosen CAD wallet's currency; with a EUR import it is held for review", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic chequing", currency: "CAD", openingBalanceCents: 100_000 })).data.id;
  const statement = csv([
    "Date,Payee,Amount",
    "2026-12-16,Synthetic Loblaws,-$45.20",
    "2026-12-15,Synthetic US store,-US$ 10.00",
    "2026-12-14,Synthetic Toronto cafe,-C$ 7.50",
  ]);
  // The app's home currency is EUR; the user chose the CAD wallet.
  const id = await submit(owner, statement, {
    p_currency: "EUR", p_language: "en-CA", p_timezone: "America/Toronto", p_offset: -300,
    p_account: wallet, p_account_currency: "CAD",
  });
  assert.equal((await finish(id)).imported, 3);
  assert.deepEqual(withoutKeys(await stored(`user_id = ${literal(owner.id)}`)), [
    row("expense", 750, "CAD", "2026-12-14", "", { merchant: "Synthetic Toronto cafe", account_id: wallet }),
    row("expense", 1_000, "USD", "2026-12-15", "", { merchant: "Synthetic US store" }),
    row("expense", 4_520, "CAD", "2026-12-16", "", { merchant: "Synthetic Loblaws", account_id: wallet }),
  ]);
  const { data } = await ok(owner, "list-wallets", { currency: "CAD" });
  assert.equal(data.find((entry) => entry.id === wallet).current_balance_cents, 100_000 - 4_520 - 750);

  // Without a wallet, in a EUR import, "$" names no currency: nothing is saved as USD or EUR.
  const other = await actor();
  const held = await finish(await submit(other, statement, { p_currency: "EUR", p_language: "de-DE", p_timezone: "Europe/Berlin", p_offset: 60 }));
  assert.deepEqual([held.status, held.retryable, held.imported], ["failed", false, 0]);
  assert.match(held.error_message, /Some rows need review/);
  assert.deepEqual(await stored(`user_id = ${literal(other.id)}`), []);
});

test("regression: a wallet import binds only same-currency rows and moves the wallet balance by exactly those rows", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic Girokonto", currency: "EUR", openingBalanceCents: 100_000 })).data.id;
  const id = await submit(owner, csv([
    "Datum;Beschreibung;Betrag;Währung",
    "16.12.2026;Rewe Markt;-1.234,56;EUR",
    "15.12.2026;Gehalt Dezember;2.500,00;EUR",
    "14.12.2026;Café Müller;-4,50;EUR",
    "13.12.2026;Amazon US;-19,99;USD",
  ]), {
    p_currency: "EUR", p_language: "de-DE", p_timezone: "Europe/Berlin", p_offset: 60,
    p_account: wallet, p_account_currency: "EUR",
  });
  assert.equal((await finish(id)).imported, 4);
  assert.deepEqual(withoutKeys(await stored(`user_id = ${literal(owner.id)}`)), [
    row("expense", 1_999, "USD", "2026-12-13", "Amazon US"),
    row("expense", 450, "EUR", "2026-12-14", "Café Müller", { account_id: wallet }),
    row("income", 250_000, "EUR", "2026-12-15", "Gehalt Dezember", { account_id: wallet }),
    row("expense", 123_456, "EUR", "2026-12-16", "Rewe Markt", { account_id: wallet }),
  ]);
  const { data } = await ok(owner, "list-wallets", { currency: "EUR" });
  assert.equal(data.find((entry) => entry.id === wallet).current_balance_cents, 100_000 - 123_456 + 250_000 - 450);
});

test("regression: a Space import splits each expense per member, binds the Space wallet, and a member removed before processing writes nothing", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const stranger = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner, [member], { currency: "PHP" });
  const spaceWallet = (await ok(owner, "save-wallet", {
    name: "Synthetic Space wallet", currency: "PHP", openingBalanceCents: 1_000_000, householdId,
  })).data.id;
  const statement = csv([
    "Date,Description,Debit,Credit,Currency",
    "16/12/2026,Jollibee Makati,\"1,250.00\",,PHP",
    "03/12/2026,Salary December,,\"45,000.00\",PHP",
    "05/12/2026,Grab ride,320.50,,PHP",
  ]);
  const space = { p_currency: "PHP", p_household: householdId, p_account: spaceWallet, p_account_currency: "PHP" };
  assert.match((await begin(stranger, statement, space)).error.message, /Space access required/);

  const id = await submit(owner, statement, space);
  assert.equal((await finish(id)).imported, 3);
  const rows = await sqlJson(`select id, type, amount_cents::bigint as cents, account_id, household_id from public.expenses
    where ${ofJob(id)} and deleted_at is null order by date`);
  assert.deepEqual(rows.map(({ id: _, ...rest }) => rest), [
    { type: "income", cents: 4_500_000, account_id: spaceWallet, household_id: householdId },
    { type: "expense", cents: 32_050, account_id: spaceWallet, household_id: householdId },
    { type: "expense", cents: 125_000, account_id: spaceWallet, household_id: householdId },
  ]);
  for (const expense of rows.filter(({ type }) => type === "expense")) {
    const lines = await sqlJson(`select l.user_id, l.amount_cents::bigint as cents from public.expense_split_lines l
      join public.expense_split_groups g on g.id = l.split_group_id where g.expense_id = ${literal(expense.id)}`);
    assert.deepEqual(lines.map(({ user_id }) => user_id).sort(), [owner.id, member.id].sort());
    assert.equal(lines.reduce((sum, line) => sum + line.cents, 0), expense.cents);
    assert(lines.every((line) => Math.abs(line.cents - expense.cents / 2) <= 1), JSON.stringify(lines));
  }
  const { data } = await ok(owner, "list-wallets", { currency: "PHP", householdId });
  assert.equal(data.find((entry) => entry.id === spaceWallet).current_balance_cents, 1_000_000 - 125_000 - 32_050 + 4_500_000);
  assert.deepEqual(await stored(`user_id = ${literal(owner.id)} and household_id is null`), [], "nothing lands in Personal");

  // The member's own upload is accepted, then the member is removed before the
  // worker reaches it: the job fails for good and writes nothing.
  const memberFile = csv(["Date,Description,Amount,Currency", "10/12/2026,Synthetic member taxi,-250.00,PHP", "11/12/2026,Synthetic member lunch,-180.00,PHP"]);
  const memberJob = await submit(member, memberFile, { p_currency: "PHP", p_household: householdId });
  assert.deepEqual(unwrap(await owner.client.from("household_members").delete()
    .eq("household_id", householdId).eq("user_id", member.id).select("user_id")), [{ user_id: member.id }]);
  const failed = await finish(memberJob);
  assert.deepEqual([failed.status, failed.retryable, failed.imported], ["failed", false, 0]);
  assert.match(failed.error_message, /no longer have access to this Space/);
  assert.deepEqual(await stored(ofJob(memberJob)), []);
  assert.deepEqual(await stored(`user_id = ${literal(member.id)}`), []);
});

test("regression: files that need review, unreadable columns and mismatched uploads fail visibly and write nothing", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const review = await submit(owner, csv([
    "Date,Description,Amount,Currency",
    "2026-12-01,Synthetic valid one,-5.00,USD",
    "2026-12-02,Synthetic valid two,-6.00,USD",
    "2026-12-03,Synthetic valid three,-7.00,USD",
    "2026-12-04,Synthetic valid four,-8.00,USD",
    "2026-12-05,Synthetic broken amount,abc,USD",
  ]), { p_currency: "USD" });
  // A Korean bank export whose column names are bank wording, not app labels.
  const columns = await submit(owner, csv([
    "거래일자,적요,출금액,입금액,잔액",
    "2026.12.16,스타벅스,4500,,95500",
    "2026.12.15,급여,,3200000,100000",
  ]));
  // Amounts naming a currency that is not supported, or an unknown "$"
  // prefix: never replaced by the import currency.
  const marked = await submit(owner, csv([
    "Date,Description,Amount",
    "2026-12-08,Synthetic code,-12.00 XYZ",
    "2026-12-09,Synthetic prefix,-ZZ$ 5.00",
  ]), { p_currency: "USD" });
  const results = [await finish(review), await finish(columns), await finish(marked)];
  assert.deepEqual(results.map(({ status, retryable, total, imported }) => [status, retryable, total, imported]),
    [["failed", false, null, 0], ["failed", false, null, 0], ["failed", false, null, 0]]);
  assert.match(results[0].error_message, /Some rows need review.*No transactions were saved/);
  assert.match(results[1].error_message, /columns need review/);
  assert.match(results[2].error_message, /Some rows need review/);
  // A Chinese export stating RMB, with a Philippine peso default: stored as
  // CNY (it was read as MYR, Malaysian ringgit).
  const reader = await actor();
  const yuan = await finish(await submit(reader, csv([
    "日期,商户,金额,币种",
    "2026-12-16,星巴克,-35.00,RMB",
    "2026-12-15,全家便利店,-12.00,RMB",
  ]), { p_currency: "PHP", p_language: "zh-CN" }));
  assert.equal(yuan.imported, 2);
  assert.deepEqual((await stored(`user_id = ${literal(reader.id)}`)).map(({ currency, cents }) => [currency, cents]),
    [["CNY", 1_200], ["CNY", 3_500]]);

  // The app reported one size, then a different object arrived.
  const bytes = csv(["Date,Description,Amount,Currency", "2026-12-06,Synthetic size,-9.00,USD"]);
  const sized = await begin(owner, bytes, { p_currency: "USD" }, bytes.length + 1);
  assert.ifError((await upload(owner, sourcePath(owner, sized.id), bytes)).error);
  assert.equal(await accept(owner, sized.id), "uploading", "an incomplete upload is not accepted");
  await tick();
  const sizeFailure = await jobRow(sized.id);
  assert.deepEqual([sizeFailure.status, sizeFailure.retryable], ["failed", false]);
  assert.match(sizeFailure.error_message, /uploaded size does not match/);

  // Same size, other bytes.
  const original = csv(["Date,Description,Amount,Currency", "2026-12-07,Synthetic original,-9.00,USD"]);
  const swapped = csv(["Date,Description,Amount,Currency", "2026-12-07,Synthetic swapped!,-9.00,USD"]);
  assert.equal(original.length, swapped.length);
  const replaced = await begin(owner, original, { p_currency: "USD" });
  assert.ifError((await upload(owner, sourcePath(owner, replaced.id), swapped)).error);
  assert.equal(await accept(owner, replaced.id), "queued");
  const contentFailure = await finish(replaced.id);
  assert.deepEqual([contentFailure.status, contentFailure.retryable], ["failed", false]);
  assert.match(contentFailure.error_message, /did not match the selected file/);

  assert.deepEqual(await stored(`user_id = ${literal(owner.id)}`), []);
  // A failed job cannot be restarted unless it is retryable.
  assert.match((await owner.client.rpc("retry_file_import", { p_id: review })).error.message, /Open the import history/);
});

test("regression: double taps, repeated acceptance and a retry after a lost checkpoint never duplicate rows; other users and forged writers are refused", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const stranger = await actor();
  // Two save groups of ordinary, unrelated purchases.
  const shops = ["Aldi", "Bakery", "Cinema", "Deli", "Edeka", "Florist", "Garage", "Hardware", "Ikea", "Juice bar",
    "Kiosk", "Laundry", "Market", "Newsagent", "Optician", "Pharmacy", "Quick lunch", "Rewe", "Shoe repair", "Tailor",
    "Udon bar", "Vet", "Wine shop", "Xerox copy", "Yoga studio", "Zoo shop"];
  const lines = ["Date,Description,Amount,Currency"];
  let totalCents = 0;
  for (let index = 0; index < 60; index++) {
    const cents = 500 + ((index * 7919) % 15_000);
    totalCents += cents;
    const district = ["Mitte", "Kreuzberg", "Pankow"][Math.floor(index / shops.length)];
    lines.push(`2026-11-${String(1 + ((index * 11) % 30)).padStart(2, "0")},${shops[index % shops.length]} ${district},-${(cents / 100).toFixed(2)},EUR`);
  }
  const statement = csv(lines);
  const options = { p_currency: "EUR", p_language: "en-IE", p_timezone: "Europe/Dublin", p_offset: 0 };

  const taps = await Promise.all([begin(owner, statement, options), begin(owner, statement, options)]);
  assert.equal(taps[0].id, taps[1].id, "a double tap starts one job");
  const id = taps[0].id;
  assert.equal(await accept(owner, id), "uploading", "nothing uploaded yet");

  // Another user can neither write, read, accept, retry nor see the job.
  const foreign = await upload(stranger, sourcePath(owner, id), statement);
  assert(foreign.error, "a foreign upload is refused");
  assert.ifError((await upload(owner, sourcePath(owner, id), statement)).error);
  assert((await stranger.client.storage.from("file-imports").download(sourcePath(owner, id))).error);
  assert((await accept(stranger, id)).error);
  assert((await stranger.client.rpc("retry_file_import", { p_id: id })).error);
  assert.deepEqual(unwrap(await stranger.client.from("file_import_jobs").select("id")), []);
  assert((await upload(owner, sourcePath(owner, id), statement)).error, "the source is immutable");

  assert.deepEqual(await Promise.all([accept(owner, id), accept(owner, id)]), ["queued", "queued"]);
  const job = await finish(id);
  assert.deepEqual([job.status, job.total, job.processed, job.imported, job.skipped], ["completed", 60, 60, 60, 0]);
  const sum = async () => (await sqlJson(`select count(*)::int as count, coalesce(sum(amount_cents), 0)::bigint as cents
    from public.expenses where user_id = ${literal(owner.id)} and deleted_at is null`))[0];
  assert.deepEqual(await sum(), { count: 60, cents: totalCents });
  assert.equal(await receipts(id), 60);

  // The worker stopped after its writes but before its last checkpoint and
  // ran out of attempts: the job shows a retryable failure with no progress.
  await sql(`update public.file_import_jobs set status = 'failed', retryable = true, processed = 0, imported = 0,
    skipped = 0, lease = null, lease_until = null, finished_at = now(),
    error_message = 'Processing stopped. Open Import Data and retry this job to resume safely.' where id = ${literal(id)}`);
  assert.ifError((await owner.client.rpc("retry_file_import", { p_id: id })).error);
  assert.match((await owner.client.rpc("retry_file_import", { p_id: id })).error.message, /Open the import history/,
    "a second tap does not restart it again");
  const retried = await finish(id);
  assert.deepEqual([retried.status, retried.generation, retried.processed, retried.imported, retried.skipped],
    ["completed", 2, 60, 60, 0]);
  assert.deepEqual(await sum(), { count: 60, cents: totalCents }, "the retry stores nothing twice");

  // Only the worker holding the live lease may write file-import rows.
  const forged = { type: "expense", amount: 1, category: "uncategorized", currency: "EUR", date: "2026-11-30",
    accountId: null, clientCreatedAt: "2026-11-30T12:00:00.000Z", isRecurring: false, idempotencyKey: `file-import-v1:${id}:0` };
  const asUser = await call(owner, "save-transactions-batch", { userId: owner.id, manualImportMode: true, transactions: [forged] });
  assert.equal(asUser.status, 200, asUser.text);
  assert.deepEqual(asUser.body.results.map(({ success, error }) => [success, error]), [[false, "Invalid import request key"]]);
  const staleLease = await call(null, "save-transactions-batch", {
    userId: owner.id, manualImportMode: true, fileImportLease: randomUUID(), transactions: [{ ...forged, idempotencyKey: `file-import-v1:${id}:60` }],
  }, { headers: { "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET } });
  assert.notEqual(staleLease.status, 200, staleLease.text.slice(0, 300));
  assert.deepEqual(await sum(), { count: 60, cents: totalCents });

  // At most four unfinished uploads per user.
  for (let index = 0; index < 4; index++) assert.ifError((await begin(owner, csv([`pending ${index}`]), options)).error);
  assert.match((await begin(owner, csv(["pending 4"]), options)).error.message, /Finish or retry an existing upload first/);
});

test("integration: a statement over 6 MiB resumes its interrupted resumable upload at the stored offset and imports once", { timeout: 600_000 }, async () => {
  const owner = await actor();
  const stranger = await actor();
  const bytes = largeCsv(7 * 1024 * 1024 + 123);
  const options = { p_currency: "EUR", p_language: "en-IE", p_timezone: "Europe/Dublin", p_offset: 0 };
  const job = await begin(owner, bytes, options);
  assert.equal(job.status, "uploading");
  // resumable_import_upload.dart: TUS 1.0.0, 6 MiB chunks, a fresh bearer per request.
  const chunk = 6 * 1024 * 1024;
  const endpoint = new URL("/storage/v1/upload/resumable", api);
  const tus = async (user, method, url, headers = {}, body) => {
    const { data } = await user.client.auth.getSession();
    const response = await fetch(url, {
      method, body, redirect: "error", signal: AbortSignal.timeout(120_000),
      headers: { authorization: `Bearer ${data.session.access_token}`, apikey: anonKey, "tus-resumable": "1.0.0", ...headers },
    });
    await response.arrayBuffer();
    return response;
  };
  const metadata = Object.entries({ bucketName: "file-imports", objectName: sourcePath(owner, job.id), contentType: "application/octet-stream" })
    .map(([key, value]) => `${key} ${Buffer.from(value).toString("base64")}`).join(",");
  const created = await tus(owner, "POST", endpoint, { "upload-length": String(bytes.length), "upload-metadata": metadata });
  assert.equal(created.status, 201);
  const location = new URL(created.headers.get("location"), endpoint);
  // The app only follows a session on the same origin under the endpoint path.
  assert.equal(location.origin, endpoint.origin, `session location ${location.href}`);
  assert(location.pathname.startsWith(`${endpoint.pathname}/`), `session location ${location.href}`);
  const first = await tus(owner, "PATCH", location, {
    "content-type": "application/offset+octet-stream", "upload-offset": "0",
  }, bytes.subarray(0, chunk));
  assert.equal(first.status, 204);
  assert.equal(first.headers.get("upload-offset"), String(chunk));
  // The app exits here. The partial upload is not an accepted source.
  assert.equal(await accept(owner, job.id), "uploading");
  assert.deepEqual(await sqlJson(`select name from storage.objects where bucket_id = 'file-imports'
    and name = ${literal(sourcePath(owner, job.id))}`), []);
  // Another user cannot continue or inspect the session.
  const foreign = await tus(stranger, "PATCH", location, {
    "content-type": "application/offset+octet-stream", "upload-offset": String(chunk),
  }, bytes.subarray(chunk));
  assert(foreign.status >= 400, `foreign PATCH answered ${foreign.status}`);
  // Reselecting the same file: the same job, resumed at the confirmed offset.
  assert.deepEqual(await begin(owner, bytes, options), job);
  const head = await tus(owner, "HEAD", location);
  assert(head.status === 200 || head.status === 204, `HEAD answered ${head.status}`);
  assert.equal(head.headers.get("upload-offset"), String(chunk));
  assert.equal(head.headers.get("upload-length"), String(bytes.length));
  const rest = await tus(owner, "PATCH", location, {
    "content-type": "application/offset+octet-stream", "upload-offset": String(chunk),
  }, bytes.subarray(chunk));
  assert.equal(rest.status, 204);
  assert.equal(rest.headers.get("upload-offset"), String(bytes.length));
  assert.equal(await accept(owner, job.id), "queued");
  const done = await finish(job.id);
  assert.deepEqual([done.status, done.imported, done.skipped], ["completed", 3, 0]);
  assert.deepEqual(withoutKeys(await stored(`user_id = ${literal(owner.id)}`)), [
    row("expense", 1_200, "EUR", "2026-12-08", "Synthetic large bookshop"),
    row("income", 3_000, "EUR", "2026-12-09", "Synthetic large refund"),
    row("expense", 350, "EUR", "2026-12-10", "Synthetic large bakery"),
  ]);
});

// Spreadsheet export: stored zip entries with shared strings.
function xlsx(rows) {
  const strings = [];
  const index = (text) => {
    let at = strings.indexOf(text);
    if (at < 0) at = strings.push(text) - 1;
    return at;
  };
  const escape = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const sheetRows = rows.map((cells, r) => `<row r="${r + 1}">${cells.map((value, c) =>
    `<c r="${String.fromCharCode(65 + c)}${r + 1}" t="s"><v>${index(String(value))}</v></c>`).join("")}</row>`).join("");
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const type = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  const files = {
    "[Content_Types].xml": `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${type}.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="${type}.sharedStrings+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/></Types>`,
    "_rels/.rels": `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `${xml}<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="交易明细" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId3" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    "xl/styles.xml": `${xml}<styleSheet xmlns="${main}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml": `${xml}<worksheet xmlns="${main}"><sheetData>${sheetRows}</sheetData></worksheet>`,
  };
  files["xl/sharedStrings.xml"] = `${xml}<sst xmlns="${main}" count="${strings.length}" uniqueCount="${strings.length}">${
    strings.map((text) => `<si><t>${escape(text)}</t></si>`).join("")}</sst>`;
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, "utf8");
    const file = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x0800, 6);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(file.length, 26);
    local.push(header, file, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(file.length, 28); entry.writeUInt32LE(offset, 42);
    central.push(entry, file);
    offset += header.length + file.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

// Three rows crossing the 6 MiB resumable threshold: the last memo is padded
// with trailing spaces, which the import trims.
function largeCsv(byteCount) {
  const head = "Date,Description,Amount,Currency\n2026-12-08,Synthetic large bookshop,-12.00,EUR\n2026-12-09,Synthetic large refund,30.00,EUR\n2026-12-10,\"Synthetic large bakery";
  const tail = "\",-3.50,EUR\n";
  return Buffer.from(head + " ".repeat(byteCount - Buffer.byteLength(head) - tail.length) + tail, "utf8");
}
