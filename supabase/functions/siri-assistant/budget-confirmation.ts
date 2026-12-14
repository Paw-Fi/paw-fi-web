import { type SiriPeriod, SiriResolutionError } from "./request-resolution.ts";

export interface SiriBudgetTarget {
  actor: string;
  spaceId: string;
  period: SiriPeriod;
  currency: string;
  amountCents: number;
}

const encoder = new TextEncoder();
const lifetimeMs = 120_000;

function signingKey(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(`moneko:siri-budget-confirmation:v1:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function makeBudgetConfirmation(
  target: SiriBudgetTarget,
  secret: string,
) {
  const payload = btoa(
    JSON.stringify({ ...target, expiresAt: Date.now() + lifetimeMs }),
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      await signingKey(secret),
      encoder.encode(payload),
    ),
  );
  return `${payload}.${btoa(String.fromCharCode(...signature))}`;
}

export async function readBudgetConfirmation(
  token: unknown,
  actor: string,
  secret: string,
): Promise<SiriBudgetTarget> {
  const invalid = () =>
    new SiriResolutionError("Start the budget request again to confirm it.");
  if (typeof token !== "string" || token.length > 2000) throw invalid();
  const segments = token.split(".");
  if (segments.length !== 2) throw invalid();
  const [payload, signature] = segments;
  try {
    const verified = await crypto.subtle.verify(
      "HMAC",
      await signingKey(secret),
      Uint8Array.from(atob(signature), (character) => character.charCodeAt(0)),
      encoder.encode(payload),
    );
    if (!verified) throw invalid();
    const target = JSON.parse(atob(payload)) as SiriBudgetTarget & {
      expiresAt: number;
    };
    if (target.actor === actor && target.expiresAt > Date.now()) return target;
  } catch {
    throw invalid();
  }
  throw invalid();
}
