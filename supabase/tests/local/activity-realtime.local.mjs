import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { actor, client, localPsqlArgs, unwrap } from "./actors.mjs";

function sql(statement, variables = {}) {
  const args = Object.entries(variables).flatMap(([key, value]) => ["-v", `${key}=${value}`]);
  return execFileSync("psql", [...localPsqlArgs(), ...args, "-f", "-"], {
    input: statement, encoding: "utf8", timeout: 5000,
  }).trim();
}

const table = { schema: "public", table: "user_activities" };
const activity = { type: "fixture", action: "fixture_insert", source: "local-contract" };
// Clients read the feed through PostgREST; RLS limits reads to the owner and
// inserts to the service role.
const read = async (viewer, ownerId) =>
  unwrap(await viewer.from("user_activities").select("id, user_id, activity").eq("user_id", ownerId));

async function subscribe(viewer, payloads, bindings, health) {
  const session = unwrap(await viewer.auth.getSession()).session;
  assert(session?.access_token);
  await viewer.realtime.setAuth(session.access_token);
  const channel = viewer.channel(`local-activities-${randomUUID()}`);
  for (const binding of bindings) {
    channel.on("postgres_changes", { ...table, ...binding }, (payload) => payloads.push(payload));
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("PostgreSQL change subscription did not become ready")), 10_000);
    const finish = (error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    // The Phoenix join acknowledgement can precede WAL subscription setup.
    channel.on("system", {}, ({ status, extension, message }) => {
      health.push({ status, extension, message });
      if (extension === "postgres_changes") {
        finish(status === "ok" ? undefined : new Error(message));
      }
    });
    channel.subscribe((status, error) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") finish(error ?? new Error(status));
    }, 10_000);
  });
  return channel;
}

async function waitForEvent(payloads, event, id) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const match = payloads.find(({ eventType, new: row }) => eventType === event && row.id === id);
    if (match) return match.new;
    await delay(25);
  }
  assert.fail(`Missing authorized ${event} event for activity ${id}`);
}

function insert(userId) {
  return sql(`
    insert into public.user_activities (user_id, activity)
    values (:'owner_id', :'activity') returning id;
  `, { owner_id: userId, activity: JSON.stringify(activity) });
}

test("contracts: the activity feed enforces ownership and service-only writes", { timeout: 90_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const id = insert(owner.id);
  assert.deepEqual((await read(owner.client, owner.id)).map(({ id }) => id), [id]);
  assert.deepEqual(await read(other.client, other.id), []);
  assert.deepEqual(await read(client(), owner.id), [], "a signed-out client reads nothing");
  assert.deepEqual(await read(other.client, owner.id), [], "another user reads nothing");
  const forged = await owner.client.from("user_activities").insert({ user_id: owner.id, activity });
  assert.equal(forged.error?.code, "42501", JSON.stringify(forged.error));
  assert.deepEqual((await read(owner.client, owner.id)).map(({ id }) => id), [id]);
});

test("regression: Realtime activity events stay owner-scoped and recover after reconnect", { timeout: 90_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const ownerEvents = [];
  const otherEvents = [];
  const health = [];
  const ownerBindings = ["INSERT", "UPDATE"].map((event) => ({ event, filter: `user_id=eq.${owner.id}` }));
  const published = sql(`
    select 1 from pg_publication_tables where pubname = 'supabase_realtime'
      and schemaname = 'public' and tablename = 'user_activities';
  `) === "1";
  if (!published) sql("alter publication supabase_realtime add table public.user_activities;");
  try {
    const ownerChannel = await subscribe(owner.client, ownerEvents, ownerBindings, health);
    await subscribe(other.client, otherEvents, [{ event: "INSERT" }, { event: "UPDATE" }], health);
    const visibleId = insert(owner.id);
    assert.deepEqual((await waitForEvent(ownerEvents, "INSERT", visibleId)).activity, activity);
    const revised = { ...activity, action: "fixture_update" };
    sql("update public.user_activities set activity = :'activity' where id = :'id';", {
      id: visibleId, activity: JSON.stringify(revised),
    });
    assert.deepEqual((await waitForEvent(ownerEvents, "UPDATE", visibleId)).activity, revised);

    // Verify the broad subscription against a visible control event after
    // the private inserts and update had already traversed the same WAL.
    const otherId = insert(other.id);
    assert.equal((await waitForEvent(otherEvents, "INSERT", otherId)).user_id, other.id);
    assert.deepEqual(otherEvents.map((row) => row.new.id), [otherId]);
    assert.deepEqual((await read(other.client, other.id)).map(({ id }) => id), [otherId]);

    assert.equal(await owner.client.removeChannel(ownerChannel), "ok");
    const closeDeadline = Date.now() + 10_000;
    while (owner.client.realtime.connectionState() !== "closed" && Date.now() < closeDeadline) {
      await delay(25);
    }
    assert.equal(owner.client.realtime.connectionState(), "closed");
    const missedId = insert(owner.id);
    await subscribe(owner.client, ownerEvents, ownerBindings, health);
    const ownerRows = await read(owner.client, owner.id);
    assert.deepEqual(new Map(ownerRows.map(({ id, activity }) => [id, activity])),
      new Map([[visibleId, revised], [missedId, activity]]));
    const latestId = insert(owner.id);
    await waitForEvent(ownerEvents, "INSERT", latestId);
    // Realtime does not promise whether a change committed while disconnected
    // arrives after resubscribing. Recovery is the re-read above; any event is
    // delivered at most once and merges into the same state by row id.
    for (const id of [visibleId, missedId, latestId]) {
      assert(ownerEvents.filter((row) => row.new.id === id && row.eventType === "INSERT").length <= 1);
    }
    const merged = new Map(ownerRows.map(({ id, activity }) => [id, activity]));
    for (const { new: row } of ownerEvents) merged.set(row.id, row.activity);
    assert.deepEqual(merged, new Map([[visibleId, revised], [missedId, activity], [latestId, activity]]));

    assert.equal((await read(owner.client, owner.id)).length, 3);
  } catch (error) {
    console.error("Realtime system responses:", JSON.stringify(health));
    console.error("Realtime replication state:", sql(`
      select current_setting('wal_level'), pubinsert, pubupdate,
        (select string_agg(plugin || ':' || active, ',') from pg_replication_slots
          where database = current_database())
      from pg_publication where pubname = 'supabase_realtime';
    `));
    throw error;
  } finally {
    await Promise.allSettled([owner.client.removeAllChannels(), other.client.removeAllChannels()]);
    if (!published) sql("alter publication supabase_realtime drop table public.user_activities;");
  }
});
