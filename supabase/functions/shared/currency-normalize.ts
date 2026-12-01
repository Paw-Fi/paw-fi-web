/**
 * Normalize free-form currency inputs (codes/symbols/aliases) to ISO 4217 codes.
 * Returns a 3‑letter uppercase code if recognized, otherwise null.
 */
export function normalizeCurrencyCode(input?: string | null): string | null {
  if (!input) return null;
  const raw = input.trim();
  if (!raw) return null;

  const upper = raw.toUpperCase();

  // Symbol/alias map (common OCR results and regional notations)
  const map: Record<string, string> = {
    // Exact symbols for currencies supported by all clients.
    "BS.": "BOB",
    "₸": "KZT",
    "RF": "MVR",
    "ر.ع.": "OMR",
    "UYU$": "UYU",

    // Dollar variants
    "$": "USD",
    "US$": "USD",
    "U$": "USD",

    // Rand (South Africa)
    "R": "ZAR",
    "RJ": "ZAR", // observed misread

    // Ringgit (Malaysia)
    "RM": "MYR",

    // Riyal (Saudi Arabia)
    "ر.س": "SAR",

    // Dirham (UAE)
    "د.إ": "AED",

    // Armenian dram
    "֏": "AMD",
    "ԴՐ": "AMD",
    "ԴՐ.": "AMD",
    "ԴՐԱՄ": "AMD",
    "ARMENIAN DRAM": "AMD",

    // Dinar (Algeria)
    "د.ج": "DZD",
    "DA": "DZD",

    // Dirham (Morocco)
    "د.م.": "MAD",
    "DH": "MAD",
    "DHS": "MAD",

    // Honduran lempira
    "HONDURAN LEMPIRA": "HNL",

    // Pound, Euro, Yen signs
    "£": "GBP",
    "€": "EUR",
    "₽": "RUB",
    "₪": "ILS",
    // Ambiguous: '¥' = JPY or CNY → treat as null, caller should fallback to preferred
    "¥": "",

    // Ruble aliases
    "RUR": "RUB",
    "РУБ": "RUB",
    "РУБ.": "RUB",

    // Dollar with country letters
    "A$": "AUD",
    "AU$": "AUD",
    "C$": "CAD",
    "CA$": "CAD",
    "S$": "SGD",
    "HK$": "HKD",
    "MOP$": "MOP",
    "MO$": "MOP",
    "NZ$": "NZD",
    "MX$": "MXN",
    "R$": "BRL",

    // Macanese Pataca
    "PATACA": "MOP",
    "PATACAS": "MOP",

    // Jamaica Dollar
    "J$": "JMD",

    // Malawi Kwacha
    "MK": "MWK",

    // Moldovan Leu
    "MOLDOVAN LEU": "MDL",

    // Syrian Pound
    "£S": "SYP",

    // Zambian Kwacha
    "ZK": "ZMW",

    // Kenya Shilling
    "KSH": "KES",
    "KSHS": "KES",

    // Mauritian Rupee
    "MAURITIAN RUPEE": "MUR",
  };

  if (Object.prototype.hasOwnProperty.call(map, upper)) {
    const code = map[upper];
    return code && code.length === 3 ? code : null;
  }

  // Already a plausible 3-letter code
  if (/^[A-Z]{3}$/.test(upper)) {
    return upper;
  }

  return null;
}
