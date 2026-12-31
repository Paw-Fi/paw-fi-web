import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

import { getCorsHeaders } from "../shared/cors.ts";
import { authenticateUser } from "../shared/auth.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

interface AttachmentPayload {
  base64: string;
  fileName?: string;
  contentType?: string;
}

interface SupportTicketRequest {
  type?: "bug" | "feedback" | "feature_request" | "other";
  message?: string;
  diagnostics?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  attachments?: AttachmentPayload[];
  appVersion?: string;
  platform?: string;
  source?: string;
}

const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB
const BUCKET_ID = "support-attachments";
// A whole report fits in a few characters of Chinese, Japanese or Korean.
const MIN_MESSAGE_LENGTH = 4;
// Sending the same report again within this time is a retry, not a new ticket.
const RETRY_WINDOW_MS = 30 * 60 * 1000;

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const supabaseServiceRoleKey = supabaseSecretKey() ?? "";

const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

serve(withEdgeErrorReporting("support-ticket-create", async (req: Request) => {
  const corsHeaders = getCorsHeaders(req.headers.get("Origin") ?? undefined);

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, corsHeaders);
  }

  let body: SupportTicketRequest;
  try {
    body = ((await req.json()) ?? {}) as SupportTicketRequest;
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders);
  }

  let phase = "authenticate";
  let reportUserId: string | null = null;
  let ticketId: string | null = null;
  try {
    const validationError = validateRequest(body);
    if (validationError) {
      return jsonResponse({ error: validationError }, 400, corsHeaders);
    }

    const authResult = await authenticateUser(req, supabase);
    if (!authResult.success || !authResult.userId) {
      return jsonResponse(
        { error: authResult.error ?? "Authentication failed" },
        authResult.statusCode ?? 401,
        corsHeaders,
      );
    }

    reportUserId = authResult.userId;
    phase = "insert_ticket";
    const type = body.type ?? "bug";
    const message = body.message!.trim();
    const attachments = body.attachments ?? [];
    let ticket = await findStoredAttempt(
      authResult.userId,
      type,
      message,
      attachments,
    );
    if (!ticket) {
      const { data: inserted, error: insertError } = await supabase
        .from("support_tickets")
        .insert({
          user_id: authResult.userId,
          type,
          message,
          diagnostics: body.diagnostics ?? null,
          metadata: body.metadata ?? {},
          app_version: body.appVersion ?? null,
          platform: body.platform ?? null,
          source: body.source ?? "mobile",
        })
        .select("*")
        .single();

      if (insertError || !inserted) {
        console.error("Failed to create support ticket", insertError);
        throw new Error("Unable to create ticket");
      }
      ticket = {
        id: inserted.id,
        status: inserted.status,
        hasAttachments: false,
      };
    }
    ticketId = ticket.id;

    if (attachments.length > 0 && !ticket.hasAttachments) {
      phase = "upload_attachments";
      const uploadResults = await uploadAttachments(
        attachments,
        ticket.id,
        authResult.userId,
      );

      if (uploadResults.length > 0) {
        phase = "record_attachments";
        const { error: attachmentError } = await supabase
          .from("support_ticket_attachments")
          .insert(uploadResults);

        if (attachmentError) {
          console.error("Failed to record ticket attachments", attachmentError);
          throw new Error("Unable to save attachments");
        }
      }
    }

    return jsonResponse(
      { success: true, ticketId: ticket.id, status: ticket.status },
      200,
      corsHeaders,
    );
  } catch (error) {
    console.error("[support-ticket-create] Unexpected error", error);
    // After the ticket row exists, the failure response makes the user
    // resubmit (which completes that ticket), so the report says whether the
    // ticket itself was stored.
    await reportEdgeFunctionError({
      functionName: "support-ticket-create",
      error,
      code: "SUPPORT_TICKET_CREATE_FAILED",
      phase,
      persistence: ticketId ? "persisted" : "not_persisted",
      userId: reportUserId,
      context: { ticketId, ticketPersisted: ticketId !== null },
    });
    return jsonResponse({ error: "Failed to submit ticket" }, 500, corsHeaders);
  }
}));

