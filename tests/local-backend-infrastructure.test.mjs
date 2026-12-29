import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { loopbackDockerArgs } from "../supabase/tests/local/loopback-docker.mjs";
import { edgeInventory, liveSuites } from "../supabase/tests/local/backend-inventory.mjs";
import {
  isolatedConfig, isolatedEnvironment, localConnections, localEdgeSecretNames, localSecretValues, plaidStubPort,
  redirectFirebase, retiredLegacyKeyNames, retireLegacyKeyNames,
} from "../supabase/tests/local/stack-config.mjs";

const config = await readFile(new URL("../supabase/config.toml", import.meta.url), "utf8");

test("the private Docker adapter publishes Supabase service ports only on loopback", () => {
  assert.deepEqual(loopbackDockerArgs([
    "container", "create", "-p", "41000:8000", "--publish", "0.0.0.0:41001:5432/tcp", "supabase-image",
  ]), [
    "container", "create", "-p", "127.0.0.1:41000:8000", "--publish", "127.0.0.1:41001:5432/tcp", "supabase-image",
  ]);
  assert.deepEqual(loopbackDockerArgs(["network", "inspect", "synthetic"]), ["network", "inspect", "synthetic"]);
  assert.throws(() => loopbackDockerArgs(["create", "-p", "192.0.2.1:41000:8000"]));
});

test("the disposable project rewrites all current container ports and preserves handler settings", () => {
  const first = isolatedConfig(config, "moneko-test-one", 41000);
  const second = isolatedConfig(config, "moneko-test-two", 42000);
  const options = (text) => text.split("\n").filter((line) => line.startsWith("[functions."));
  assert(first.includes('project_id = "moneko-test-one"'));
  for (let offset = 0; offset < 8; offset++) {
    assert(first.includes(`= ${41000 + offset}\n`));
    assert(second.includes(`= ${42000 + offset}\n`));
    assert(!second.includes(`= ${41000 + offset}\n`));
  }
  assert.deepEqual(options(first), options(config));
  assert.throws(() => isolatedConfig(`${config}\n[other]\nport = 9000`, "moneko-test-one", 41000));
  assert.throws(() => isolatedConfig(`${config}\n[remotes.production]`, "moneko-test-one", 41000));
  assert.throws(() => isolatedConfig(config.replace("shadow_port = 54320", ""), "moneko-test-one", 41000));
});

test("staged Edge secrets are per-run synthetic values and the Plaid stub stays in the run's port block", () => {
  const staged = isolatedConfig(config, "moneko-test-one", 41000).split("[edge_runtime.secrets]\n")[1];
  for (const [name, variable] of Object.entries(localEdgeSecretNames)) {
    assert(staged.includes(`${name} = "env(${variable})"\n`), name);
  }
  const first = localSecretValues(41000, randomBytes);
  const second = localSecretValues(41000, randomBytes);
  assert.deepEqual(Object.keys(first).sort(), [...new Set(Object.values(localEdgeSecretNames))].sort());
  for (const name of ["MONEKO_LOCAL_INTERNAL_SECRET", "MONEKO_LOCAL_PLAID_CLIENT_ID", "MONEKO_LOCAL_PLAID_SECRET",
    "MONEKO_LOCAL_PLAID_ENCRYPTION_KEY"]) {
    assert.notEqual(first[name], second[name], `${name} is random per run`);
  }
  assert.equal(Buffer.from(first.MONEKO_LOCAL_PLAID_ENCRYPTION_KEY, "base64").length, 32, "an AES-256 key");
  assert.equal(first.MONEKO_LOCAL_PLAID_ENV, "sandbox");
  assert.equal(plaidStubPort(41000), 41009);
  assert(plaidStubPort(41000) > 41000 + 7 && plaidStubPort(41000) < 41016, "outside the stack's ports, inside the run's block");
  assert.equal(first.MONEKO_LOCAL_PLAID_STUB_URL, "http://host.docker.internal:41009");
});

