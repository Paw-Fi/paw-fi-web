import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { client } from "./actors.mjs";
import { actor, literal, ok, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Direct API access to the tables that had row-level security disabled until
// 20261221091000_lock_down_unprotected_public_tables.sql: public.users,
// the legacy learning tables, dashboard_widgets, newsletter_subscribers and
// "waiting-list". Every request is an ordinary anon or signed-in client, the
// way an attacker holding the public anon key would call the API.
// Edge endpoints exercised (register in backend-inventory.mjs):
// "households-create-invite", "households-accept-invite", "save-expense".

const today = new Date().toISOString().slice(0, 10);
const now = () => new Date().toISOString();
const profileOf = async (id) => (await sqlJson(`select email, full_name, is_creator, creator_profile,
  paywall_return_trial_granted_at is not null as has_trial, financial_data_reset_at is not null as was_reset,
  unsubscribed_from_newsletter as unsubscribed, wallet_address, chain
  from public.users where id = ${literal(id)}`))[0];
const deniedCode = (reply) => reply.error?.code;

async function space(owner, joiners) {
  const household = unwrap(await owner.client.from("households").insert({
    name: "Synthetic access Space", owner_id: owner.id, currency: "EUR",
  }).select("id").single());
  for (const who of joiners) {
    const invite = await ok(owner, "households-create-invite", { household_id: household.id, invited_role: "member" });
    assert.equal((await ok(who, "households-accept-invite", { token: invite.token })).success, true);
  }
  return household.id;
}

test("public-tables: signed-out callers can neither read nor change any user profile", { timeout: 120_000 }, async () => {
  const victim = await actor();
  const before = await profileOf(victim.id);
  const anon = client();

  assert.equal(deniedCode(await anon.from("users").select("id,email").eq("id", victim.id)), "42501");
  const anonCount = await anon.from("users").select("*", { count: "exact", head: true });
  assert.notEqual(anonCount.error, null, "a HEAD count is refused too");
  assert.equal(anonCount.count, null);
  for (const change of [
    { is_creator: true },
    { financial_data_reset_at: now() },
    { full_name: "Changed by anon" },
    { email: "taken@example.test" },
  ]) {
    assert.equal(deniedCode(await anon.from("users").update(change).eq("id", victim.id)), "42501", JSON.stringify(change));
  }
  assert.equal(deniedCode(await anon.from("users").delete().eq("id", victim.id)), "42501");
  assert.equal(deniedCode(await anon.from("users").insert({ id: randomUUID(), email: "new@example.test" })), "42501");

  assert.deepEqual(await profileOf(victim.id), before);
});

test("public-tables: a signed-in user reads only visible profiles and writes only their own profile columns", { timeout: 120_000 }, async () => {
  const [user, stranger] = await Promise.all([actor(), actor()]);
  const strangerBefore = await profileOf(stranger.id);

  // Own row in full; nobody else's.
  const [own] = unwrap(await user.client.from("users").select("*").eq("id", user.id));
  assert.equal(own.email, user.email);
  assert.deepEqual(unwrap(await user.client.from("users").select("id,email").eq("id", stranger.id)), []);
  const counted = await user.client.from("users").select("*", { count: "exact", head: true });
  assert.ifError(counted.error);
  assert.equal(counted.count, 1, "only the caller's own row is visible");

  // Profile edits the apps make (Mobile/Desktop/Web display name, avatar, last login).
  unwrap(await user.client.from("users").update({
    full_name: "Синтетический пользователь", avatar_url: "https://example.test/a.png",
    avatar_elements: { hair: 2 }, avatar_colors: { skin: "#a0522d" }, last_login: now(), updated_at: now(),
  }).eq("id", user.id));
  assert.equal((await profileOf(user.id)).full_name, "Синтетический пользователь");

  // Mobile sign-in upsert (auth.dart / auth_callback_screen.dart / wallet_login_button.dart shape).
  unwrap(await user.client.from("users").upsert(
    { id: user.id, full_name: "Synthetic wallet user", wallet_address: "0xsynthetic", chain: "ethereum" },
    { onConflict: "id" },
  ));
  assert.deepEqual([(await profileOf(user.id)).wallet_address, (await profileOf(user.id)).chain], ["0xsynthetic", "ethereum"]);

  // Privileged columns are never client-writable, even on the caller's own row.
  for (const change of [
    { is_creator: true },
    { creator_profile: { verified: true } },
    { paywall_return_trial_granted_at: now() },
    { financial_data_reset_at: now() },
    { created_at: "2000-01-01T00:00:00Z" },
    { unsubscribed_from_newsletter: true },
  ]) {
    assert.equal(deniedCode(await user.client.from("users").update(change).eq("id", user.id)), "42501", JSON.stringify(change));
  }
  const after = await profileOf(user.id);
  assert.deepEqual([after.is_creator, after.creator_profile, after.has_trial, after.was_reset, after.unsubscribed],
    [false, null, false, false, false]);

  // Another user's row: invisible to update/delete, and an upsert cannot claim its id.
  assert.deepEqual(unwrap(await user.client.from("users").update({ full_name: "Taken over" }).eq("id", stranger.id).select("id")), []);
  assert.equal(deniedCode(await user.client.from("users").delete().eq("id", stranger.id)), "42501");
  const claimed = await user.client.from("users").upsert({ id: stranger.id, full_name: "Taken over" }, { onConflict: "id" });
  assert.notEqual(claimed.error, null);
  assert.deepEqual(await profileOf(stranger.id), strangerBefore);

  // Email: Web/Desktop copy the Auth email; nothing else may be claimed.
  await sql(`update public.users set email = 'stale-${user.id}@example.test' where id = ${literal(user.id)}`);
  unwrap(await user.client.from("users").update({ email: user.email, updated_at: now() }).eq("id", user.id));
  assert.equal((await profileOf(user.id)).email, user.email);
  assert.equal(deniedCode(await user.client.from("users").update({ email: "someone-else@example.test" }).eq("id", user.id)), "42501");
  assert.equal((await profileOf(user.id)).email, user.email);
});

test("public-tables: Space members read each other's names, former members stay named on their expenses, strangers see nothing", { timeout: 180_000 }, async () => {
  const [owner, member, stranger] = await Promise.all([actor(), actor(), actor()]);
  const householdId = await space(owner, [member]);
  unwrap(await member.client.from("users").update({ full_name: "Ngozi Ẹ̀kọ́", updated_at: now() }).eq("id", member.id));

  const names = async (viewer, id) => unwrap(await viewer.client.from("users").select("id,full_name").eq("id", id));
  assert.deepEqual(await names(owner, member.id), [{ id: member.id, full_name: "Ngozi Ẹ̀kọ́" }]);
  assert.deepEqual((await names(member, owner.id)).map(({ id }) => id), [owner.id]);
  assert.deepEqual(await names(stranger, member.id), []);

  // The member logs a Space expense, then leaves the Space.
  await ok(member, "save-expense", {
    amount: 12.5, category: "groceries", currency: "EUR", date: today, accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), householdId,
  });
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id).select("user_id"));

  // Remaining members still see who wrote the historical row; the former member sees no one.
  assert.deepEqual(await names(owner, member.id), [{ id: member.id, full_name: "Ngozi Ẹ̀kọ́" }]);
  assert.deepEqual(await names(member, owner.id), []);

  // An owner cannot make a stranger the author of a Space expense (and so read their profile).
  const { data: ownerExpense } = await ok(owner, "save-expense", {
    amount: 4, category: "groceries", currency: "EUR", date: today, accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), householdId,
  });
  const forged = await owner.client.from("expenses").update({ user_id: stranger.id }).eq("id", ownerExpense.id).select("id");
  assert.equal(deniedCode(forged), "42501", JSON.stringify(forged.error));
  assert.deepEqual(await sqlJson(`select user_id from public.expenses where id = ${literal(ownerExpense.id)}`), [{ user_id: owner.id }]);
  assert.deepEqual(await names(owner, stranger.id), []);
  // Ordinary edits of the same row still work (the Web analytics page edits category directly).
  unwrap(await owner.client.from("expenses").update({ category: "dining" }).eq("id", ownerExpense.id).select("id"));

  // The members RPC keeps returning names (SECURITY DEFINER since 20261221091000).
  const listed = unwrap(await owner.client.rpc("get_household_home_members_v1", { p_household_id: householdId }));
  assert.deepEqual(listed.map(({ user_id: id, users }) => [id, users?.email]), [[owner.id, owner.email]]);
  assert.equal((await stranger.client.rpc("get_household_home_members_v1", { p_household_id: householdId })).error?.code, "42501");
});

