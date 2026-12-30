// Supabase Edge Function: verify-whatsapp-binding
// Verifies OTP and binds WhatsApp number to user account

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { getCorsHeaders } from "../shared/cors.ts";
import { TWILIO_TEMPLATES } from "../shared/twilio-templates.ts";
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
  // Prefer a contact row that already has a telegram_chat_id (Telegram-first flows).
  const preferred = await supabase
    .from("user_contacts")
    .select(
      "id, user_id, phone_e164, telegram_chat_id, telegram_user_id, whatsapp_user_id, verified",
    )
    .eq("user_id", userId)
    .not("telegram_chat_id", "is", null)
    .order("updated_at", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (preferred.error) {
    console.error(
      "[verify-whatsapp-binding] contact select error",
      preferred.error,
    );
    await reportEdgeFunctionError({
      functionName: "verify-whatsapp-binding",
      error: preferred.error,
      context: { operation: "user_contacts.select_preferred", userId },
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
      "[verify-whatsapp-binding] contact select error",
      fallback.error,
    );
    await reportEdgeFunctionError({
      functionName: "verify-whatsapp-binding",
      error: fallback.error,
      context: { operation: "user_contacts.select_fallback", userId },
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
    console.error("[verify-whatsapp-binding] merge_user_contacts error", error);
    await reportEdgeFunctionError({
      functionName: "verify-whatsapp-binding",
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
      "[verify-whatsapp-binding] merge_user_contacts failed",
      (data as any).error,
    );
    await reportEdgeFunctionError({
      functionName: "verify-whatsapp-binding",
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

/** The last four digits of a phone number: enough to recognise it by. */
function lastDigits(phone: string): string {
  return [...phone].filter((char) => char >= "0" && char <= "9").slice(-4)
    .join("");
}

Deno.serve(withEdgeErrorReporting("verify-whatsapp-binding", async (req: Request) => {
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
  const TWILIO_ACCOUNT_SID = Deno.env.get("TWILIO_ACCOUNT_SID")!;
  const TWILIO_AUTH_TOKEN = Deno.env.get("TWILIO_AUTH_TOKEN")!;
  const TWILIO_MESSAGING_SERVICE_SID = Deno.env.get(
    "TWILIO_MESSAGING_SERVICE_SID",
  );
  // Optional override: if set, include an explicit WhatsApp sender in Twilio
  // template sends (format: whatsapp:+14155238886). This can help avoid certain
  // Messaging Service sender pool constraints.
  const TWILIO_WHATSAPP_FROM = Deno.env.get("TWILIO_WHATSAPP_FROM");

  try {
    const { code, preview } = await req.json();

    // Convert code to string and validate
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

    // Get authenticated user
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
        "verify-whatsapp-binding",
      );

    const nowIso = new Date().toISOString();

    // Find valid verification.
    // Note: we intentionally avoid `.single()` here to handle rare real-world
    // OTP collisions (multiple rows with same 6-digit code).
    const loadCandidates = async (scope: "user" | "public") => {
      let q = supabase
        .from("whatsapp_verifications")
        .select("*")
        .eq("channel", "whatsapp")
        .eq("verification_code", codeStr)
        .eq("verified", false)
        .gt("expires_at", nowIso)
        .order("created_at", { ascending: false })
        .limit(2);

      q = scope === "user" ? q.eq("user_id", user.id) : q.is("user_id", null);

      return await q;
    };

    // Prefer user-scoped rows (app-initiated flows), then fallback to public
    // WhatsApp-initiated rows (user_id is null).
    const userScoped = await loadCandidates("user");
    if (userScoped.error) {
      console.error(
        "Verification lookup (user scope) error:",
        userScoped.error,
      );
    }

    let candidates = (userScoped.data as any[] | null) ?? null;

    if (!candidates || candidates.length === 0) {
      const publicScoped = await loadCandidates("public");
      if (publicScoped.error) {
        console.error(
          "Verification lookup (public scope) error:",
          publicScoped.error,
        );
        await reportEdgeFunctionError({
          functionName: "verify-whatsapp-binding",
          error: publicScoped.error,
          phase: "verification_lookup_public",
          userId: user.id,
          context: { userScopeFailed: !!userScoped.error },
        });
        await returnAttempt();
        return new Response(
          JSON.stringify({ error: "Failed to verify code" }),
          {
            status: 500,
            headers: { ...cors, "Content-Type": "application/json" },
          },
        );
      }
      candidates = (publicScoped.data as any[] | null) ?? null;
    }

    if (!candidates || candidates.length === 0) {
      return new Response(
        JSON.stringify({ error: "Invalid or expired verification code" }),
        {
          status: 400,
          headers: { ...cors, "Content-Type": "application/json" },
        },
      );
    }

    if (candidates.length > 1) {
      // Extremely rare but possible at scale with 6-digit OTPs.
      // Safer to force re-issue than to bind the wrong number.
      await returnAttempt();
      return new Response(
        JSON.stringify({
          error:
            "Verification code collision. Please request a new code in WhatsApp (reply: Start Verification) and try again.",
        }),
        {
          status: 409,
          headers: { ...cors, "Content-Type": "application/json" },
        },
      );
    }

    const verification = candidates[0];

    // If this verification was created for a specific user, ensure the caller matches.
    if (verification.user_id && verification.user_id !== user.id) {
      return new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    // The code is right.
    await returnAttempt();

    // Preview: say which number this code would link, so the app can ask
    // the user first. Nothing is claimed or linked, and only the last digits
    // leave the server.
    if (preview === true) {
      const phoneLastDigits = lastDigits(
        String(verification.phone_e164 || verification.subject || ""),
      );
      if (!phoneLastDigits) {
        return new Response(JSON.stringify({ error: "Missing phone number" }), {
          status: 500,
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ preview: true, phoneLastDigits }),
        {
          status: 200,
          headers: { ...cors, "Content-Type": "application/json" },
        },
      );
    }

    // Claim the verification atomically (idempotent / race-safe).
    const { data: claimedVerification, error: claimError } = await supabase
      .from("whatsapp_verifications")
      .update({
        verified: true,
        user_id: user.id,
      })
      .eq("id", verification.id)
      .eq("verified", false)
      .select("id, phone_e164, subject, user_id")
      .maybeSingle();

    if (claimError) {
      await reportEdgeFunctionError({
        functionName: "verify-whatsapp-binding",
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

    // Bind phone to user in user_contacts
    const phone = (claimedVerification.phone_e164 as string | null) ||
      (claimedVerification.subject as string | null) ||
      (verification.phone_e164 as string | null) ||
      (verification.subject as string | null);
    if (!phone) {
      return new Response(JSON.stringify({ error: "Missing phone number" }), {
        status: 500,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    // Resolve existing rows
    const { data: phoneContact, error: phoneContactError } = await supabase
      .from("user_contacts")
      .select(
        "id, user_id, phone_e164, telegram_chat_id, telegram_user_id, whatsapp_user_id, verified",
      )
      .eq("phone_e164", phone)
      .maybeSingle();

    if (phoneContactError) {
      console.error("Failed to look up phone contact:", phoneContactError);
      await reportEdgeFunctionError({
        functionName: "verify-whatsapp-binding",
        error: phoneContactError,
        context: {
          operation: "user_contacts.select_by_phone",
          userId: user.id,
        },
      });
      return new Response(
        JSON.stringify({ error: "Failed to bind WhatsApp" }),
        {
          status: 500,
          headers: { ...cors, "Content-Type": "application/json" },
        },
      );
    }

    const userContact = await selectBestContactForUser(supabase, user.id);

    // Prefer the phone-bound row as primary (avoids unique phone conflict).
    if (phoneContact?.id) {
      const shouldMergeUserContact = Boolean(
        userContact?.id && userContact.id !== phoneContact.id,
      );
      const updatePhone = await supabase
        .from("user_contacts")
        .update({
          ...(shouldMergeUserContact ? {} : { user_id: user.id }),
          verified: true,
          whatsapp_user_id: phone,
          updated_at: nowIso,
        })
        .eq("id", phoneContact.id);

      if (updatePhone.error) {
        console.error("Failed to bind phone:", updatePhone.error);
        await reportEdgeFunctionError({
          functionName: "verify-whatsapp-binding",
          error: updatePhone.error,
          context: {
            operation: "user_contacts.update_phone_contact",
            userId: user.id,
            contactId: phoneContact.id,
            shouldMergeUserContact,
          },
        });
        return new Response(
          JSON.stringify({ error: "Failed to bind WhatsApp number" }),
          {
            status: 500,
            headers: { ...cors, "Content-Type": "application/json" },
          },
        );
      }

      if (shouldMergeUserContact && userContact?.id) {
        const merged = await mergeContacts(
          supabase,
          phoneContact.id,
          userContact.id,
        );
        if (!merged) {
          return new Response(
            JSON.stringify({ error: "Failed to merge contact records" }),
            {
              status: 500,
              headers: { ...cors, "Content-Type": "application/json" },
            },
          );
        }
      }
    } else if (userContact?.id) {
      // Telegram-first: attach phone to the existing user contact row.
      const res = await supabase
        .from("user_contacts")
        .update({
          phone_e164: phone,
          whatsapp_user_id: phone,
          verified: true,
          updated_at: nowIso,
        })
        .eq("id", userContact.id);

      if (res.error) {
        console.error("Failed to bind phone:", res.error);
        await reportEdgeFunctionError({
          functionName: "verify-whatsapp-binding",
          error: res.error,
          context: {
            operation: "user_contacts.update_existing_user_contact",
            userId: user.id,
            contactId: userContact.id,
          },
        });
        return new Response(
          JSON.stringify({ error: "Failed to bind WhatsApp number" }),
          {
            status: 500,
            headers: { ...cors, "Content-Type": "application/json" },
          },
        );
      }
    } else {
      // First channel being verified.
      const { error: insertError } = await supabase
        .from("user_contacts")
        .upsert(
          {
            phone_e164: phone,
            whatsapp_user_id: phone,
            user_id: user.id,
            verified: true,
            updated_at: nowIso,
          },
          { onConflict: "user_id" },
        );
      if (insertError) {
        console.error("Failed to bind phone:", insertError);
        await reportEdgeFunctionError({
          functionName: "verify-whatsapp-binding",
          error: insertError,
          context: {
            operation: "user_contacts.upsert_first_whatsapp_binding",
            userId: user.id,
          },
        });
        return new Response(
          JSON.stringify({ error: "Failed to bind WhatsApp number" }),
          {
            status: 500,
            headers: { ...cors, "Content-Type": "application/json" },
          },
        );
      }
    }

    // Send onboarding message to WhatsApp after successful verification (best-effort)
    if (!TWILIO_MESSAGING_SERVICE_SID && !TWILIO_WHATSAPP_FROM) {
      console.warn(
        "[verify-whatsapp-binding] Missing TWILIO_MESSAGING_SERVICE_SID and TWILIO_WHATSAPP_FROM; skipping onboarding send",
      );
    } else {
      // The number is linked: the welcome messages leave after the answer.
      await afterAnswer("verify-whatsapp-binding", async () => {
        const twilioUrl =
          `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`;
        const twilioAuth = btoa(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`);

        // Send onboarding message using Twilio Content Template
        const twilioParams: Record<string, string> = {
          To: `whatsapp:${phone}`,
          ContentSid: TWILIO_TEMPLATES.ONBOARDING,
        };
        if (TWILIO_WHATSAPP_FROM) {
          twilioParams.From = TWILIO_WHATSAPP_FROM;
        }
        if (TWILIO_MESSAGING_SERVICE_SID) {
          twilioParams.MessagingServiceSid = TWILIO_MESSAGING_SERVICE_SID;
        }

        const onboardingResponse = await fetch(twilioUrl, {
          method: "POST",
          headers: {
            Authorization: `Basic ${twilioAuth}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams(twilioParams).toString(),
        });

        if (!onboardingResponse.ok) {
          const errorText = await onboardingResponse.text();
          console.error(
            "[verify-whatsapp-binding] Failed to send onboarding template:",
            errorText,
          );
        }

        // Check if user is on free plan and send NON_SUBSCRIBER message
        const { data: subscription } = await supabase
          .from("subscriptions")
          .select("plan, status")
          .eq("user_id", user.id)
          .maybeSingle();

        if (isFreeUser(subscription)) {
          console.log(
            `[verify-whatsapp-binding] User ${user.id} is on free plan, sending NON_SUBSCRIBER template`,
          );

          const nonSubscriberParams: Record<string, string> = {
            To: `whatsapp:${phone}`,
            ContentSid: TWILIO_TEMPLATES.NON_SUBSCRIBER,
          };
          if (TWILIO_WHATSAPP_FROM) {
            nonSubscriberParams.From = TWILIO_WHATSAPP_FROM;
          }
          if (TWILIO_MESSAGING_SERVICE_SID) {
            nonSubscriberParams.MessagingServiceSid =
              TWILIO_MESSAGING_SERVICE_SID;
          }

          const nonSubscriberResponse = await fetch(twilioUrl, {
            method: "POST",
            headers: {
              Authorization: `Basic ${twilioAuth}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams(nonSubscriberParams).toString(),
          });

          if (nonSubscriberResponse.ok) {
            const result = await nonSubscriberResponse.json();
            console.log(
              `[verify-whatsapp-binding] NON_SUBSCRIBER template sent successfully: ${result.sid}`,
            );
          } else {
            const errorText = await nonSubscriberResponse.text();
            console.error(
              `[verify-whatsapp-binding] Failed to send NON_SUBSCRIBER template:`,
              errorText,
            );
          }
        } else {
          console.log(
            `[verify-whatsapp-binding] User ${user.id} is not on free plan, skipping NON_SUBSCRIBER template`,
          );
        }
      });
    }

    return new Response(
      JSON.stringify({
        success: true,
        phone,
        message: "WhatsApp number verified and linked successfully",
      }),
      {
        status: 200,
        headers: { ...cors, "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("Error:", error);
    await reportEdgeFunctionError({
      functionName: "verify-whatsapp-binding",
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
