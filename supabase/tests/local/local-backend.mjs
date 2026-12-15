import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedConfig, isolatedEnvironment, localConnections } from "./stack-config.mjs";
import { edgeInventory, liveSuites } from "./backend-inventory.mjs";

const modes = ["all", "database", "integration", "contracts", "regression", "migrations", "inventory", "clients"];
const mode = process.argv[2] ?? "all";
assert(process.argv.length <= 3 && modes.includes(mode), `Choose: ${modes.join(", ")}`);

const here = fileURLToPath(new URL(".", import.meta.url));
const source = resolve(here, "../..");
const workspace = resolve(source, "../..");
const isUnderWorkspace = (directory) => {
  const path = relative(workspace, directory);
  return path !== ".." && !path.startsWith(`..${sep}`) && !path.startsWith(sep);
};
assert(!isUnderWorkspace(process.cwd()), "Run the local stack from an approved directory outside Moneko");
const scratch = realpathSync(tmpdir());
assert(!isUnderWorkspace(scratch), "The temporary directory must be outside Moneko");

const cleanEnv = isolatedEnvironment(process.env, scratch);
const dockerBinary = cleanEnv.PATH.split(delimiter)
  .filter((directory) => directory.startsWith(sep))
  .map((directory) => join(directory, "docker"))
  .find((file) => existsSync(file));
assert(dockerBinary, "Docker CLI is required on PATH");
const home = mkdtempSync(join(scratch, "moneko-test-"));
const staged = join(home, "supabase");
const projectId = home.split(sep).at(-1).toLowerCase();
const basePort = randomInt(2000, 4000) * 16;
const portLock = join(scratch, `moneko-test-ports-${basePort}`);
const bin = join(home, "bin");
const env = { ...cleanEnv, PATH: `${bin}${delimiter}${cleanEnv.PATH}`, HOME: home, TMPDIR: home };
const databaseSuites = [
  "android_notification_capture_dedup_tests.sql",
  "household_group_feature_verification.sql",
  "household_settlement_regression_tests.sql",
  "merchant_identity_resolution_tests.sql",
  "pocket_month_revision_rpc_tests.sql",
  "recurring_interval_tests.sql",
  "user_contacts_user_id_unique_test.sql",
];
let hasPortLock = false;
let started = false;
let interrupted = false;
let active;
let failures = 0;
const suiteResults = {};

function run(binary, args, { capture = false, extraEnv = {}, cwd = home } = {}) {
  assert(!interrupted, "Local backend run interrupted");
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(binary, args, {
      cwd,
      env: { ...env, ...extraEnv },
      stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
    });
    active = child;
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.once("error", rejectRun);
    child.once("close", (code, signal) => {
      active = undefined;
      if (code === 0 && !interrupted) resolveRun(output.trim());
      else rejectRun(new Error(`${binary} ${args[0]} exited with ${signal ?? code}`));
    });
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    interrupted = true;
    active?.kill();
  });
}

async function sql(db, name) {
  return run("psql", [
    "-XqAtw", "--dbname", db, "-v", "ON_ERROR_STOP=1", "-f", join(here, name),
  ], { capture: name === "catalog.sql" });
}

async function check(label, runCheck) {
  const start = Date.now();
  try {
    await runCheck();
    console.error(`${label}: passed (${Date.now() - start} ms)`);
    return "passed";
  } catch (error) {
    failures++;
    console.error(`${label}: failed (${Date.now() - start} ms): ${error.message}`);
    if (interrupted) throw error;
    return "failed";
  }
}

async function verifyMigrationHistory(db, migrations) {
  const history = await run("psql", [
    "-XqAtw", "--dbname", db, "-v", "ON_ERROR_STOP=1", "-c",
    "select version from supabase_migrations.schema_migrations order by version",
  ], { capture: true });
  assert.deepEqual(history.split("\n"), migrations.map((name) => name.split("_")[0]));
}

async function verifyLoopbackBindings() {
  const containers = await run("docker", [
    "ps", "--filter", `label=com.supabase.cli.project=${projectId}`, "--format", "{{.ID}}",
  ], { capture: true });
  assert(containers, "No containers found for the disposable project");
  const output = await run("docker", [
    "inspect", "--format", "{{json .NetworkSettings.Ports}}", ...containers.split("\n"),
  ], { capture: true });
  const ports = output.split("\n").flatMap((line) => Object.values(JSON.parse(line) ?? {}).flatMap((value) => value ?? []));
  assert(ports.some(({ HostPort }) => HostPort === String(basePort)), "Local API port was not published");
  assert(ports.some(({ HostPort }) => HostPort === String(basePort + 1)), "Local database port was not published");
  assert(ports.every(({ HostIp }) => HostIp === "127.0.0.1" || HostIp === "::1"),
    `A disposable service was published outside loopback: ${JSON.stringify(ports)}`);
}