test("staged functions cannot read a working legacy key", () => {
  const source = [
    'Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")', 'Deno.env.get("SUPABASE_ANON_KEY")',
    'Deno.env.get("SUPABASE_SECRET_KEYS")', 'Deno.env.get("SUPABASE_PUBLISHABLE_KEYS")',
    'Deno.env.get("SECRET_SUPABASE_SERVICE_ROLE_API_KEY")',
  ].join("\n");
  assert.equal(retireLegacyKeyNames(source), [
    'Deno.env.get("MONEKO_RETIRED_SERVICE_ROLE_KEY")', 'Deno.env.get("MONEKO_RETIRED_ANON_KEY")',
    'Deno.env.get("SUPABASE_SECRET_KEYS")', 'Deno.env.get("SUPABASE_PUBLISHABLE_KEYS")',
    'Deno.env.get("SECRET_SUPABASE_SERVICE_ROLE_API_KEY")',
  ].join("\n"));
  // Both retired names are staged with one per-run value that is no key.
  for (const retired of Object.values(retiredLegacyKeyNames)) {
    assert.equal(localEdgeSecretNames[retired], "MONEKO_LOCAL_RETIRED_KEY", retired);
  }
  const value = localSecretValues(41000, randomBytes).MONEKO_LOCAL_RETIRED_KEY;
  assert(value.startsWith("retired-legacy-key-"), "not a key of either kind");
});

test("no staged function can reach Firebase", async () => {
  const functions = new URL("../supabase/functions/", import.meta.url);
  const sources = await Promise.all((await readdir(functions, { recursive: true }))
    .filter((name) => name.endsWith(".ts") && !name.startsWith("_"))
    .map((name) => readFile(new URL(name, functions), "utf8")));
  const senders = sources.filter((source) => source.includes("auth/firebase.messaging"));
  assert.equal(senders.length, 5);
  for (const source of senders) {
    const staged = redirectFirebase(source, 41000);
    assert.doesNotMatch(staged, /(oauth2|fcm)\.googleapis\.com/);
    assert(staged.includes('fetch("http://host.docker.internal:41010/token"'));
    assert(staged.includes("`http://host.docker.internal:41010/v1/projects/"));
  }
  const { MONEKO_LOCAL_FIREBASE_SERVICE_ACCOUNT: first } = localSecretValues(41000, randomBytes);
  assert.notEqual(first, localSecretValues(41000, randomBytes).MONEKO_LOCAL_FIREBASE_SERVICE_ACCOUNT, "a key of its own per run");
});

test("only the runner's allocated loopback API and database URLs are accepted", () => {
  const status = {
    API_URL: "http://127.0.0.1:41000",
    DB_URL: "postgresql://postgres:fixture@127.0.0.1:41001/postgres",
    ANON_KEY: "synthetic-legacy-anon-key",
    SERVICE_ROLE_KEY: "synthetic-legacy-service-key",
    PUBLISHABLE_KEY: "sb_publishable_synthetic",
    SECRET_KEY: "sb_secret_synthetic",
  };
  // Clients and suites get the new keys; the legacy ones are never handed on.
  assert.deepEqual(localConnections(status, 41000), {
    api: status.API_URL, db: status.DB_URL, anonKey: status.PUBLISHABLE_KEY, secretKey: status.SECRET_KEY,
  });
  for (const [field, value] of [
    ["API_URL", "https://project.supabase.co"],
    ["API_URL", "http://127.0.0.1:42000"],
    ["API_URL", "http://127.0.0.1:41000/?target=remote"],
    ["DB_URL", "postgresql://project.example.org:5432/postgres"],
    ["DB_URL", `${status.DB_URL}?host=project.example.org`],
    ["DB_URL", `${status.DB_URL}#localhost`],
    ["PUBLISHABLE_KEY", undefined],
    ["PUBLISHABLE_KEY", status.ANON_KEY],
    ["SECRET_KEY", undefined],
    ["SECRET_KEY", status.SERVICE_ROLE_KEY],
  ]) {
    assert.throws(() => localConnections({ ...status, [field]: value }, 41000), undefined, field);
  }
});

test("the local stack environment drops hosted configuration and rejects remote Docker endpoints", () => {
  const source = {
    PATH: "/usr/bin",
    SUPABASE_ACCESS_TOKEN: "synthetic",
    GROQ_API_KEY: "synthetic",
    DATABASE_URL: "postgresql://example.invalid/db",
    PGHOST: "example.invalid",
    DOCKER_CONTEXT: "production",
    NODE_OPTIONS: "--require unsafe.cjs",
    DOCKER_HOST: "unix:///var/run/docker.sock",
  };
  assert.deepEqual(isolatedEnvironment(source, "/disposable-home"), {
    PATH: "/usr/bin",
    HOME: "/disposable-home",
    TMPDIR: "/disposable-home",
    DOCKER_HOST: source.DOCKER_HOST,
    SUPABASE_TELEMETRY_DISABLED: "true",
  });
  assert.throws(() => isolatedEnvironment({ ...source, DOCKER_HOST: "ssh://example.invalid" }, "/local"));
});

