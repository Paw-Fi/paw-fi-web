import type { CategoryEvidence } from "../shared/ai-category-classifier.ts";

interface Payee {
  type: "expense" | "income";
  merchant: string | null;
  raw_text: string | null;
  currency: string;
}

/**
 * What AI is told about a payee: its name, what the bank wrote about it, the
 * direction and the currency, which hints at the country. An amount or a day
 * says little about what was bought, so neither leaves Moneko.
 */
export function bankPaymentForAi(payee: Payee): CategoryEvidence {
  const merchant = withoutPersonalNumbers(payee.merchant ?? "");
  return {
    type: payee.type,
    ...(merchant ? { merchant } : {}),
    description: withoutPersonalNumbers(payee.raw_text ?? ""),
    currency: payee.currency,
  };
}

const LONGEST_SHOP_NUMBER = 4;

/**
 * Accounts, cards, references, phone numbers and email addresses become "…".
 * They can belong to a person and never name a shop. Short numbers stay: they
 * can be part of a name (7-Eleven) or number a branch.
 */
export function withoutPersonalNumbers(text: string): string {
  let result = "";
  // Digits with single separators between them are one number, like an IBAN.
  let number = "";
  const close = () => {
    const digits = [...number].filter(isDigit).length;
    result += digits > LONGEST_SHOP_NUMBER ? "…" : number;
    number = "";
  };
  const characters = [...withoutEmailAddresses(text)];
  characters.forEach((character, index) => {
    const joins =
      number !== "" &&
      isSeparator(character) &&
      isDigit(characters[index + 1] ?? "");
    if (isDigit(character) || joins) {
      number += character;
      return;
    }
    close();
    result += character;
  });
  close();
  return result.trim();
}

function withoutEmailAddresses(text: string): string {
  return text
    .split(" ")
    .map((word) => {
      const at = word.indexOf("@");
      return at > 0 && word.indexOf(".", at) > at + 1 ? "…" : word;
    })
    .join(" ");
}

/** The zero of each script a bank may write numbers in; its nine follow it. */
const ZEROS = ["0", "٠", "۰", "०", "๐", "０"].map((zero) => zero.codePointAt(0)!);

function isDigit(character: string): boolean {
  const code = character.codePointAt(0) ?? -1;
  return ZEROS.some((zero) => code >= zero && code <= zero + 9);
}

function isSeparator(character: string): boolean {
  return [" ", "-", ".", "/"].includes(character);
}
