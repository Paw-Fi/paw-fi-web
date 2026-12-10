import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const owner = "10000000-0000-4000-8000-000000000001";
const otherOwner = "10000000-0000-4000-8000-000000000002";
const member = "10000000-0000-4000-8000-000000000003";
const teammate = "10000000-0000-4000-8000-000000000004";
const firstSpace = "20000000-0000-4000-8000-000000000001";
const secondSpace = "20000000-0000-4000-8000-000000000002";
let db;

before(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    create table public.subscriptions(
      user_id uuid primary key,
      plan text not null,
      status text not null,
      current_period_end timestamptz,
      trial_end timestamptz,
      bound_to_user_id uuid,
      bound_to_household_id uuid,
      created_at timestamptz not null default now()
    );
    alter table public.subscriptions enable row level security;
    create policy own_subscription on public.subscriptions
      for select using (auth.uid() = user_id);
    grant usage on schema auth to authenticated;
    grant select on public.subscriptions to authenticated;
    alter default privileges grant execute on functions to anon, authenticated, service_role;
  `);

  await db.exec(
    await readFile(
      new URL(
        "../supabase/migrations/20261210140000_shared_subscription_seat_availability.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
});

after(async () => {
  if (db) await db.close();
});

beforeEach(async () => {
  await db.exec("reset role; truncate public.subscriptions");
  await db.query("select set_config('request.jwt.claim.sub', '', false)");
});

function addSubscription(
  userId,
  {
    plan = "lifetime",
    status = "active",
    ownerId = null,
    spaceId = null,
    periodEnd = null,
    trialEnd = null,
  } = {},
) {
  return db.query(
    `insert into public.subscriptions
      (user_id, plan, status, bound_to_user_id, bound_to_household_id, current_period_end, trial_end)
      values ($1, $2, $3, $4, $5, $6, $7)`,
    [userId, plan, status, ownerId, spaceId, periodEnd, trialEnd],
  );
}

async function signIn(userId) {
  await db.exec("set role authenticated");
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [
    userId,
  ]);
}

async function seatAvailability() {
  const { rows } = await db.query(
    "select * from public.get_shared_subscription_seat_availability()",
  );
  assert.equal(rows.length, 1);
  return rows[0];
}

test("shares the root pool across Spaces while keeping subscription rows private", async () => {
  await addSubscription(owner);
  await addSubscription(otherOwner);
  await addSubscription(member, { ownerId: owner, spaceId: firstSpace });
  await addSubscription(teammate, { ownerId: owner, spaceId: secondSpace });

  await signIn(owner);
  assert.deepEqual(await seatAvailability(), {
    seat_limit: 5,
    remaining_seats: 3,
  });
  assert.equal(
    (await db.query("select user_id from subscriptions")).rows.length,
    1,
  );

  await signIn(member);
  assert.deepEqual(await seatAvailability(), {
    seat_limit: 5,
    remaining_seats: 3,
  });
  await signIn(otherOwner);
  assert.deepEqual(await seatAvailability(), {
    seat_limit: 5,
    remaining_seats: 5,
  });
  await assert.rejects(
    () =>
      db.query(
        "select * from public.get_shared_subscription_seat_availability($1::uuid)",
        [owner],
      ),
    { code: "42883" },
  );
});

test("shows zero at capacity and updates after an existing grant is removed", async () => {
  await addSubscription(owner);
  for (let index = 10; index < 15; index++) {
    await addSubscription(
      `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      {
        ownerId: owner,
        spaceId: firstSpace,
        status: index === 10 ? "canceled" : "active",
      },
    );
  }
  await signIn(owner);
  assert.deepEqual(await seatAvailability(), {
    seat_limit: 5,
    remaining_seats: 0,
  });

  await db.exec("reset role");
  await db.query(
    "delete from public.subscriptions where user_id = '10000000-0000-4000-8000-000000000010'",
  );
  await signIn(owner);
  assert.deepEqual(await seatAvailability(), {
    seat_limit: 5,
    remaining_seats: 1,
  });
});

test("recognizes active trials and distinguishes accounts without a sharing pool", async () => {
  await addSubscription(owner, {
    plan: "premium",
    status: "trialing",
    trialEnd: "2099-12-01",
  });
  await addSubscription(otherOwner, {
    plan: "premium",
    status: "past_due",
    periodEnd: "2020-12-01",
  });
  await addSubscription(member, { plan: "free" });

  for (const user of [otherOwner, teammate, member]) {
    await signIn(user);
    assert.deepEqual(await seatAvailability(), {
      seat_limit: 5,
      remaining_seats: null,
    });
  }
  await signIn(owner);
  assert.deepEqual(await seatAvailability(), {
    seat_limit: 5,
    remaining_seats: 5,
  });
});

test("follows a legacy ownership chain and rejects a corrupt chain", async () => {
  await addSubscription(owner);
  await addSubscription(member, { ownerId: owner });
  await addSubscription(teammate, { ownerId: member });

  await signIn(teammate);
  assert.equal((await seatAvailability()).remaining_seats, 4);

  await db.exec("reset role");
  await db.query(
    "update subscriptions set bound_to_user_id = $1 where user_id = $2",
    [teammate, owner],
  );
  await signIn(teammate);
  await assert.rejects(seatAvailability, { code: "22000" });
});

test("requires an authenticated caller even under broad default function grants", async () => {
  await db.exec("set role anon");
  await assert.rejects(seatAvailability, { code: "42501" });
  await db.exec("reset role; set role service_role");
  await assert.rejects(seatAvailability, { code: "42501" });
  await db.exec("reset role; set role authenticated");
  await assert.rejects(seatAvailability, { code: "42501" });
});