test("public-tables: creators read every profile for the creator pages", { timeout: 120_000 }, async () => {
  const [creator, user] = await Promise.all([actor(), actor()]);
  await sql(`update public.users set is_creator = true where id = ${literal(creator.id)}`);
  const total = Number(await sql("select count(*) from public.users"));

  const counted = await creator.client.from("users").select("*", { count: "exact", head: true });
  assert.ifError(counted.error);
  assert.equal(counted.count, total);
  assert.deepEqual(unwrap(await creator.client.from("users").select("id,email").eq("id", user.id)),
    [{ id: user.id, email: user.email }]);
  // A creator still cannot change another account.
  assert.deepEqual(unwrap(await creator.client.from("users").update({ full_name: "Edited" }).eq("id", user.id).select("id")), []);
});

test("public-tables: the unsubscribe link works without signing in and never reveals whether an address exists", { timeout: 120_000 }, async () => {
  const user = await actor();
  const anon = client();

  const known = await anon.rpc("unsubscribe_newsletter_v1", { p_email: `  ${user.email.toUpperCase()} ` });
  const unknown = await anon.rpc("unsubscribe_newsletter_v1", { p_email: `nobody-${randomUUID()}@example.test` });
  const blank = await anon.rpc("unsubscribe_newsletter_v1", { p_email: "" });
  for (const reply of [known, unknown, blank]) {
    assert.deepEqual([reply.error, reply.data], [null, null]);
  }
  assert.equal((await profileOf(user.id)).unsubscribed, true);
  // Repeating the link is harmless.
  assert.ifError((await anon.rpc("unsubscribe_newsletter_v1", { p_email: user.email })).error);
  assert.equal((await profileOf(user.id)).unsubscribed, true);
});

