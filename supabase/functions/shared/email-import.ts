import { htmlToText } from "./email-html-to-text.ts";

export interface ReceivedImportAttachment {
  filename: string;
  contentType: string;
  downloadUrl: string;
  sizeBytes: number | null;
}

export interface EmailImportSenderCandidate {
  userId: string;
  normalizedSenderEmail: string;
  createdAt: string | null;
  source: "default" | "whitelist";
}

interface ReceivedAttachmentLike {
  filename?: string | null;
  content_type?: string | null;
  contentType?: string | null;
  download_url?: string | null;
  downloadUrl?: string | null;
  size?: number | null;
}

const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_INBOUND_EMAIL_TEXT_CHARS = 12000;

export interface ResolvedInboundEmailText {
  text: string;
  source: "plain" | "html" | "none";
}

export function resolveInboundEmailText(params: {
  text?: string | null;
  html?: string | null;
}): ResolvedInboundEmailText {
  const plainText = prepareInboundEmailTextForAnalysis(params.text);
  if (hasMeaningfulInboundEmailText(plainText)) {
    return { text: plainText, source: "plain" };
  }

  const htmlText = typeof params.html === "string"
    ? prepareInboundEmailTextForAnalysis(htmlToText(params.html))
    : "";
  if (hasMeaningfulInboundEmailText(htmlText)) {
    return { text: htmlText, source: "html" };
  }

  return { text: "", source: "none" };
}

/**
 * Preserves the complete visible message for AI analysis. Nested forwards are
 * intentional import content, so only transport artifacts and size are
 * normalized here; forwarded sections and quoted text remain available.
 */
function prepareInboundEmailTextForAnalysis(value?: string | null): string {
  if (typeof value !== "string") return "";
  return removeInboundTransportArtifacts(value.replace(/\r\n?/g, "\n"))
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim()
    .slice(0, MAX_INBOUND_EMAIL_TEXT_CHARS)
    .trim();
}

function hasMeaningfulInboundEmailText(value: string): boolean {
  return /[\p{L}\p{N}\p{Sc}]/u.test(value);
}

function removeInboundTransportArtifacts(value: string): string {
  // These code points are transport placeholders, not user-visible content.
  // deno-lint-ignore no-control-regex
  return value.replace(/[\u0000\u200B-\u200D\uFEFF\uFFFC\uFFFD]/g, "");
}

export function normalizeEmailAddress(value?: string | null): string | null {
  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  if (!trimmed) return null;

  const bracketMatch = trimmed.match(/<([^>]+)>/);
  const candidate = (bracketMatch?.[1] ?? trimmed).trim().toLowerCase();
  if (!SIMPLE_EMAIL_REGEX.test(candidate)) {
    return null;
  }
  return candidate;
}

export function filterSupportedImportAttachments(
  attachments: ReceivedAttachmentLike[],
): ReceivedImportAttachment[] {
  return attachments
    .map((attachment) => {
      const filename = typeof attachment.filename === "string"
        ? attachment.filename.trim()
        : "";
      const contentType = typeof attachment.content_type === "string"
        ? attachment.content_type.trim()
        : typeof attachment.contentType === "string"
        ? attachment.contentType.trim()
        : "";
      const downloadUrl = typeof attachment.download_url === "string"
        ? attachment.download_url.trim()
        : typeof attachment.downloadUrl === "string"
        ? attachment.downloadUrl.trim()
        : "";
      const sizeBytes =
        typeof attachment.size === "number" && attachment.size >= 0
          ? Math.trunc(attachment.size)
          : null;

      return { filename, contentType, downloadUrl, sizeBytes };
    })
    .filter((attachment) => {
      if (!attachment.filename || !attachment.downloadUrl) {
        return false;
      }

      const lowerName = attachment.filename.toLowerCase();
      return (
        /\.pdf$/i.test(lowerName) ||
        /\.csv$/i.test(lowerName) ||
        /\.xlsx$/i.test(lowerName) ||
        /\.xls$/i.test(lowerName) ||
        /application\/pdf/i.test(attachment.contentType) ||
        /text\/csv/i.test(attachment.contentType) ||
        /application\/vnd\.ms-excel/i.test(attachment.contentType) ||
        /spreadsheetml/i.test(attachment.contentType)
      );
    });
}

export function resolveNewestSenderOwner(
  candidates: EmailImportSenderCandidate[],
): EmailImportSenderCandidate | null {
  if (candidates.length === 0) return null;

  const sorted = [...candidates].sort((left, right) => {
    const leftMs = left.createdAt ? Date.parse(left.createdAt) : 0;
    const rightMs = right.createdAt ? Date.parse(right.createdAt) : 0;
    return rightMs - leftMs;
  });

  return sorted[0] ?? null;
}

export function shouldProcessInboundRecipients(
  recipients: string[] | undefined,
  expectedInbox: string,
): boolean {
  const normalizedExpected = normalizeEmailAddress(expectedInbox);
  if (
    !normalizedExpected ||
    !Array.isArray(recipients) ||
    recipients.length === 0
  ) {
    return false;
  }

  return recipients.some(
    (recipient) => normalizeEmailAddress(recipient) === normalizedExpected,
  );
}
