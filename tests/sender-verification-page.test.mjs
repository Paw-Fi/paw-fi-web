import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { runInNewContext } from "node:vm";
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

async function openPage({ token = "a".repeat(43), hidden = false, responses = [] } = {}) {
  const html = await senderVerificationPage("https://backend.example").text();
  const location = new URL(`https://moneko.io/verify-email-sender#${token}`);
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, new EventTarget()]));
  const document = Object.assign(new EventTarget(), {
    visibilityState: hidden ? "hidden" : "visible", prerendering: hidden,
    getElementById: id => nodes[id], body: { dataset: {} },
  });
  const calls = [];
  runInNewContext(html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)[1], {
    location, history: { replaceState: (_, __, path) => { location.href = new URL(path, location).href; } },
    document, fetch: async (url, init) => {
      calls.push({ url, init });
      return Response.json(responses.shift() ?? { success: true });
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  return { calls, document, nodes, location };
}

test("a pasted fragment is cleared and verified once when the page becomes visible", async () => {
  const { calls, document, nodes, location } = await openPage({ hidden: true });
  assert.equal(calls.length, 0);
  document.prerendering = false;
  document.dispatchEvent(new Event("prerenderingchange"));
  assert.equal(calls.length, 0);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  document.dispatchEvent(new Event("visibilitychange"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(location.hash, "");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://backend.example/functions/v1/email-import-sender-verify");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { token: "a".repeat(43) });
  assert.match(nodes.title.textContent, /verified/i);
});

test("invalid fragments stay local; only a transient failure offers a retry", async () => {
  assert.equal((await openPage({ token: "bad" })).calls.length, 0);
  for (const code of ["INVALID_VERIFICATION_LINK", "VERIFICATION_LINK_EXPIRED"]) {
    const { nodes } = await openPage({ responses: [{ code }] });
    assert.equal(nodes.retry.hidden, true);
    assert.match(nodes.status.textContent, /new verification email/i);
  }
  const { nodes, calls } = await openPage({ responses: [{ success: false }] });
  assert.equal(nodes.retry.hidden, false);
  nodes.retry.dispatchEvent(new Event("click"));
  nodes.retry.dispatchEvent(new Event("click"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.match(nodes.title.textContent, /verified/i);
  assert.equal(nodes.retry.hidden, true);
});

test("a page whose script has not run does not label the email link invalid", async () => {
  const html = await senderVerificationPage("https://backend.example").text();
  const status = html.match(/<p id="status"[^>]*>([^<]+)<\/p>/)[1];
  assert.doesNotMatch(status, /invalid|expired|verified/i);
  assert.match(status, /email/i);
});