test("public-tables: legacy learning tables are owner-only and the retired tables are closed to clients", { timeout: 120_000 }, async () => {
  const [owner, other] = await Promise.all([actor(), actor()]);
  const course = { id: await sql(`insert into public.user_courses (user_id, course_id, title)
    values (${literal(owner.id)}, 'budgeting-101', 'Synthetic course') returning id`) };
  const lesson = { id: await sql(`insert into public.user_lessons (course_id, lesson_id, title)
    values (${literal(course.id)}, 'lesson-1', 'Synthetic lesson') returning id`) };
  await sql(`insert into public.user_questions (lesson_id, question_id, type, question)
      values (${literal(lesson.id)}, 'q1', 'single', 'Synthetic question');
    insert into public.user_tutorials (lesson_id, tutorial_id, title, content)
      values (${literal(lesson.id)}, 't1', 'Synthetic tutorial', 'Synthetic content');`);

  for (const [table, column, value] of [
    ["user_courses", "id", course.id], ["user_lessons", "id", lesson.id],
    ["user_questions", "lesson_id", lesson.id], ["user_tutorials", "lesson_id", lesson.id],
  ]) {
    assert.equal(unwrap(await owner.client.from(table).select("id").eq(column, value)).length, 1, table);
    assert.deepEqual(unwrap(await other.client.from(table).select("id").eq(column, value)), [], table);
    assert.equal(deniedCode(await client().from(table).select("id")), "42501", table);
    assert.equal(deniedCode(await owner.client.from(table).delete().eq(column, value)), "42501", table);
  }
  assert.equal(deniedCode(await owner.client.from("user_courses").update({ title: "Edited" }).eq("id", course.id)), "42501");

  for (const table of ["dashboard_widgets", "newsletter_subscribers", "waiting-list"]) {
    for (const caller of [client(), owner.client]) {
      assert.equal(deniedCode(await caller.from(table).select("*").limit(1)), "42501", table);
    }
  }
  assert.equal(deniedCode(await client().from("waiting-list").insert({ email: "x@example.test" })), "42501");
  assert.equal(deniedCode(await client().from("newsletter_subscribers").insert({
    email: "x@example.test", marketing_consent: true, subscribed_at: now(), updated_at: now(),
  })), "42501");
});