function validateRequest(payload: SupportTicketRequest): string | null {
  if (!payload.message || typeof payload.message !== "string") {
    return "Message is required";
  }

  if (payload.message.trim().length < MIN_MESSAGE_LENGTH) {
    return `Message must be at least ${MIN_MESSAGE_LENGTH} characters`;
  }

  if (payload.attachments && payload.attachments.length > MAX_ATTACHMENTS) {
    return `You can attach up to ${MAX_ATTACHMENTS} images per ticket`;
  }

  // Reject unusable attachments before the ticket is written, so a client
  // retry cannot leave a ticket behind for every attempt.
  for (const attachment of payload.attachments ?? []) {
    if (!attachment?.base64 || typeof attachment.base64 !== "string") continue;
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64(attachment.base64);
    } catch {
      return "Invalid attachment encoding";
    }
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      return "Each attachment must be smaller than 5 MB";
    }
  }

  return null;
}

/**
 * The ticket an earlier attempt of the same report already stored, when its
 * reply was lost or its attachments failed. Null for a new report, and when
 * this cannot be read: filing twice is better than losing a report.
 */
async function findStoredAttempt(
  userId: string,
  type: string,
  message: string,
  attachments: AttachmentPayload[],
): Promise<{ id: string; status: string; hasAttachments: boolean } | null> {
  const { data: recent } = await supabase
    .from("support_tickets")
    .select("id,status,type,message")
    .eq("user_id", userId)
    .eq("is_resolved", false)
    .gte("created_at", new Date(Date.now() - RETRY_WINDOW_MS).toISOString())
    .order("created_at", { ascending: false })
    .limit(20);
  const stored = recent?.find((ticket) =>
    ticket.type === type && ticket.message === message
  );
  if (!stored) return null;

  const { data: files, error } = await supabase
    .from("support_ticket_attachments")
    .select("file_size_bytes")
    .eq("ticket_id", stored.id);
  if (error) return null;
  const sizes = (values: number[]) => values.sort((a, b) => a - b).join();
  const hasAttachments = files.length > 0;
  // The same text with other pictures is another report.
  if (
    hasAttachments &&
    sizes(files.map((file) => Number(file.file_size_bytes))) !==
      sizes(
        attachments
          .filter((file) => file.base64 && typeof file.base64 === "string")
          .map((file) => decodeBase64(file.base64).byteLength),
      )
  ) {
    return null;
  }
  return { id: stored.id, status: stored.status, hasAttachments };
}

async function uploadAttachments(
  attachments: AttachmentPayload[],
  ticketId: string,
  userId: string,
) {
  const results: {
    ticket_id: string;
    file_path: string;
    content_type: string | null;
    file_size_bytes: number;
  }[] = [];

  for (let index = 0; index < attachments.length; index++) {
    const attachment = attachments[index];
    if (!attachment.base64 || typeof attachment.base64 !== "string") continue;

    const bytes = decodeBase64(attachment.base64);
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error("Each attachment must be smaller than 5 MB");
    }

    const contentType =
      attachment.contentType ?? inferContentType(attachment.fileName);
    const extension = inferExtension(contentType);
    const safeName = sanitizeFileName(
      attachment.fileName ?? `attachment-${index + 1}.${extension}`,
    );

    // Ensure it's saved in a 'tickets/' prefix structure
    const filePath = `tickets/${userId}/${ticketId}/${Date.now()}-${index}-${safeName}`;

    const { error: uploadError } = await supabase.storage
      .from(BUCKET_ID)
      .upload(filePath, bytes, {
        contentType,
        upsert: false,
      });

    if (uploadError) {
      console.error("Failed to upload ticket attachment", uploadError);
      throw new Error("Unable to upload attachment");
    }

    results.push({
      ticket_id: ticketId,
      file_path: filePath,
      content_type: contentType,
      file_size_bytes: bytes.byteLength,
    });
  }

  return results;
}

function decodeBase64(data: string): Uint8Array {
  try {
    const cleaned = data.replace(/^data:[^;]+;base64,/, "");
    return Uint8Array.from(atob(cleaned), (char) => char.charCodeAt(0));
  } catch (_error) {
    throw new Error("Invalid attachment encoding");
  }
}

function inferContentType(fileName?: string): string {
  if (!fileName) return "image/jpeg";
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".heic")) return "image/heic";
  return "image/jpeg";
}

function inferExtension(contentType: string): string {
  switch (contentType) {
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/heic":
      return "heic";
    default:
      return "jpg";
  }
}

function sanitizeFileName(name: string): string {
  return name
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  headers: Record<string, string>,
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}
