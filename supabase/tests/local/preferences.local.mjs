import assert from "node:assert/strict";
import { test } from "node:test";
import { actor, client, unwrap } from "./actors.mjs";

const preferences = [
  {
    endpoint: "update-preferred-language",
    input: { language: "ja" }, invalid: { language: "123" },
    field: "preferred_language", resultField: "preferredLanguage", value: "ja",
    clear: { language: null },
  },
  {
    endpoint: "update-preferred-timezone",
    input: { timezone: "Asia/Tokyo" }, invalid: { timezone: "NotATimezone" },
    field: "preferred_timezone", resultField: "preferredTimezone", value: "Asia/Tokyo",
    clear: { timezone: null },
  },
  {
    endpoint: "update-preferred-platform",
    input: { platform: "android" }, invalid: { platform: "unix" },
    field: "platform", resultField: "platform", value: "Android",
    clear: { platform: null },
  },
  {
    endpoint: "update-financial-month-start-day",
    input: { financialMonthStartDay: "31" }, invalid: { financialMonthStartDay: 32 },
    field: "financial_month_start_day", resultField: "financialMonthStartDay", value: 31,
  },
  {
    endpoint: "update-preferred-currency",
    input: { currency: "jpy" },
    field: "preferred_currency", resultField: "preferredCurrency", value: "JPY",
    rejectsDifferentUser: true,
  },
];

async function expectStatus(request, code) {
  const { error } = await request;
  assert.equal(error?.context?.status, code, error?.message);
  assert.equal(typeof (await error.context.json()).error, "string");
}

for (const preference of preferences) {
  const { endpoint, input, invalid, field, resultField, value, clear, rejectsDifferentUser } = preference;
  test(`contracts: ${endpoint} persists only the signed-in actor's preference`, { timeout: 120_000 }, async () => {
    const owner = await actor();
    const other = await actor();
    const read = async (viewer, userId) => unwrap(
      await viewer.from("user_contacts").select(`id,${field}`).eq("user_id", userId),
    );
    const beforeOther = await read(other.client, other.id);
    await expectStatus(client().functions.invoke(endpoint, { body: { ...input, userId: owner.id } }), 401);
    if (rejectsDifferentUser) {
      await expectStatus(owner.client.functions.invoke(endpoint, { body: { ...input, userId: other.id } }), 403);
    }

    const forgedBody = { ...input, userId: rejectsDifferentUser ? owner.id : other.id };
    const save = async (body) => {
      const { ok, results } = unwrap(await owner.client.functions.invoke(endpoint, { body }));
      assert.equal(ok, true);
      return results;
    };
    const saved = await save(forgedBody);
    assert.equal(saved[resultField], value);
    assert(saved.contactId);
    assert.deepEqual(await save(forgedBody), saved, "replay keeps the same contact");
    const expected = [{ id: saved.contactId, [field]: value }];
    assert.deepEqual(await read(owner.client, owner.id), expected);
    assert.deepEqual(await read(other.client, other.id), beforeOther);
    assert.deepEqual(await read(other.client, owner.id), []);

    if (invalid) {
      await expectStatus(owner.client.functions.invoke(endpoint, { body: invalid }), 400);
      assert.deepEqual(await read(owner.client, owner.id), expected);
    }
    if (clear) {
      assert.deepEqual(await save(clear), { ...saved, [resultField]: null });
      assert.deepEqual(await read(owner.client, owner.id), [{ id: saved.contactId, [field]: null }]);
    }
  });
}
