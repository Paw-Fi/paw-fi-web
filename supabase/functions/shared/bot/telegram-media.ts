/// <reference lib="deno.ns" />

// Which Telegram file an analyze_expense call reads, and how fetching it
// fails. The file comes from trusted context only: the attachment of the
// message being answered, or one an earlier server-written message recorded.
// A file id the model made up is never fetched.

import {
  providerContractFailure,
  type ProviderFetchStage,
  providerNetworkFailure,
  providerResponseFailure,
  readProviderBytes,
} from "./provider-media.ts";
import { type BotToolError, toolRefusal } from "./tool-errors.ts";

export type TelegramMediaKind = "image" | "audio" | "file";

export interface TelegramAttachmentRef {
  fileId: string;
  /** Known for the current message's attachment; otherwise from the path. */
  kind?: TelegramMediaKind;
  /** Size Telegram reported with the incoming message. */
  fileSize?: number;
}

interface TelegramFileField {
  file_id?: string;
  file_size?: number;
}

export interface TelegramIncomingMedia {
  photo?: TelegramFileField[];
  document?: TelegramFileField;
  voice?: TelegramFileField;
  audio?: TelegramFileField;
}

export const TELEGRAM_ATTACHMENT_UNAVAILABLE_MESSAGE =
  "That attachment is not available. Ask the user to send it again.";
export const TELEGRAM_ATTACHMENT_TOO_LARGE_MESSAGE =
  "The attachment is too large to process. Ask the user to send a smaller file.";
const FETCH_FAILED_MESSAGE =
  "Could not fetch the Telegram file. Ask the user to resend it.";
const DOWNLOAD_FAILED_MESSAGE =
  "Failed to download the Telegram file. Ask the user to resend it.";

/** The attachment of the message being answered; null without one. */
export function currentTelegramAttachment(
  message: TelegramIncomingMedia | null | undefined,
): TelegramAttachmentRef | null {
  const photo = message?.photo?.[message.photo.length - 1];
  const candidates: Array<[TelegramFileField | undefined, TelegramMediaKind]> =
    [
      [photo, "image"],
      [message?.voice ?? message?.audio, "audio"],
      [message?.document, "file"],
    ];
  for (const [field, kind] of candidates) {
    const fileId = typeof field?.file_id === "string"
      ? field.file_id.trim()
      : "";
    if (!fileId) continue;
    return {
      fileId,
      kind,
      ...(typeof field?.file_size === "number"
        ? { fileSize: field.file_size }
        : {}),
    };
  }
  return null;
}

/** How a server-written message names an attachment's file id. */
export function telegramFileReference(fileId: string): string {
  return `file_id: "${fileId}"`;
}

function requestedFileId(args: Record<string, unknown>): string {
  const media = args.media as Record<string, unknown> | undefined;
  const candidates = [args.telegram_file_id, media?.file_id];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "";
}

function requestedKind(
  args: Record<string, unknown>,
): TelegramMediaKind | undefined {
  const kind = (args.media as Record<string, unknown> | undefined)?.kind;
  return kind === "image" || kind === "audio" || kind === "file"
    ? kind
    : undefined;
}

// User rows of the history are the server-written message contents, which
// record each attachment's file id.
function historyRecordsFile(history: unknown, fileId: string): boolean {
  if (!Array.isArray(history)) return false;
  const reference = telegramFileReference(fileId);
  return history.some(
    (entry) =>
      entry?.role === "user" &&
      Array.isArray(entry.parts) &&
      entry.parts.some(
        (part: { text?: unknown }) =>
          typeof part?.text === "string" && part.text.includes(reference),
      ),
  );
}

/**
 * The attachment an analyze_expense call reads. The current message's
 * attachment always wins; otherwise a file id is used only when the
 * conversation history recorded it. Null when the call asks for no
 * attachment.
 */
export function resolveTelegramAttachment(params: {
  args: Record<string, unknown>;
  current: TelegramAttachmentRef | null;
  history: unknown;
  maxBytes: number;
}): TelegramAttachmentRef | BotToolError | null {
  const { args, current, history, maxBytes } = params;
  const asksForMedia = requestedFileId(args) !== "" ||
    (args.media != null && typeof args.media === "object");
  if (!asksForMedia) return null;
  if (current) {
    if (typeof current.fileSize === "number" && current.fileSize > maxBytes) {
      return toolRefusal(
        "ATTACHMENT_TOO_LARGE",
        TELEGRAM_ATTACHMENT_TOO_LARGE_MESSAGE,
      );
    }
    return current;
  }
  const fileId = requestedFileId(args);
  if (!fileId || !historyRecordsFile(history, fileId)) {
    return toolRefusal(
      "ATTACHMENT_UNAVAILABLE",
      TELEGRAM_ATTACHMENT_UNAVAILABLE_MESSAGE,
    );
  }
  const kind = requestedKind(args);
  return { fileId, ...(kind ? { kind } : {}) };
}

const GET_FILE: ProviderFetchStage = {
  provider: "telegram",
  stage: "getFile",
  message: FETCH_FAILED_MESSAGE,
};
const DOWNLOAD: ProviderFetchStage = {
  provider: "telegram",
  stage: "download",
  message: DOWNLOAD_FAILED_MESSAGE,
};

/** Telegram's path and size for a file, or a classified failure. */
export async function fetchTelegramFileInfo(
  token: string,
  fileId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ filePath: string; fileSize?: number } | BotToolError> {
  const url = `https://api.telegram.org/bot${token}/getFile?file_id=${
    encodeURIComponent(fileId)
  }`;
  let response: Response;
  try {
    response = await fetchImpl(url);
  } catch (error) {
    return providerNetworkFailure(error, GET_FILE);
  }
  if (!response.ok) return await providerResponseFailure(response, GET_FILE);
  let payload: {
    ok?: unknown;
    description?: unknown;
    result?: { file_path?: unknown; file_size?: unknown };
  } | null = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  const filePath = payload?.result?.file_path;
  if (payload?.ok !== true || typeof filePath !== "string" || !filePath) {
    return providerContractFailure(
      response.status,
      payload?.description,
      GET_FILE,
    );
  }
  const fileSize = payload.result?.file_size;
  return {
    filePath,
    ...(typeof fileSize === "number" ? { fileSize } : {}),
  };
}

/** A Telegram file's bytes, or a classified failure. */
export async function downloadTelegramFileBytes(
  token: string,
  filePath: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array | BotToolError> {
  let response: Response;
  try {
    response = await fetchImpl(
      `https://api.telegram.org/file/bot${token}/${filePath}`,
    );
  } catch (error) {
    return providerNetworkFailure(error, DOWNLOAD);
  }
  if (!response.ok) return await providerResponseFailure(response, DOWNLOAD);
  return await readProviderBytes(response, DOWNLOAD);
}
