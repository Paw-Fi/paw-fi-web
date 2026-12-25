// The key under which a shop's name is remembered and looked up:
// merchant_resolution_descriptor_key, as the migration chain leaves it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fullSchema } from "./full-schema-postgres.mjs";

let db;
before(async () => { db = await fullSchema(); }, { timeout: 180_000 });
after(async () => { await db?.close(); });

const key = async (merchant, raw = null, rawIsShop = false) =>
  (await db.query("select public.merchant_resolution_descriptor_key($1::text, $2::text, $3::boolean) as key", [merchant, raw, rawIsShop])).rows[0].key;

test("a shop's name keeps every script, number and sign; only case and spaces are levelled", async () => {
  const names = [
    [" Starbucks ", "starbucks"],
    ["STARBUCKS #123", "starbucks #123"],
    ["  STARBUCKS   12345 DUBLIN IE ", "starbucks 12345 dublin ie"],
    ["PAYPAL *NETFLIX", "paypal *netflix"],
    ["SQ *THE DAILY GRIND DUBLIN 02", "sq *the daily grind dublin 02"],
    ["AMZN Mktp IE*38291", "amzn mktp ie*38291"],
    ["APPLE.COM/BILL", "apple.com/bill"],
    ["CARD PAYMENT", "card payment"],
    ["THE CORNER SHOP", "the corner shop"],
    ["星巴克上海南京西路店", "星巴克上海南京西路店"],
    ["スターバックス 新宿店", "スターバックス 新宿店"],
    ["스타벅스 강남점", "스타벅스 강남점"],
    ["مطعم محلي", "مطعم محلي"],
    ["ร้านกาแฟ ...", "ร้านกาแฟ ..."],
    ["99 Ranch Market", "99 ranch market"],
    ["Studio 54", "studio 54"],
    ["全家", "全家"],
    ["ロ\u30fcソン", "ロ\u30fcソン"],
    ["Cà phê", "cà phê"],
  ];
  for (const [name, expected] of names) assert.equal(await key(name), expected, name);
});

test("the same name written with combined or separate accents has one key", async () => {
  assert.equal(await key("Cafe\u0301  Central"), await key("Caf\u00e9 Central"));
});

test("the text of an entry counts as a shop's name only when its source says so", async () => {
  assert.equal(await key(null, "Dinner with James"), null);
  assert.equal(await key(null, "PAYPAL *NETFLIX", true), "paypal *netflix");
  assert.equal(await key("Netflix", "PAYPAL *NETFLIX", true), "netflix");
  assert.equal(await key("   "), null);
});
