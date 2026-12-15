import { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function nativePostgresFixture() {
  const binDir = process.env.MONEKO_TEST_POSTGRES_BIN;
  const pgModule = process.env.MONEKO_TEST_PG_MODULE;
  const useLocalStack = process.env.MONEKO_LOCAL_PG_FIXTURES === "1";
  const skip = pgModule && (useLocalStack || binDir)
    ? false
    : "set MONEKO_TEST_PG_MODULE and run the local backend runner (or set MONEKO_TEST_POSTGRES_BIN)";
  const prefix = `qa_fixture_${randomUUID().split("-")[0]}_`;
  const databases = new Set();
  let pg, connection, cluster;

  const fixtureName = (name) => useLocalStack ? `${prefix}${name}` : name;
  const quote = (name) => `"${name.replaceAll('"', '""')}"`;

  async function connectTo(database) {
    const client = new pg.Client({ ...connection, database });
    await client.connect();
    return client;
  }

  async function withAdmin(run) {
    const admin = await connectTo("postgres");
    try {
      return await run(admin);
    } finally {
      await admin.end();
    }
  }

  async function createDatabase(name) {
    const database = fixtureName(name);
    await withAdmin((client) => client.query(`create database ${quote(database)}`));
    databases.add(database);
  }

  async function start() {
    if (skip) return;
    pg = createRequire(import.meta.url)(pgModule);
    if (useLocalStack) {
      // Validation shares the live HTTP test's disposable API/DB port pairing.
      // All fixture DDL below is in newly created databases on that stack.
      const { localPsqlArgs } = await import("../../supabase/tests/local/actors.mjs");
      const connectionUrl = new URL(localPsqlArgs()[2]);
      connection = {
        host: connectionUrl.hostname, port: Number(connectionUrl.port),
        user: decodeURIComponent(connectionUrl.username),
        password: decodeURIComponent(connectionUrl.password),
      };
      await createDatabase("postgres");
      return;
    }
    const root = mkdtempSync(join(tmpdir(), "moneko-pg-"));
    const data = join(root, "data");
    const port = randomInt(20000, 40000);
    try {
      execFileSync(join(binDir, "initdb"), ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { stdio: "ignore" });
      execFileSync(join(binDir, "pg_ctl"), [
        "-D", data, "-l", join(root, "log"), "-w", "start", "-o",
        `-p ${port} -k ${root} -c listen_addresses='' -c max_connections=60`,
      ], { stdio: "ignore" });
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      throw error;
    }
    cluster = { root, data };
    connection = { host: root, port, user: "postgres" };
  }

  async function stop() {
    if (cluster) {
      try {
        execFileSync(join(binDir, "pg_ctl"), ["-D", cluster.data, "-m", "immediate", "stop"], { stdio: "ignore" });
      } finally {
        rmSync(cluster.root, { recursive: true, force: true });
      }
    } else if (databases.size) {
      await withAdmin(async (client) => {
        for (const database of databases) {
          await client.query(`drop database ${quote(database)} with (force)`);
        }
      });
    }
  }

  const connect = (name = "postgres") => connectTo(fixtureName(name));
  return { skip, start, stop, connect, createDatabase };
}
