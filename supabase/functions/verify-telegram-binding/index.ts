// Supabase Edge Function: verify-telegram-binding
// Verifies OTP and binds Telegram chat to user account

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { getCorsHeaders } from "../shared/cors.ts";
import { isFreeUser } from "../shared/is-free-user.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import {
  beginBotLinkAttempt,
  returnBotLinkAttempt,
  tooManyBotLinkAttemptsResponse,
} from "../shared/bot-link-attempts.ts";
import { createNotificationTranslator } from "../shared/notification-localization.ts";
import { afterAnswer } from "../shared/round-trips.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

interface UserContactRow {
  id: string;
  user_id: string | null;
  phone_e164: string | null;
  telegram_chat_id: string | null;
  telegram_user_id: string | null;
  whatsapp_user_id: string | null;
  verified: boolean | null;
}

async function selectBestContactForUser(
  supabase: any,
  userId: string,
): Promise<UserContactRow | null> {
  // Prefer a contact row that already has a phone_e164 (it is the WhatsApp lookup key).
  const preferred = await supabase
    .from("user_contacts")
    .select(
      "id, user_id, phone_e164, telegram_chat_id, telegram_user_id, whatsapp_user_id, verified",
    )
    .eq("user_id", userId)
    .not("phone_e164", "is", null)
    .order("updated_at", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (preferred.error) {
    console.error(
      "[verify-telegram-binding] contact select error",
      preferred.error,
    );
    await reportEdgeFunctionError({
      functionName: "verify-telegram-binding",
      error: preferred.error,
      userId,
      context: { operation: "user_contacts.select_preferred" },
    });
    return null;
  }
  if (preferred.data) return preferred.data as UserContactRow;

  const fallback = await supabase
    .from("user_contacts")
    .select(
      "id, user_id, phone_e164, telegram_chat_id, telegram_user_id, whatsapp_user_id, verified",
    )
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (fallback.error) {
    console.error(
      "[verify-telegram-binding] contact select error",
      fallback.error,
    );
    await reportEdgeFunctionError({
      functionName: "verify-telegram-binding",
      error: fallback.error,
      userId,
      context: { operation: "user_contacts.select_fallback" },
    });
    return null;
  }
  return (fallback.data as UserContactRow) ?? null;
}

async function mergeContacts(
  supabase: any,
  primaryContactId: string,
  secondaryContactId: string,
): Promise<boolean> {
  const { data, error } = await supabase.rpc("merge_user_contacts", {
    p_primary_contact_id: primaryContactId,
    p_secondary_contact_id: secondaryContactId,
  });

  if (error) {
    console.error("[verify-telegram-binding] merge_user_contacts error", error);
    await reportEdgeFunctionError({
      functionName: "verify-telegram-binding",
      error,
      context: {
        operation: "user_contacts.merge",
        primaryContactId,
        secondaryContactId,
      },
    });
    return false;
  }

  if (data && (data as any).success === false) {
    console.error(
      "[verify-telegram-binding] merge_user_contacts failed",
      (data as any).error,
    );
    await reportEdgeFunctionError({
      functionName: "verify-telegram-binding",
      error: data,
      context: {
        operation: "user_contacts.merge_result",
        primaryContactId,
        secondaryContactId,
      },
    });
    return false;
  }

  return true;
}

async function sendTelegramMessage(
  token: string,
  chatId: number,
  text: string,
) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  return res.ok;
}

async function sendTelegramPhoto(
  token: string,
  chatId: number,
  photoUrl: string,
  caption?: string,
) {
  const url = `https://api.telegram.org/bot${token}/sendPhoto`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      photo: photoUrl,
      ...(caption ? { caption } : {}),
    }),
  });
  return res.ok;
}

/**
 * The chat's name as Telegram shows it: a person's name or a group's title.
 * Null when Telegram does not answer or the chat has no name.
 */
async function loadTelegramChatName(
  token: string,
  chatId: number,
): Promise<string | null> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getChat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId }),
    });
    if (!res.ok) return null;
    const chat = (await res.json())?.result;
    const name = [chat?.title, chat?.first_name, chat?.last_name]
      .filter((part) => typeof part === "string" && part.trim())
      .join(" ");
    if (name) return name;
    return typeof chat?.username === "string" && chat.username
      ? `@${chat.username}`
      : null;
  } catch (error) {
    console.error("Failed to load Telegram chat:", error);
    return null;
  }
}

