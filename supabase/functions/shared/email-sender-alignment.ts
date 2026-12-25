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

interface AuthenticationResult {
  method: string;
  result: string;
  properties: Map<string, string>;
}

/**
 * Compares the passing checks of an email with the domain of its From address
 * (DMARC alignment). Resend's own verdicts (`authentication`) come from the
 * receiving server; the sender can write any header, so with those verdicts a
 * header alone never confirms a sender.
 *
 * Domains must be equal. That `mail.example.com` and `example.com` are one
 * organisation can only be told with the public suffix list, which the
 * receiving server uses for its DMARC result: such mail is `aligned` when
 * DMARC passed and `unaligned` otherwise.
 */
export function checkInboundSender(params: {
  /** The From address the account was found by. */
  senderEmail: string;
  headers?: Record<string, unknown> | null;
  /** `authentication` of Resend's received email: spf, dkim, dmarc. */
  authentication?: Record<string, unknown> | null;
}): InboundSenderCheck {
  const { senderEmail, headers, authentication } = params;
  const servers: string[] = [];
  const results = headerValues(headers, "authentication-results").flatMap(
    (value) => parseAuthenticationResults(value, servers),
  );
  const relayedResults = headerValues(
    headers,
    "arc-authentication-results",
  ).flatMap((value) => parseAuthenticationResults(value));
  const receivedSpf = headerValues(headers, "received-spf").map((value) =>
    headerWords(value, ";")[0]?.toLowerCase()
  );
  if (
    ![
      ...[...results, ...relayedResults].map(({ result }) => result),
      ...receivedSpf,
      ...Object.values(authentication ?? {}),
    ].includes("pass")
  ) {
    return "failed";
  }

  // The header has the address the checks were about.
  const senderDomain = dnsName(senderEmail);
  const [fromHeader = senderEmail] = headerValues(headers, "from");
  const from = senderAddress(fromHeader);
  if (
    senderDomain === null ||
    from === null ||
    dnsName(from) !== senderDomain ||
    localPart(from) !== localPart(senderEmail)
  ) {
    return "unaligned";
  }

  /** Whether one of these checks gave `result` for the From domain. */
  const hasResult = (result: string, ...methods: string[]) =>
    results.some((check) =>
      check.result === result &&
      methods.includes(check.method) &&
      checkedDomain(check) === senderDomain
    );
  if (authentication) {
    if (authentication.dmarc === "pass") return "aligned";
    // Without a DMARC record DMARC is "gray", and Resend passes DKIM only for
    // the From domain. "gray" can also mean several From addresses, so the
    // header must name the same signer.
    return authentication.dmarc !== "fail" &&
        authentication.dkim === "pass" &&
        hasResult("pass", "dkim")
      ? "aligned"
      : "unaligned";
  }
  // Of two servers' results the sender may have written one.
  return servers.length <= 1 &&
      !hasResult("fail", "dmarc") &&
      hasResult("pass", "dmarc", "dkim", "spf")
    ? "aligned"
    : "unaligned";
}

/**
 * The address of a From value with one mailbox, null otherwise. Quoted names
 * and comments are text, never an address.
 */
export function senderAddress(from: unknown): string | null {
  if (typeof from !== "string") return null;
  const bracketed: string[] = [];
  const bare: string[] = [];
  let address: string | null = null; // inside "<...>"
  for (const word of headerWords(from, "<>,;:")) {
    if (word === "<") address = "";
    else if (word === ">") {
      if (address !== null) bracketed.push(address);
      address = null;
    } else if (address !== null) address += word;
    else if (!word.endsWith('"') && normalizeEmailAddress(word)) {
      bare.push(word);
    }
  }
  const addresses = bracketed.length > 0 ? bracketed : bare;
  return addresses.length === 1 ? normalizeEmailAddress(addresses[0]) : null;
}

/** The domain a result is about; null when it names none. */
function checkedDomain({ method, properties }: AuthenticationResult) {
  const value = method === "dmarc"
    ? properties.get("header.from")
    : method === "dkim"
    ? (properties.get("header.d") ?? properties.get("header.i"))
    : (properties.get("smtp.mailfrom") ?? properties.get("envelope-from"));
  return value === undefined ? null : dnsName(value);
}

/** Reads an Authentication-Results value (RFC 8601), one entry per check. */
function parseAuthenticationResults(
  value: string,
  servers: string[] = [],
): AuthenticationResult[] {
  const parts: string[][] = [[]];
  for (const word of headerWords(value, ";")) {
    if (word === ";") parts.push([]);
    else parts.at(-1)!.push(word);
  }
  const results: AuthenticationResult[] = [];
  for (const words of parts) {
    const pairs = keyValuePairs(words);
    if (pairs.length === 0) {
      // A part without a result names the server that did the checks.
      const [server] = words;
      if (server && !server.includes("=") && server.toLowerCase() !== "none") {
        servers.push(server);
      }
      continue;
    }
    const [[key, result], ...properties] = pairs;
    const previous = results.at(-1);
    // Amazon SES, which receives for Resend, gives the SPF domain as a part of
    // its own: "spf=pass (...) client-ip=...; envelope-from=...; helo=...".
    if (key === "envelope-from" && previous?.method === "spf") {
      previous.properties.set(key, result);
      continue;
    }
    results.push({
      method: key.split("/")[0],
      result: result.toLowerCase(),
      properties: new Map(properties),
    });
  }
  return results.filter(({ method }) => SENDER_CHECKS.includes(method));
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
