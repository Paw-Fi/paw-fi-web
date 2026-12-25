/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  normalizeExchangeRatePayload,
  shouldRefreshCurrencyRates,
} from "../shared/currency-rates.ts";
import { CURRENCY_SYMBOLS } from "../shared/currency-symbols.ts";

Deno.test("currency-rates: normalizes public USD rate payload", () => {
  const snapshot = normalizeExchangeRatePayload({
    result: "success",
    base_code: "usd",
    time_last_update_utc: "Mon, 18 May 2026 00:00:01 +0000",
    rates: {
      usd: 1,
      eur: 0.8,
      jpy: "160.5",
      bad: "not-a-number",
    },
  });

  assertEquals(snapshot.baseCurrency, "USD");
  assertEquals(snapshot.rates.USD, 1);
  assertEquals(snapshot.rates.EUR, 0.8);
  assertEquals(snapshot.rates.JPY, 160.5);
  assertEquals(snapshot.rates.BAD, undefined);
});

Deno.test("currency-rates: refreshes when snapshot is older than ttl", () => {
  const now = new Date("2026-05-18T12:00:00Z");
  const stale = new Date("2026-05-17T23:59:59Z");
  const fresh = new Date("2026-05-18T00:01:00Z");

  assertEquals(
    shouldRefreshCurrencyRates({ fetchedAt: stale, now, ttlHours: 12 }),
    true,
  );
  assertEquals(
    shouldRefreshCurrencyRates({ fetchedAt: fresh, now, ttlHours: 12 }),
    false,
  );
});

// What open.er-api.com quotes (sample answer in currency-rates/index.ts).
const PROVIDER_CODES = (
  "USD AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD " +
  "BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLF CLP CNH CNY COP CRC CUP " +
  "CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP FOK GBP GEL GGP GHS GIP " +
  "GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS IMP INR IQD IRR ISK JEP JMD " +
  "JOD JPY KES KGS KHR KID KMF KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD " +
  "MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR " +
  "NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG " +
  "SEK SGD SHP SLE SLL SOS SRD SSP STN SYP SZL THB TJS TMT TND TOP TRY TTD " +
  "TVD TWD TZS UAH UGX UYU UZS VES VND VUV WST XAF XCD XCG XDR XOF XPF YER " +
  "ZAR ZMW ZWG ZWL"
).split(" ");

Deno.test("currency-rates: every currency Moneko records gets a rate", () => {
  // Without one, its amounts are left out of a total or added one to one.
  const snapshot = normalizeExchangeRatePayload({
    result: "success",
    base_code: "USD",
    rates: Object.fromEntries(PROVIDER_CODES.map((code) => [code, 2])),
  });
  assertEquals(
    Object.keys(CURRENCY_SYMBOLS).filter((code) => !(snapshot.rates[code] > 0)),
    [],
  );
  // What the provider quotes always wins.
  assertEquals(
    normalizeExchangeRatePayload({
      base_code: "USD",
      rates: { USD: 1, KPW: 130 },
    }).rates.KPW,
    130,
  );
});