test("public-tables: saved scenarios stay in their author's scope; no insert into or move to a Space the author is not in", { timeout: 120_000 }, async () => {
  // 20261222163000: the update policy checks the new row like the insert policy.
  const [owner, member, stranger] = await Promise.all([actor(), actor(), actor()]);
  const householdId = await space(owner, [member]);
  const strangerSpace = await space(stranger, []);
  const scenario = (overrides) => ({
    user_id: member.id, household_id: null, question: "Synthetic question?", answer: "Synthetic answer.",
    target_date: today, currency: "EUR", mode: "personal", ...overrides,
  });
  const [personal, shared] = unwrap(await member.client.from("ai_scenario_history").insert([
    scenario(), scenario({ household_id: householdId, mode: "household" }),
  ]).select("id"));
  const stored = async (id) => (await sqlJson(`select household_id, question from public.ai_scenario_history
    where id = ${literal(id)}`))[0];

  // Into a stranger's Space: refused on insert and, now, on update.
  assert.equal(deniedCode(await member.client.from("ai_scenario_history")
    .insert(scenario({ household_id: strangerSpace, mode: "household" }))), "42501");
  assert.equal(deniedCode(await member.client.from("ai_scenario_history")
    .update({ household_id: strangerSpace, mode: "household" }).eq("id", personal.id).select("id")), "42501");
  assert.deepEqual(await stored(personal.id), { household_id: null, question: "Synthetic question?" });
  assert.deepEqual(unwrap(await stranger.client.from("ai_scenario_history").select("id").eq("id", personal.id)), []);

  // The author's own changes within their scope still work.
  assert.equal(unwrap(await member.client.from("ai_scenario_history")
    .update({ question: "Edited?" }).eq("id", personal.id).select("id")).length, 1);
  assert.equal((await stored(personal.id)).question, "Edited?");

  // A Space member reads a Space scenario but changes or deletes only their own.
  assert.equal(unwrap(await owner.client.from("ai_scenario_history").select("id").eq("id", shared.id)).length, 1);
  assert.deepEqual(unwrap(await owner.client.from("ai_scenario_history")
    .update({ question: "Hijacked?" }).eq("id", shared.id).select("id")), []);
  assert.deepEqual(unwrap(await owner.client.from("ai_scenario_history").delete().eq("id", shared.id).select("id")), []);
  assert.deepEqual(await stored(shared.id), { household_id: householdId, question: "Synthetic question?" });
  assert.deepEqual(unwrap(await stranger.client.from("ai_scenario_history").select("id").eq("id", shared.id)), []);
  const signedOut = await client().from("ai_scenario_history").select("id").eq("id", shared.id);
  assert.ok(deniedCode(signedOut) === "42501" || (signedOut.data ?? []).length === 0, JSON.stringify(signedOut));
  assert.equal(unwrap(await member.client.from("ai_scenario_history").delete().eq("id", shared.id).select("id")).length, 1);
});