Deno.serve(withEdgeErrorReporting("verify-telegram-binding", async (req: Request) => {
  const cors = getCorsHeaders(req.headers.get("Origin") ?? undefined);
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey()!;
  const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!;

  try {
    const { code, preview } = await req.json();
    const codeStr = code ? String(code).trim() : "";
    if (!codeStr) {
      return new Response(
        JSON.stringify({ error: "Verification code is required" }),
        {
          status: 400,
          headers: { ...cors, "Content-Type": "application/json" },
        },
      );
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const token = authHeader.replace("Bearer ", "");
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }
    recordEdgeErrorAffectedUser(user.id);

    // Every check of a code takes one of the user's few tries. A wrong code
    // keeps it; a right code, or a failure of ours, gives it back.
    const attempt = await beginBotLinkAttempt(supabase, user.id);
    if (!attempt.allowed) {
      return tooManyBotLinkAttemptsResponse(attempt.retryAfterSeconds, cors);
    }
    const returnAttempt = () =>
      returnBotLinkAttempt(
        supabase,
        attempt.attemptId,
        "verify-telegram-binding",
      );

    const { data: verification, error: verifyError } = await supabase
      .from("whatsapp_verifications")
      .select("*")
      .eq("channel", "telegram")
      .eq("verification_code", codeStr)
      .eq("verified", false)
      .gt("expires_at", new Date().toISOString())
      .single();

    // No row (PGRST116) is a wrong or expired code; anything else is a
    // database failure.
    if (verifyError && verifyError.code !== "PGRST116") {
      await reportEdgeFunctionError({
        functionName: "verify-telegram-binding",
        error: verifyError,
        phase: "verification_lookup",
        userId: user.id,
      });
      await returnAttempt();
    }
    if (verifyError || !verification) {
      return new Response(
        JSON.stringify({ error: "Invalid or expired verification code" }),
        {
          status: 400,
          headers: { ...cors, "Content-Type": "application/json" },
        },
      );
    }

    // The code is right.
    await returnAttempt();

    // Preview: say which chat this code would link, so the app can ask the
    // user first. Nothing is claimed or linked, and only the chat's name
    // leaves the server.
    if (preview === true) {
      const previewChatId = Number(
        String(verification.subject || "").replace("telegram:", ""),
      );
      const chatName = Number.isFinite(previewChatId)
        ? await loadTelegramChatName(TELEGRAM_BOT_TOKEN, previewChatId)
        : null;
      if (!chatName) {
        await reportEdgeFunctionError({
          functionName: "verify-telegram-binding",
          error: new Error("Telegram chat name unavailable"),
          phase: "preview_chat_lookup",
          userId: user.id,
          context: { isValidChatId: Number.isFinite(previewChatId) },
        });
        return new Response(
          JSON.stringify({ error: "Failed to load Telegram chat" }),
          {
            status: 502,
            headers: { ...cors, "Content-Type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ preview: true, chatName }), {
        status: 200,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    const { data: claimedVerification, error: claimError } = await supabase
      .from("whatsapp_verifications")
      .update({ verified: true, user_id: user.id })
      .eq("id", verification.id)
      .eq("verified", false)
      .select("id, subject")
      .maybeSingle();

    if (claimError) {
      await reportEdgeFunctionError({
        functionName: "verify-telegram-binding",
        error: claimError,
        phase: "verification_claim",
        userId: user.id,
      });
    }
    if (claimError || !claimedVerification) {
      return new Response(
        JSON.stringify({ error: "Invalid or expired verification code" }),
        {
          status: 400,
          headers: { ...cors, "Content-Type": "application/json" },
        },
      );
    }

    const subject = String(
      claimedVerification.subject || verification.subject || "",
    );
    const chatId = Number(subject.replace("telegram:", ""));

    let upsertError: unknown = null;
    if (Number.isFinite(chatId)) {
      const chatIdText = String(chatId);
      const { data: chatBinding } = await supabase
        .from("user_contacts")
        .select(
          "id, user_id, phone_e164, telegram_chat_id, telegram_user_id, whatsapp_user_id, verified",
        )
        .eq("telegram_chat_id", chatIdText)
        .maybeSingle();

      const existingContact = await selectBestContactForUser(supabase, user.id);

      // Choose a primary row that already owns phone_e164 (avoids unique conflicts)
      // and merge the other row into it.
      const chatRow = (chatBinding as UserContactRow) ?? null;
      const userRow = existingContact;
      const nowIso = new Date().toISOString();

      if (userRow?.id && chatRow?.id && userRow.id !== chatRow.id) {
        const primary = userRow.phone_e164 ? userRow : chatRow;
        const secondary = primary.id === userRow.id ? chatRow : userRow;

        // Ensure the primary contact is linked and carries the telegram chat id.
        const shouldSetUserIdBeforeMerge = primary.id === userRow.id;
        const updatePrimary = await supabase
          .from("user_contacts")
          .update({
            ...(shouldSetUserIdBeforeMerge ? { user_id: user.id } : {}),
            ...(primary.id === chatRow.id
              ? { telegram_chat_id: chatIdText }
              : {}),
            verified: true,
            updated_at: nowIso,
          })
          .eq("id", primary.id);

        if (updatePrimary.error) {
          upsertError = updatePrimary.error;
        } else {
          const merged = await mergeContacts(
            supabase,
            primary.id,
            secondary.id,
          );
          if (!merged) {
            upsertError = { message: "Failed to merge user contacts" };
          }
        }
      } else if (userRow?.id) {
        // Update existing user contact row (Telegram first/only).
        const res = await supabase
          .from("user_contacts")
          .update({
            telegram_chat_id: chatIdText,
            verified: true,
            updated_at: nowIso,
          })
          .eq("id", userRow.id);
        upsertError = res.error;
      } else if (chatRow?.id) {
        // Allow rebind: attach this chat to the current user.
        const res = await supabase
          .from("user_contacts")
          .update({
            user_id: user.id,
            verified: true,
            updated_at: nowIso,
          })
          .eq("id", chatRow.id);
        upsertError = res.error;
      } else {
        // No contact exists yet; create one for Telegram.
        const res = await supabase.from("user_contacts").upsert(
          {
            user_id: user.id,
            telegram_chat_id: chatIdText,
            verified: true,
            updated_at: nowIso,
          },
          { onConflict: "user_id" },
        );
        upsertError = res.error;
      }
    } else {
      upsertError = { message: "Invalid telegram chat id" };
    }

    if (upsertError) {
      await reportEdgeFunctionError({
        functionName: "verify-telegram-binding",
        error: upsertError,
        userId: user.id,
        context: {
          operation: "user_contacts.bind_telegram",
          isValidChatId: Number.isFinite(chatId),
        },
      });
      return new Response(
        JSON.stringify({ error: "Failed to bind Telegram chat" }),
        {
          status: 500,
          headers: { ...cors, "Content-Type": "application/json" },
        },
      );
    }

    // The chat is linked: the welcome messages leave after the answer.
    await afterAnswer("verify-telegram-binding", async () => {
      if (Number.isFinite(chatId)) {
        const { data: contact } = await supabase
          .from("user_contacts")
          .select("preferred_language")
          .eq("user_id", user.id)
          .order("id", { ascending: false })
          .limit(1)
          .maybeSingle();
        const { t } = createNotificationTranslator(contact?.preferred_language);

        await sendTelegramMessage(
          TELEGRAM_BOT_TOKEN,
          chatId,
          t(
            "👋 Hi! I’m Moneko, your personal budgeting assistant.\n\nSnap a photo of your receipt or\ntype something like “spent 3 on coffee” — I’ll handle the rest!",
          ),
        );

        // Best-effort: include a receipt-upload example image (Telegram supports URL photos).
        await sendTelegramPhoto(
          TELEGRAM_BOT_TOKEN,
          chatId,
          "https://pbopcsmrcykdzbilpilf.supabase.co/storage/v1/object/public/web/Image_20251009092544_21_329.png",
          t(
            "📸 Receipt upload\nLog your expenses by simply snapping a photo of your receipt!",
          ),
        );

        const { data: subscription } = await supabase
          .from("subscriptions")
          .select("plan, status")
          .eq("user_id", user.id)
          .maybeSingle();
        if (isFreeUser(subscription)) {
          await sendTelegramMessage(
            TELEGRAM_BOT_TOKEN,
            chatId,
            t("You’re on the free plan. Moneko Plus unlocks all features."),
          );
        }
      }
    });

    return new Response(
      JSON.stringify({
        success: true,
        message: "Telegram chat verified and linked successfully",
      }),
      {
        status: 200,
        headers: { ...cors, "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("Error:", error);
    await reportEdgeFunctionError({
      functionName: "verify-telegram-binding",
      error,
      phase: "unhandled_exception",
      persistence: "unknown",
    });
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }
}));
