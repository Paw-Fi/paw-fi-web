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
 * Accounts, cards, references, phone numbers and addresses with an "@" become
 * "…". They can belong to a person and never name a shop. Short numbers stay:
 * they can be part of a name (7-Eleven) or number a branch.
 */
export function withoutPersonalNumbers(text: string): string {
  const characters = [...withoutAddresses(text)];
  let result = "";
  let index = 0;
  while (index < characters.length) {
    if (!DIGITS.has(characters[index])) {
      result += characters[index++];
      continue;
    }
    // Only a letter ends a number: banks write one with any spaces and signs
    // in it, like an IBAN, a phone number, or a day with its time.
    let end = index;
    let digits = 0;
    for (let i = index; i < characters.length; i++) {
      if (DIGITS.has(characters[i])) {
        digits++;
        end = i + 1;
      } else if (isLetter(characters[i])) break;
    }
    result +=
      digits > LONGEST_SHOP_NUMBER
        ? "…"
        : characters.slice(index, end).join("");
    index = end;
  }
  return result.trim();
}

/** Email addresses, and payment addresses like name@bank. */
function withoutAddresses(text: string): string {
  let result = "";
  let word = "";
  const close = () => {
    const at = word.indexOf("@");
    result += at > 0 && at < word.length - 1 ? "…" : word;
    word = "";
  };
  for (const character of text) {
    if (character.trim() && !ADDRESS_ENDS.includes(character)) {
      word += character;
      continue;
    }
    close();
    result += character;
  }
  close();
  return result;
}

const ADDRESS_ENDS = "/\\|*,;:<>()[]";

/** The digits of every script. */
const DIGITS = new Set(
  Intl.supportedValuesOf("numberingSystem").flatMap((system) => [
    ...new Intl.NumberFormat(`en-u-nu-${system}`, {
      useGrouping: false,
    }).format(9876543210),
  ]),
);

const words = new Intl.Segmenter("und", { granularity: "word" });

function isLetter(character: string): boolean {
  const [segment] = words.segment(character);
  return segment.isWordLike === true;
}
