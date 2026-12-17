/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  type EdgeErrorRecord,
  setEdgeErrorTransportForTests,
} from "../shared/edge-error-alert.ts";
import { sendEmail } from "../shared/email-service.ts";

const USER = "00000000-0000-4000-8000-0000000000bb";

Deno.test(
  "a lost email is reported once, classified, without recipient or subject",
  async () => {
    const records: EdgeErrorRecord[] = [];
    const originalFetch = globalThis.fetch;
    const originalTestMode = Deno.env.get("EMAIL_TEST_MODE");
    const originalResendKey = Deno.env.get("RESEND_API_KEY");
    Deno.env.delete("EMAIL_TEST_MODE");
    Deno.env.set("RESEND_API_KEY", "test-resend-key");
    let providerCalls = 0;
    globalThis.fetch = (() => {
      providerCalls += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            name: "validation_error",
            message: "Invalid `to` field: alice.private@example.com",
          }),
          { status: 422, headers: { "Content-Type": "application/json" } },
        ),
      );
    }) as typeof fetch;
    setEdgeErrorTransportForTests(async (record) => {
      records.push(record);
    });

    try {
      const result = await sendEmail({
        to: "alice.private@example.com",
        subject: "Alice, your private statement",
        html: "<p>Private body</p>",
        recipientUserId: USER,
      });

      assertEquals(result.success, false);
      // A final provider refusal is not retried.
      assertEquals(providerCalls, 1);
      assertEquals(records.length, 1);
      const [record] = records;
      assertEquals(record.functionName, "email-service");
      assertEquals(record.severity, "error");
      assertEquals(record.code, "EMAIL_DELIVERY_FAILED");
      assertEquals(record.phase, "resend_send");
      assertEquals(record.retryable, false);
      assertEquals(record.persistence, "not_persisted");
      assertEquals(record.context.providerStatus, 422);
      assertEquals(record.context.attempts, 1);
      assert(record.userHash, "the recipient counts as an affected user");

      const stored = JSON.stringify(record);
      assert(!stored.includes("alice.private@example.com"));
      assert(!stored.includes("private statement"));
      assert(!stored.includes("Private body"));
      assert(!stored.includes(USER));
    } finally {
      globalThis.fetch = originalFetch;
      setEdgeErrorTransportForTests(null);
      if (originalResendKey === undefined) {
        Deno.env.delete("RESEND_API_KEY");
      } else {
        Deno.env.set("RESEND_API_KEY", originalResendKey);
      }
      if (originalTestMode !== undefined) {
        Deno.env.set("EMAIL_TEST_MODE", originalTestMode);
      }
    }
  },
);
