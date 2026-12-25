import { normalizeEmailAddress } from "./email-import.ts";

/**
 * Whether a received email really comes from the address in its From header.
 * - `aligned`: a check that passed belongs to the domain of that address.
 * - `unaligned`: a check passed, but nothing shows it was for that domain.
 *   Anyone can write any From address and pass the checks of their own domain.
 * - `failed`: no check passed.
 */
export type InboundSenderCheck = "aligned" | "unaligned" | "failed";

const SENDER_CHECKS = ["spf", "dkim", "dmarc"];

interface AuthenticationResults {
  /** The servers the value names as the author of its results. */
  servers: string[];
  checks: Array<{
    method: string;
    result: string;
    properties: Map<string, string>;
  }>;
}

/**
 * Compares the passing checks of an email with the domain of its From address
 * (DMARC alignment). Only Resend's own verdicts (`authentication`) confirm a
 * sender: they come from the receiving server, while the sender can write any
 * header.
 *
 * A passed DMARC is this comparison, organisational domains included. For a
 * domain without a DMARC record a signature of exactly that domain counts. SPF
 * alone does not: its verdict leaves out which domain passed.
 */
export function checkInboundSender(params: {
  /** The From value the account was found by (`senderAddress`). */
  from: unknown;
  headers?: Record<string, unknown> | null;
  /** `authentication` of Resend's received email: spf, dkim, dmarc. */
  authentication?: Record<string, unknown> | null;
}): InboundSenderCheck {
  const { headers, authentication } = params;
  const results = headerValues(headers, "authentication-results").map(
    parseAuthenticationResults,
  );
  const relayedResults = headerValues(
    headers,
    "arc-authentication-results",
  ).map(parseAuthenticationResults);
  const receivedSpf = headerValues(headers, "received-spf").map((value) =>
    headerWords(value, ";")[0]?.toLowerCase()
  );
  if (
    ![
      ...[...results, ...relayedResults].flatMap(({ checks }) =>
        checks.map(({ result }) => result)
      ),
      ...receivedSpf,
      ...Object.values(authentication ?? {}),
    ].includes("pass")
  ) {
    return "failed";
  }

  const sender = senderAddress(params.from) ?? "";
  const senderDomain = dnsName(sender);
  // The name in From is free text. Another address in it may be the real one.
  const hasOtherAddress = [params.from, ...headerValues(headers, "from")]
    .flatMap(addressWords)
    .some((word) =>
      dnsName(word) !== senderDomain || localPart(word) !== localPart(sender)
    );
  if (senderDomain === null || hasOtherAddress) return "unaligned";

  if (authentication?.dmarc === "pass") return "aligned";
  // Resend passes DKIM only for the From domain. But a DMARC result is also
  // missing for a mail with several From addresses, and then the signer may be
  // another one of them.
  return authentication?.dkim === "pass" &&
      authentication.dmarc !== "fail" &&
      confirmedSigners(results).includes(senderDomain)
    ? "aligned"
    : "unaligned";
}

/**
 * The address of a From value: the last "<...>", or the whole value. What
 * stands before it is the name, also when it looks like an address.
 */
export function senderAddress(from: unknown): string | null {
  if (typeof from !== "string") return null;
  return normalizeEmailAddress(
    from.slice(Math.max(0, from.lastIndexOf("<"))),
  ) ??
    normalizeEmailAddress(from);
}

/** Every word of a From value with an "@", also in its name or a comment. */
function addressWords(from: unknown): string[] {
  const text = String(from).toLowerCase()
    .replaceAll('"', " ")
    .replaceAll("(", " ")
    .replaceAll(")", " ");
  return headerWords(text, "<>[],;:").filter((word) => word.includes("@"));
}

/**
 * The domains whose signature the receiving server confirmed. Its value names
 * the server. The sender can add values too: of two that name a server nothing
 * says which is the receiving one's.
 */
function confirmedSigners(
  results: AuthenticationResults[],
): Array<string | null> {
  const named = results.filter(({ servers }) => servers.length > 0);
  if (named.flatMap(({ servers }) => servers).length !== 1) return [];
  return named[0].checks
    .filter(({ method, result }) => method === "dkim" && result === "pass")
    .map(({ properties }) =>
      dnsName(properties.get("header.d") ?? properties.get("header.i") ?? "")
    );
}

/** Reads an Authentication-Results value (RFC 8601). */
function parseAuthenticationResults(value: string): AuthenticationResults {
  const parts: string[][] = [[]];
  for (const word of headerWords(value, ";")) {
    if (word === ";") parts.push([]);
    else parts.at(-1)!.push(word);
  }
  const servers: string[] = [];
  const checks: AuthenticationResults["checks"] = [];
  for (const words of parts) {
    const [check, ...properties] = keyValuePairs(words);
    if (check) {
      const [key, result] = check;
      checks.push({
        method: key.split("/")[0],
        result: result.toLowerCase(),
        properties: new Map(properties),
      });
      continue;
    }
    // A part without a result names the server that did the checks.
    const [server] = words;
    if (server && !server.includes("=") && server.toLowerCase() !== "none") {
      servers.push(server);
    }
  }
  return {
    servers,
    checks: checks.filter(({ method }) => SENDER_CHECKS.includes(method)),
  };
}

/** `key=value` words, also with spaces around the equals sign. */
function keyValuePairs(words: string[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  let key = "";
  let isValueNext = false;
  for (const word of words) {
    if (isValueNext) {
      pairs.push([key, word.replaceAll('"', "")]);
      isValueNext = false;
      continue;
    }
    const equals = word.indexOf("=");
    if (equals !== 0) {
      key = (equals < 0 ? word : word.slice(0, equals)).toLowerCase();
    }
    if (equals < 0) continue;
    const value = word.slice(equals + 1).replaceAll('"', "");
    if (value) pairs.push([key, value]);
    else isValueNext = true;
  }
  return pairs;
}

/**
 * The words of a structured header value (RFC 5322) and its separators.
 * Comments are left out; a quoted string never separates and keeps its quotes.
 */
function headerWords(value: string, separators: string): string[] {
  const words: string[] = [];
  let word = "";
  let commentDepth = 0;
  let isQuoted = false;
  const endWord = () => {
    if (word) words.push(word);
    word = "";
  };
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char === "\\" && (isQuoted || commentDepth > 0)) {
      index++; // The next character is text, whatever it is.
    } else if (isQuoted) {
      word += char;
      isQuoted = char !== '"';
    } else if (char === "(") {
      endWord();
      commentDepth++;
    } else if (commentDepth > 0) {
      if (char === ")") commentDepth--;
    } else if (char === '"') {
      word += char;
      isQuoted = true;
    } else if (separators.includes(char)) {
      endWord();
      words.push(char);
    } else if (char.trim() === "") {
      endWord();
    } else {
      word += char;
    }
  }
  endWord();
  return words;
}

function headerValues(
  headers: Record<string, unknown> | null | undefined,
  name: string,
): string[] {
  return Object.entries(headers ?? {})
    .filter(([key]) => key.toLowerCase() === name)
    .flatMap(([, value]) => value)
    .filter((value): value is string => typeof value === "string");
}

function localPart(address: string): string {
  return address.slice(0, address.lastIndexOf("@"));
}

/** The domain of an address or domain as DNS knows it (IDNA, lower case). */
function dnsName(value: string): string | null {
  const domain = value.slice(value.lastIndexOf("@") + 1);
  try {
    const { host, href } = new URL(`https://${domain}`);
    return href === `https://${host}/` && !domain.includes(":") ? host : null;
  } catch {
    return null;
  }
}
