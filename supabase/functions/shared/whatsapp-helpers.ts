// Shared WhatsApp helper functions and types

export function buildVerificationPrompt(): string {
  return `🔐 *Account Not Verified*\n\nTo use Moneko, you need to verify your WhatsApp number.\n\n📱 *To get started, simply reply:*\n*Start Verification*\n\nYou'll receive a verification link to connect your account.`;
}

/**
 * Send a plain WhatsApp message (optionally with media) via Twilio REST API.
 */
export async function sendWhatsAppMessage(
  accountSid: string,
  authToken: string,
  from: string,
  to: string,
  body: string,
  mediaUrl?: string,
): Promise<{ success: boolean; messageSid?: string; error?: string }> {
  const fromNumber = from.startsWith("whatsapp:") ? from : `whatsapp:${from}`;
  const toNumber = to.startsWith("whatsapp:") ? to : `whatsapp:${to}`;
  const url =
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
  const authHeader = "Basic " + btoa(`${accountSid}:${authToken}`);
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const formData = new URLSearchParams();
      formData.append("From", fromNumber);
      formData.append("To", toNumber);
      formData.append("Body", body);
      if (mediaUrl) {
        formData.append("MediaUrl", mediaUrl);
      }

      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: formData.toString(),
      });

      if (!response.ok) {
        const errorText = await response.text();
        const shouldRetry = response.status === 429 ||
          (response.status >= 500 && response.status < 600);
        console.error("[sendWhatsAppMessage] Twilio API error:", errorText);
        if (shouldRetry && attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
          continue;
        }
        return {
          success: false,
          error: `Twilio API error: ${response.status}`,
        };
      }

      const result = await response.json();
      console.log(
        "[sendWhatsAppMessage] Message sent successfully:",
        result.sid,
      );
      return { success: true, messageSid: result.sid };
    } catch (error) {
      console.error("[sendWhatsAppMessage] Error:", error);
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
        continue;
      }
      return { success: false, error: String(error) };
    }
  }

  return { success: false, error: "Twilio API send failed" };
}

/**
 * Send a WhatsApp message using Twilio Content Template (ContentSid)
 * IMPORTANT: Our WhatsApp Content Templates must be created/approved as
 * "English (US)" in Twilio. Locale mismatches can fail with 63027.
 * @param accountSid - Twilio Account SID
 * @param authToken - Twilio Auth Token
 * @param from - Sender WhatsApp number (e.g., 'whatsapp:+14155238886')
 * @param to - Recipient WhatsApp number (e.g., 'whatsapp:+12345678901')
 * @param contentSid - Twilio Content Template SID (e.g., 'HXbcabf9507251ad843e0de1400d305a3a')
 * @param contentVariables - Optional JSON string of variables (e.g., '{"1":"value1","2":"value2"}')
 * @returns Promise with message SID or error
 */
export async function sendWhatsAppTemplate(
  accountSid: string,
  authToken: string,
  from: string,
  to: string,
  contentSid: string,
  contentVariables?: string,
  messagingServiceSid?: string,
): Promise<{
  success: boolean;
  messageSid?: string;
  error?: string;
  twilioErrorCode?: number | null;
}> {
  try {
    // Ensure numbers have whatsapp: prefix
    const fromNumber = from.startsWith("whatsapp:") ? from : `whatsapp:${from}`;
    const toNumber = to.startsWith("whatsapp:") ? to : `whatsapp:${to}`;

    // Make request to Twilio Messages API
    const url =
      `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
    const authHeader = "Basic " + btoa(`${accountSid}:${authToken}`);

    const postTemplate = async (useMessagingService: boolean) => {
      const formData = new URLSearchParams();
      formData.append("To", toNumber);
      formData.append("ContentSid", contentSid);
      if (contentVariables) {
        formData.append("ContentVariables", contentVariables);
      }
      // Twilio supports sending with BOTH MessagingServiceSid and From.
      // This avoids requiring the WhatsApp sender to be present in the Messaging
      // Service sender pool while still using a Messaging Service (see Twilio Content
      // Template docs).
      formData.append("From", fromNumber);
      if (useMessagingService && messagingServiceSid) {
        formData.append("MessagingServiceSid", messagingServiceSid);
      }

      console.log(
        "[sendWhatsAppTemplate] sender mode:",
        useMessagingService && messagingServiceSid
          ? "messaging_service+from"
          : "from_number",
      );

      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: formData.toString(),
      });

      const responseText = await response.text();
      let result: any = null;
      try {
        result = responseText ? JSON.parse(responseText) : null;
      } catch {
        result = null;
      }

      return { response, responseText, result };
    };

    let { response, responseText, result } = await postTemplate(
      !!messagingServiceSid,
    );

    if (!response.ok) {
      const errorCode = Number(result?.code ?? result?.error_code ?? NaN);
      const errorMessage = result?.message ||
        result?.error_message ||
        responseText ||
        `Twilio API error: ${response.status}`;
      console.error("[sendWhatsAppTemplate] Twilio API error:", {
        status: response.status,
        errorCode: Number.isFinite(errorCode) ? errorCode : null,
        errorMessage,
        responseText,
      });

      if (
        Number.isFinite(errorCode) &&
        errorCode === 21703 &&
        messagingServiceSid
      ) {
        console.warn(
          "[sendWhatsAppTemplate] Messaging Service send failed (21703); retrying without MessagingServiceSid",
        );
        ({ response, responseText, result } = await postTemplate(false));
        if (!response.ok) {
          const retryCode = Number(result?.code ?? result?.error_code ?? NaN);
          const retryMessage = result?.message ||
            result?.error_message ||
            responseText ||
            `Twilio API error: ${response.status}`;
          return {
            success: false,
            error: retryMessage,
            twilioErrorCode: Number.isFinite(retryCode) ? retryCode : null,
          };
        }
      } else {
        return {
          success: false,
          error: errorMessage,
          twilioErrorCode: Number.isFinite(errorCode) ? errorCode : null,
        };
      }
    }

    const errorCode = Number(result?.error_code ?? result?.code ?? NaN);
    const status = typeof result?.status === "string"
      ? result.status.toLowerCase()
      : "";
    const hasImmediateFailure = Number.isFinite(errorCode) ||
      status === "failed" ||
      status === "undelivered";

    if (hasImmediateFailure) {
      const errorMessage = result?.error_message ||
        result?.message ||
        `Twilio template send failed with status: ${status || "unknown"}`;
      console.error("[sendWhatsAppTemplate] Twilio immediate failure:", {
        sid: result?.sid,
        status,
        errorCode: Number.isFinite(errorCode) ? errorCode : null,
        errorMessage,
      });
      return {
        success: false,
        error: errorMessage,
        twilioErrorCode: Number.isFinite(errorCode) ? errorCode : null,
      };
    }

    console.log(
      "[sendWhatsAppTemplate] Message sent successfully:",
      result?.sid,
    );
    return { success: true, messageSid: result?.sid };
  } catch (error) {
    console.error("[sendWhatsAppTemplate] Error:", error);
    return { success: false, error: String(error) };
  }
}
