/**
 * Whether a number the model returned was written in the source.
 *
 * This is provenance checking, not understanding: it never works out what a
 * number means, which number is the total, or what language the text is in.
 * It only answers "could this value have been read from these digits?", for
 * every numbering system and separator convention alike. A value spelled out
 * in words has no digits to find and is reported as not found.
 */

const DECIMAL_DIGIT = /^\p{Nd}$/u;

/** Every Unicode decimal digit the runtime's CLDR data knows, as 0-9. */
function readDigitValues(): Map<string, string> {
  const values = new Map<string, string>();
  let systems: string[] = [];
  try {
    systems = Intl.supportedValuesOf("numberingSystem");
  } catch {
    systems = [];
  }
  for (const numberingSystem of systems) {
    try {
      const format = new Intl.NumberFormat("en", {
        numberingSystem,
        useGrouping: false,
      });
      const digits = Array.from({ length: 10 }, (_, value) =>
        format.format(value),
      );
      // Only characters Unicode classifies as decimal digits count. Number
      // characters that are also ordinary words, such as the Han numerals,
      // are left to the model: they are treated as an amount in words.
      if (
        new Set(digits).size === 10 &&
        digits.every((digit) => DECIMAL_DIGIT.test(digit))
      ) {
        digits.forEach((digit, value) => values.set(digit, String(value)));
      }
    } catch {
      // A numbering system the formatter cannot use contributes nothing.
    }
  }
  return values;
}

let digitValues: Map<string, string> | null = null;

/**
 * A character's value 0-9, when it is a decimal digit of any script. Every
 * function that knows currencies loads this module, so the table of the other
 * scripts' digits, which takes long to read, waits for the first of them.
 */
function digitValue(char: string): string | undefined {
  if (char >= "0" && char <= "9") return char;
  if (!DECIMAL_DIGIT.test(char)) return undefined;
  digitValues ??= readDigitValues();
  return digitValues.get(char);
}

/**
 * The text's digits as runs of groups. Consecutive digits form a group; groups
 * separated by at most `maxGap` other characters belong to the same run.
 */
function digitGroupRuns(text: string, maxGap: number): string[][] {
  const runs: string[][] = [];
  let run: string[] = [];
  let gap = 0;
  for (const char of text.normalize("NFKC")) {
    const digit = digitValue(char);
    if (digit === undefined) {
      gap += 1;
      continue;
    }
    if (run.length === 0 || gap > maxGap) {
      if (run.length > 0) runs.push(run);
      run = [digit];
    } else if (gap > 0) {
      run.push(digit);
    } else {
      run[run.length - 1] += digit;
    }
    gap = 0;
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

/**
 * True when `excerpt` is quoted from `source`. Letter case, character width
 * and spacing are ignored; nothing is translated or interpreted.
 */
export function sourceQuotes(source: string, excerpt: string): boolean {
  const normalize = (text: string) =>
    text.normalize("NFKC").split(/\s+/).join(" ").trim().toLocaleLowerCase();
  const quoted = normalize(excerpt);
  return quoted.length > 0 && normalize(source).includes(quoted);
}

/** The text with every decimal digit, of any numbering system, as 0-9. */
export function withAsciiDigits(text: string): string {
  let result = "";
  for (const char of text.normalize("NFKC")) {
    result += digitValue(char) ?? char;
  }
  return result;
}

/** True when the text contains a digit of any numbering system. */
export function sourceHasNumber(text: string): boolean {
  for (const char of text.normalize("NFKC")) {
    if (digitValue(char) !== undefined) return true;
  }
  return false;
}

/** Longest written number considered: 1,000,000,000,000.00 has six groups. */
const MAX_NUMBER_GROUPS = 6;

/**
 * True when some stretch of the source's digits reads as `amount`, taking the
 * single characters between digit groups as either grouping or decimal marks.
 */
export function sourceStatesAmount(text: string, amount: number): boolean {
  if (!Number.isFinite(amount) || amount <= 0) return false;
  const matches = (written: string) =>
    Math.abs(Number(written) - amount) < 0.001;
  for (const run of digitGroupRuns(text, 1)) {
    for (let start = 0; start < run.length; start++) {
      let whole = "";
      for (
        let end = start;
        end < run.length && end - start < MAX_NUMBER_GROUPS;
        end++
      ) {
        if (matches(whole + run[end])) return true;
        if (end > start && matches(`${whole}.${run[end]}`)) return true;
        whole += run[end];
      }
    }
  }
  return false;
}

/**
 * True when the source writes the hour and minute of `time` (HH:MM[:SS]) next
 * to each other, on a 12-hour or 24-hour clock, or the hour alone for a time
 * on the hour.
 */
export function sourceStatesClockTime(text: string, time: string): boolean {
  const [hour, minute] = time.split(":").map(Number);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return false;
  const hours = new Set([hour, hour % 12 === 0 ? 12 : hour % 12]);
  for (const run of digitGroupRuns(text, 3)) {
    for (let index = 0; index < run.length; index++) {
      if (run[index].length > 2 || !hours.has(Number(run[index]))) continue;
      const next = run[index + 1];
      if (
        next === undefined
          ? minute === 0
          : Number(next) === minute && next.length === 2
      )
        return true;
    }
  }
  return false;
}