try {
  mkdirSync(portLock);
  hasPortLock = true;
  mkdirSync(bin);
  const shim = new URL("./loopback-docker.mjs", import.meta.url).href;
  writeFileSync(join(bin, "docker"),
    `#!${process.execPath}\nimport { forwardDocker } from ${JSON.stringify(shim)};\nforwardDocker(${JSON.stringify(dockerBinary)});\n`,
    { mode: 0o700 });
  mkdirSync(staged);
  for (const entry of ["migrations", "functions"]) {
    cpSync(join(source, entry), join(staged, entry), {
      recursive: true,
      filter: (path) => {
        const name = path.split(sep).at(-1);
        return !name.startsWith(".") && name !== "node_modules";
      },
    });
  }
  writeFileSync(join(staged, "config.toml"), isolatedConfig(
    readFileSync(join(source, "config.toml"), "utf8"),
    projectId,
    basePort,
  ));
  // Keep the CLI's start-time seed empty; fixtures below are suite-owned.
  writeFileSync(join(staged, "seed.sql"), "");
  cpSync(join(here, "database"), join(staged, "tests"), { recursive: true });
  for (const suite of databaseSuites) {
    cpSync(join(source, "tests", suite), join(staged, "tests", suite));
  }

  started = true; // Stop even after a partially successful start.
  await run("supabase", ["start"], { capture: true });
  await verifyLoopbackBindings();
  const status = JSON.parse(await run("supabase", ["status", "-o", "json"], { capture: true }));
  const { api, db, anonKey } = localConnections(status, basePort);
  const connectionEnv = { MONEKO_LOCAL_API: api, MONEKO_LOCAL_ANON_KEY: anonKey };

  if (mode === "all" || mode === "database") {
    await check("Database pgTAP", () => run("supabase", ["test", "db"]));
  }
  if (["all", "integration", "contracts", "regression"].includes(mode)) {
    const filter = mode === "contracts" || mode === "regression" ? `${mode}:` : "";
    for (const suite of Object.keys(liveSuites)) {
      if (mode === "regression" && suite === "chat.local.mjs") continue;
      const result = await check(`Edge and API scenarios (${suite})`, () => run(
        process.execPath, [join(here, "run-suites.mjs"), filter, join(here, suite)],
        { extraEnv: suite === "transactions.local.mjs"
          ? { ...connectionEnv, MONEKO_LOCAL_DB: db }
          : connectionEnv },
      ));
      if (!filter) suiteResults[suite] = result;
    }
  }
  if (mode === "clients" || mode === "all") {
    let fixture;
    await check("Client fixtures", async () => {
      fixture = JSON.parse(await run(process.execPath, [join(here, "client-fixture.mjs")], {
        capture: true, extraEnv: connectionEnv,
      }));
    });
    if (fixture) {
      const extraEnv = {
        ...connectionEnv,
        CI: "true",
        VITE_SUPABASE_URL: api,
        VITE_SUPABASE_ANON_KEY: anonKey,
        MONEKO_LOCAL_EMAIL: fixture.email,
        MONEKO_LOCAL_PASSWORD: fixture.password,
      };
      await check("Mobile client contract", () =>
        run("flutter", ["test", "--no-pub", "tool/local_backend/transaction_contract_test.dart"], {
          cwd: join(workspace, "moneko-mobile"), extraEnv,
        }));
      await check("Desktop client contract", () =>
        run("bun", ["run", "--no-env-file", "src/test-support/local-transaction-contract.ts"], {
          cwd: join(workspace, "moneko-desktop"), extraEnv,
        }));
      suiteResults["web-conversation-contract.ts"] = await check("Web client contract", () =>
        run("bun", ["run", "--no-env-file", "supabase/tests/local/web-conversation-contract.ts"], {
          cwd: join(workspace, "moneko-web"), extraEnv,
        }));
    } else {
      console.error("Client contracts were not run because their Auth/data fixture failed.");
    }
  }
  if (mode === "inventory" || mode === "all") {
    const database = JSON.parse(await sql(db, "catalog.sql"));
    const edgeFunctions = edgeInventory(suiteResults);
    if (mode === "inventory") {
      console.log(JSON.stringify({ edgeFunctions, database }, null, 2));
    } else {
      console.log("Live database catalog counts:", JSON.stringify(
        Object.fromEntries(Object.entries(database).map(([name, rows]) => [name, rows.length])),
      ));
      console.log("Edge execution evidence:", JSON.stringify(edgeFunctions.map(
        ({ endpoint, liveStatus, liveEvidence }) => ({ endpoint, liveStatus, liveEvidence }),
      ), null, 2));
    }
  }
  if (mode === "all" || mode === "migrations") {
    await check("Fresh migration ledger and historical-data upgrade", async () => {
      const migrations = readdirSync(join(staged, "migrations"))
        .filter((name) => name.endsWith(".sql")).sort();
      const baseline = migrations[0].split("_")[0];
      assert.equal(baseline, "20261205000000", "Review the historical fixture before changing the baseline");
      await verifyMigrationHistory(db, migrations);
      await run("supabase", ["db", "reset", "--local", "--no-seed", "--version", baseline]);
      await verifyLoopbackBindings();
      await sql(db, "historical-before.sql");
      await run("supabase", ["migration", "up", "--local"]);
      await sql(db, "historical-after.sql");
      await verifyMigrationHistory(db, migrations);
    });
  }
} finally {
  const stop = started
    ? spawnSync("supabase", ["stop", "--no-backup"], { cwd: home, env, encoding: "utf8" })
    : null;
  const remaining = stop?.status === 0
    ? spawnSync("docker", [
      "ps", "-aq", "--filter", `label=com.supabase.cli.project=${projectId}`,
    ], { cwd: home, env, encoding: "utf8" })
    : null;
  if ((stop && stop.status !== 0) || (remaining && (remaining.status !== 0 || remaining.stdout.trim()))) {
    console.error(`Local cleanup failed. Retained disposable project at ${home}.`,
      stop?.error || remaining?.error || remaining?.stderr || stop?.stderr);
    process.exitCode = 1;
  } else {
    rmSync(home, { recursive: true, force: true });
    if (hasPortLock) rmdirSync(portLock);
    if (stop) console.error("Local cleanup: no project containers remain; removed staging directory");
  }
}
if (failures) process.exitCode = 1;
