/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

import { handleTwilioSms } from "../twilio-sms-receiver/index.ts";

// The SMS receiver must never write message content or personal data to the
// function logs: no body (which can carry one-time codes), phone numbers,
// location or media URLs. Only identifiers, counts and lengths remain.
Deno.test(
  "twilio-sms-receiver logs no message body, phone number, location or media URL",
  async () => {
    const sensitive = {
      Body: "Your verification code is 482913 for Synthetic Bank",
      From: "+15550001111",
      To: "+15550002222",
      FromCity: "SYNTHETICVILLE",
      FromZip: "99999",
      MediaUrl0: "https://api.twilio.example/Media/MEsynthetic",
    };
    const form = new URLSearchParams({
      MessageSid: "SMsynthetic0001",
      AccountSid: "ACsynthetic0001",
      NumMedia: "1",
      NumSegments: "1",
      MediaContentType0: "image/jpeg",
      ...sensitive,
    });
    const logged: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const originals = methods.map((method) => console[method]);
    for (const method of methods) {
      console[method] = (...args: unknown[]) => {
        logged.push(
          args
            .map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
            .join(" "),
        );
      };
    }
    let response: Response;
    try {
      response = await handleTwilioSms(
        new Request("http://localhost/twilio-sms-receiver", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        }),
      );
    } finally {
      methods.forEach((method, index) => (console[method] = originals[index]));
    }

    assertEquals(response.status, 200);
    assertStringIncludes(await response.text(), "<Response>");
    const output = logged.join("\n");
    assertStringIncludes(
      output,
      "SMsynthetic0001",
      "the message id stays available for diagnostics",
    );
    for (const value of [
      ...Object.values(sensitive),
      "482913",
      "5550001111",
      "5550002222",
    ]) {
      assert(!output.includes(value), `logs must not contain ${value}`);
    }
  },
);
