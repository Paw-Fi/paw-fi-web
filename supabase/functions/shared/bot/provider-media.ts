/// <reference lib="deno.ns" />

// How fetching an attachment from a messaging provider (Telegram, Twilio)
// fails, as a classified tool error (shared/bot/tool-errors.ts). A rate
// limit, a server error or a request that never completed can pass on a
// later attempt; any other refusal is a defect in the request or the bot's
// configuration. Diagnostics hold the provider's status and its sanitized
// description, never a URL (it can carry credentials) or user content.

import { sanitizeProviderDescription } from "./error-reporting.ts";
import {
  type BotToolError,
  toolFailure,
  toolRefusal,
  toolTransientFailure,
} from "./tool-errors.ts";

export interface ProviderFetchStage {
  provider: "telegram" | "twilio";
  stage: string;
  /** What the model is told; the same for every failure of this stage. */
  message: string;
}

/** Reads the provider's error description from a JSON body, if any. */
async function readDescription(
  response: Response,
): Promise<string | undefined> {
  try {
    const payload = await response.json();
    return sanitizeProviderDescription(
      payload?.description ?? payload?.message,
    );
  } catch {
    return undefined;
  }
}

export async function providerResponseFailure(
  response: Response,
  stage: ProviderFetchStage,
): Promise<BotToolError> {
  const description = await readDescription(response);
  const diagnostics = {
    provider: stage.provider,
    stage: stage.stage,
    status: response.status,
    ...(description ? { provider_error: description } : {}),
  };
  const code = stage.provider.toUpperCase();
  return response.status === 429 || response.status >= 500
    ? toolTransientFailure(
      `${code}_MEDIA_UNAVAILABLE`,
      stage.message,
      diagnostics,
    )
    : toolFailure(`${code}_MEDIA_FAILED`, stage.message, diagnostics);
}

/** A request that did not complete. Its message is not kept. */
export function providerNetworkFailure(
  error: unknown,
  stage: ProviderFetchStage,
): BotToolError {
  const name = (error as { name?: unknown } | null)?.name;
  return toolTransientFailure(
    `${stage.provider.toUpperCase()}_MEDIA_UNREACHABLE`,
    stage.message,
    {
      provider: stage.provider,
      stage: stage.stage,
      error_name: typeof name === "string" ? name.slice(0, 40) : "unknown",
    },
  );
}

/** A provider answered successfully but not with what it documents. */
export function providerContractFailure(
  status: number,
  description: unknown,
  stage: ProviderFetchStage,
): BotToolError {
  const text = sanitizeProviderDescription(description);
  return toolFailure(
    `${stage.provider.toUpperCase()}_MEDIA_FAILED`,
    stage.message,
    {
      provider: stage.provider,
      stage: stage.stage,
      status,
      ...(text ? { provider_error: text } : {}),
    },
  );
}

/** A response body's bytes, or a transient failure if reading it broke. */
export async function readProviderBytes(
  response: Response,
  stage: ProviderFetchStage,
): Promise<Uint8Array | BotToolError> {
  try {
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    return providerNetworkFailure(error, stage);
  }
}

/** True for a failure value returned by the media helpers. */
export function isMediaFetchError(value: unknown): value is BotToolError {
  return (
    !!value &&
    typeof value === "object" &&
    !(value instanceof Uint8Array) &&
    typeof (value as { error?: unknown }).error === "string"
  );
}

const TWILIO_DOWNLOAD: ProviderFetchStage = {
  provider: "twilio",
  stage: "download",
  message: "Failed to download the attachment. Ask the user to resend it.",
};

/**
 * Downloads a Twilio media URL from the signed webhook. A missing URL or an
 * oversized file is a refusal; missing credentials are a configuration
 * defect.
 */
export async function downloadTwilioMedia(params: {
  index: number;
  mediaUrl: string | undefined;
  accountSid: string;
  authToken: string;
  maxBytes: number;
  fetchImpl?: typeof fetch;
}): Promise<{ bytes: Uint8Array; contentType: string } | BotToolError> {
  const { index, mediaUrl, accountSid, authToken, maxBytes } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  if (!mediaUrl) {
    return toolRefusal(
      "ATTACHMENT_UNAVAILABLE",
      `Missing MediaUrl${index}. Ask the user to resend the attachment.`,
    );
  }
  if (!accountSid || !authToken) {
    return toolFailure(
      "TWILIO_CREDENTIALS_MISSING",
      "Twilio credentials not configured",
    );
  }
  let response: Response;
  try {
    response = await fetchImpl(mediaUrl, {
      headers: { Authorization: "Basic " + btoa(`${accountSid}:${authToken}`) },
    });
  } catch (error) {
    return providerNetworkFailure(error, TWILIO_DOWNLOAD);
  }
  if (!response.ok) {
    return await providerResponseFailure(response, TWILIO_DOWNLOAD);
  }
  const contentType = (response.headers.get("content-type") || "")
    .split(";")[0]
    .trim();
  const bytes = await readProviderBytes(response, TWILIO_DOWNLOAD);
  if (isMediaFetchError(bytes)) return bytes;
  if (bytes.byteLength > maxBytes) {
    return toolRefusal(
      "ATTACHMENT_TOO_LARGE",
      `Media is too large to process (${bytes.byteLength} bytes).`,
    );
  }
  return { bytes, contentType };
}