test("Edge Function inventory tracks every registered local endpoint without treating references as executed", async () => {
  const entries = edgeInventory();
  const byName = new Map(entries.map((entry) => [entry.endpoint, entry]));
  assert.equal(byName.size, entries.length);
  assert(entries.length >= 100, "endpoint discovery unexpectedly returned a partial inventory");
  assert.equal(byName.get("list-wallets").verifyJwt, false);
  assert.equal(byName.get("creator-notification-delivery-health").verifyJwt, true);
  for (const [suite, endpoints] of Object.entries(liveSuites)) {
    const text = await readFile(new URL(`../supabase/tests/local/${suite}`, import.meta.url), "utf8");
    for (const endpoint of endpoints) {
      assert(text.includes(`"${endpoint}"`));
      assert(byName.get(endpoint).registeredLocalSuites.includes(suite));
    }
  }
  // analyze-expense runs live against the local provider stub (ai-logging.local.mjs).
  assert.deepEqual(byName.get("analyze-expense").registeredLocalSuites, ["ai-logging.local.mjs"]);
  // Stripe handlers must not boot in a live suite (README), so stripe-webhook has isolated evidence only.
  assert.deepEqual(byName.get("stripe-webhook").registeredLocalSuites, []);
  assert(byName.get("stripe-webhook").existingTestReferences.length > 0);
  const [handler] = byName.get("stripe-webhook").isolatedEvidence;
  assert.equal(handler.result, "not run");
  assert.equal(byName.get("stripe-webhook").behavioralStatus, "registered evidence not verified");
  const executed = new Map(edgeInventory({ [handler.suite]: "passed", "transactions.local.mjs": "failed" })
    .map((entry) => [entry.endpoint, entry]));
  assert.equal(executed.get("stripe-webhook").behavioralStatus, "verified isolated");
  assert.equal(executed.get("update-expense").behavioralStatus, "registered evidence not verified");
  assert.equal(executed.get("acknowledge-goal").lifecycle, "retired");
});

test("native catalog query preserves overloads, role grants, constraints, triggers and storage policy inventory", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema storage;
    create table storage.buckets(id text primary key, public boolean not null);
    create table storage.objects(id uuid);
    insert into storage.buckets values ('synthetic', false);
    alter table storage.objects enable row level security;
    create policy test_receipts on storage.objects for select to authenticated using (true);
    create table public.fixture(id integer primary key, amount bigint not null check(amount > 0));
    alter table public.fixture enable row level security;
    create policy owners on public.fixture for select to authenticated using (id > 0);
    create function public.fixture_total(p_id integer) returns bigint security definer
      language sql as 'select amount from public.fixture where id = $1';
    revoke execute on function public.fixture_total(integer) from public;
    grant execute on function public.fixture_total(integer) to authenticated;
    create function public.fixture_total(p_id text) returns bigint
      language sql as 'select null::bigint';
    create function public.fixture_touch() returns trigger language plpgsql
      as 'begin return new; end';
    create trigger touch_fixture before insert on public.fixture
      for each row execute function public.fixture_touch();
  `);
  const catalog = await readFile(new URL("../supabase/tests/local/catalog.sql", import.meta.url), "utf8");
  const { rows: [{ jsonb_build_object: inventory }] } = await db.query(catalog);
  assert.deepEqual(inventory.relations.map(({ name, rls }) => [name, rls]), [["fixture", true]]);
  assert(inventory.columns.some(({ name, not_null }) => name === "amount" && not_null));
  assert.deepEqual(
    inventory.routines.filter(({ name }) => name === "fixture_total")
      .map(({ arguments: args, security_definer, anon_execute, authenticated_execute }) =>
        [args, security_definer, anon_execute, authenticated_execute]),
    [["p_id integer", true, false, true], ["p_id text", false, true, true]],
  );
  assert.deepEqual(inventory.constraints.map(({ kind }) => kind).sort(), ["c", "p"]);
  assert.deepEqual(inventory.triggers.map(({ name }) => name), ["touch_fixture"]);
  assert.deepEqual(inventory.rlsPolicies.map(({ name }) => name), ["owners", "test_receipts"]);
  assert.deepEqual(inventory.storageBuckets, [{ id: "synthetic", public: false }]);
});
