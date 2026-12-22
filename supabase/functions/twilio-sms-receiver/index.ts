import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

interface TwilioSMSWebhookParams {
  MessageSid: string;
  SmsSid: string;
  AccountSid: string;
  MessagingServiceSid?: string;
  From: string;
  To: string;
  Body: string;
  NumMedia: string;
  NumSegments: string;
  // Media parameters (if present)
  MediaContentType0?: string;
  MediaUrl0?: string;
  // Geographic data
  FromCity?: string;
  FromState?: string;
  FromZip?: string;
  FromCountry?: string;
  ToCity?: string;
  ToState?: string;
  ToZip?: string;
  ToCountry?: string;
  // Additional fields
  SmsStatus?: string;
  ApiVersion?: string;
}

export async function handleTwilioSms(req: Request): Promise<Response> {
  // Handle CORS preflight requests
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    if (req.method !== "POST") {
      return new Response(
        JSON.stringify({ error: "Method not allowed" }),
        {
          status: 405,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Parse the form data from Twilio
    const formData = await req.formData();
    const params: Record<string, string> = {};

    // Convert FormData to object
    for (const [key, value] of formData.entries()) {
      params[key] = value.toString();
    }

    // Message content, phone numbers, location and media URLs are personal
    // data (an SMS can carry a one-time code): log identifiers and sizes only.
    console.log("[twilio-sms-receiver] received SMS", {
      messageSid: params.MessageSid ?? null,
      bodyLength: (params.Body ?? "").length,
      numMedia: params.NumMedia ?? null,
      numSegments: params.NumSegments ?? null,
      smsStatus: params.SmsStatus ?? null,
    });

    // Respond to Twilio with TwiML (empty response = no reply)
    // You can uncomment below to send an auto-reply
    const twimlResponse = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
</Response>`;

    // Alternative: Send a reply message
    // const twimlResponse = `<?xml version="1.0" encoding="UTF-8"?>
    // <Response>
    //   <Message>Message received: ${params.Body}</Message>
    // </Response>`;

    return new Response(twimlResponse, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "text/xml",
      },
    });
  } catch (error) {
    console.error("Error processing SMS webhook:", error);
    
    // Always return 200 to Twilio to prevent retries
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?><Response></Response>`,
      {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "text/xml",
        },
      }
    );
  }
}

if (import.meta.main) {
  serve(withEdgeErrorReporting("twilio-sms-receiver", handleTwilioSms));
}
