import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { senderVerificationPage } from "../src/server/sender-verification-page.ts";

test("the verification script opts out of Rocket Loader and is authorized by its exact CSP hash", async () => {
  const response = senderVerificationPage("https://backend.example");
  const html = await response.text();
  const script = html.match(/<script\b([^>]*)>([\s\S]*?)<\/script>/);
  assert.ok(script);
  assert.match(script[1], /\bdata-cfasync="false"/);
  const hash = createHash("sha256").update(script[2]).digest("base64");
  assert.ok(response.headers.get("Content-Security-Policy").split("; ").includes(`script-src 'sha256-${hash}'`));
});

test("a page whose script has not run does not label the email link invalid", async () => {
  const html = await senderVerificationPage("https://backend.example").text();
  const status = html.match(/<p id="status"[^>]*>([^<]+)<\/p>/)[1];
  assert.doesNotMatch(status, /invalid|expired|verified/i);
  assert.match(status, /email/i);
});
