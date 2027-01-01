import assert from "node:assert/strict";
import { createHmac, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from "node:crypto";
import { createServer } from "node:http";

// Deterministic stand-in for the model (Vertex AI generateContent), Resend and
// Firebase HTTP APIs, for live suites only. The runner stages a synthetic service
// account, GEMINI/RESEND keys, a Resend webhook secret and
// MONEKO_LOCAL_AI_STUB_URL / MONEKO_LOCAL_RESEND_STUB_URL =
// http://host.docker.internal:<port>; shared/vertex-ai-chat.ts and
// shared/resend-api.ts accept those URLs only inside the local stack. Functions
// that send pushes are staged with this address in place of Google's. The stub
// listens on the host loopback, never on an external interface.
//
// Model requests are answered structurally (by the tool or reply shape the
// request asks for), never by reading prompt prose. Each scenario registers a
// random marker that appears in its source text, and the script for it:
//
//   const stub = await startProviderStub();
//   const marker = stub.marker();                    // e.g. "QXKTMWRB"
//   stub.model.script(marker, {
//     read: (payload, body) => ({ decision: "ready", items: [...], sourceReview: {...} }),  // interactive reader
//     extract: () => [{ type, amount, currency, ... }],                                // add_transactions
//     review: () => [{ action: "accept", candidate: {...}, reasonCodes: [] }],         // review_email_import
//     categorize: (transaction, allowed) => "groceries",                               // undefined: the generic one
//   });
//   stub.resend.inbound({ text, sentBy, attachments: [{ filename, contentType, body }] }) -> email_id
//                                                    // sentBy: the domain whose checks passed, null for none
//   stub.resend.failNextSend(422);  stub.resend.sent  // POST /emails bodies
//   stub.firebase.isDown = true;  stub.firebase.sent  // messages it accepted
//   const headers = stub.sign(rawBody);              // svix headers for the inbound webhook
//   await stub.close();

const MODEL_BEARER = "moneko-local-ai-stub"; // shared/vertex-ai-chat.ts LOCAL_AI_STUB_ACCESS_TOKEN
const PUSH_BEARER = "moneko-local-firebase-stub"; // what /token hands out
const MARKER_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";

const ACTOR_DOMAIN = "example.test"; // of every From address in these suites

// The checks of a received email as Resend reports them: its own verdicts, and
// the header its receiving server (Amazon SES) writes. A stranger's own domain
// passes SPF and DKIM, but not DMARC for the domain in From.
function receivedChecks(sentBy) {
  const isOwner = sentBy === ACTOR_DOMAIN;
  const spf = sentBy ? "pass" : "fail";
  const dmarc = isOwner ? "pass" : "fail";
  const signature = sentBy ? `dkim=pass header.i=@${sentBy}` : "dkim=none";
  return {
    headers: {
      "authentication-results": `amazonses.com; spf=${spf} (spfCheck: synthetic) client-ip=203.0.113.9; envelope-from=bounce@${
        sentBy ?? "unknown.test"}; helo=mail.test; ${signature}; dmarc=${dmarc} header.from=${ACTOR_DOMAIN};`,
    },
    authentication: { spf, dkim: isOwner ? "pass" : "gray", dmarc },
  };
}

export async function startProviderStub({ port = Number(process.env.MONEKO_LOCAL_PROVIDER_STUB_PORT) } = {}) {
  const resendKey = process.env.MONEKO_LOCAL_RESEND_API_KEY;
  const webhookSecret = process.env.MONEKO_LOCAL_RESEND_WEBHOOK_SECRET;
  assert(resendKey && webhookSecret?.startsWith("whsec_"), "the runner stages synthetic Resend credentials");
  assert(Number.isInteger(port) && port > 1024, "the runner allocates the provider stub port");
  const origin = `http://host.docker.internal:${port}`;
  const pushAccount = JSON.parse(process.env.MONEKO_LOCAL_FIREBASE_SERVICE_ACCOUNT);
  const pushKey = createPublicKey(pushAccount.private_key);

  const scripts = new Map();
  const inbound = new Map();
  const downloads = new Map();
  const requests = [];
  const unhandled = [];
  const sent = [];
  const sendFailures = [];
  const firebase = { sent: [], isDown: false };

  const sameSecret = (left, right) => {
    const a = Buffer.from(String(left ?? ""));
    const b = Buffer.from(String(right ?? ""));
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  };
  const markerIn = (raw) => [...scripts.keys()].find((marker) => raw.includes(marker));
  const candidate = (parts) => ({
    candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  });
  const functionCall = (name, args) => candidate([{ functionCall: { name, args } }]);

  function answerModel(body, raw) {
    const tools = (body.tools ?? []).flatMap((tool) => tool.functionDeclarations ?? []).map(({ name }) => name);
    const firstText = body.contents?.[0]?.parts?.[0]?.text;
    const marker = markerIn(raw);
    const script = marker ? scripts.get(marker) : null;
    if (tools.includes("categorize_transactions")) {
      // The scripted category, else the one the transaction has when it is
      // allowed, else the generic one.
      const input = JSON.parse(firstText);
      const allowed = (type) => (type === "income" ? input.incomeCategories : input.expenseCategories) ?? [];
      const categories = input.transactions.map((transaction) => {
        const list = allowed(transaction.type);
        const category = script?.categorize?.(transaction, list) ?? transaction.category;
        return list.includes(category) ? category : list.includes("other") ? "other" : list[0];
      });
      return { kind: "categorize", marker, reply: functionCall("categorize_transactions", { categories }) };
    }
    if (tools.includes("add_transactions") && script?.extract) {
      return { kind: "extract", marker, reply: functionCall("add_transactions", { items: script.extract() }) };
    }
    if (tools.includes("review_email_import") && script?.review) {
      return { kind: "review", marker, reply: functionCall("review_email_import", { decisions: script.review() }) };
    }
    if (!tools.length && body.generationConfig?.responseMimeType === "application/json" &&
      !body.generationConfig?.responseSchema && script?.read) {
      const payload = JSON.parse(firstText);
      assert(payload && "source" in payload && "context" in payload, "an interactive reading carries source and context");
      return { kind: "read", marker, reply: candidate([{ text: JSON.stringify(script.read(payload, body)) }]) };
    }
    return null;
  }

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, "http://stub.invalid");
      const auth = req.headers.authorization ?? "";
      try {
        if (req.method === "POST" && url.pathname.startsWith("/v1/projects/") && url.pathname.endsWith(":generateContent")) {
          if (!sameSecret(auth, `Bearer ${MODEL_BEARER}`)) return json(res, 401, { error: { code: 401, status: "UNAUTHENTICATED" } });
          const answer = answerModel(JSON.parse(raw), raw);
          if (!answer) {
            unhandled.push({ path: url.pathname, marker: markerIn(raw) ?? null });
            return json(res, 400, { error: { code: 400, status: "INVALID_ARGUMENT", message: "unscripted stub request" } });
          }
          requests.push({ kind: answer.kind, marker: answer.marker ?? null, model: url.pathname.split("/models/")[1] });
          return json(res, 200, answer.reply);
        }
        if (req.method === "POST" && url.pathname === "/token") {
          // As Google: only for a request signed with the service account's key.
          const [header, claims, signature] = (new URLSearchParams(raw).get("assertion") ?? "").split(".");
          return verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), pushKey, Buffer.from(signature ?? "", "base64url"))
            ? json(res, 200, { access_token: PUSH_BEARER, expires_in: 3600, token_type: "Bearer" })
            : json(res, 400, { error: "invalid_grant" });
        }
        if (req.method === "POST" && url.pathname === `/v1/projects/${pushAccount.project_id}/messages:send`) {
          if (!sameSecret(auth, `Bearer ${PUSH_BEARER}`)) return json(res, 401, { error: { code: 401, status: "UNAUTHENTICATED" } });
          if (firebase.isDown) return json(res, 503, { error: { code: 503, status: "UNAVAILABLE" } });
          firebase.sent.push(JSON.parse(raw).message);
          return json(res, 200, { name: `projects/${pushAccount.project_id}/messages/${randomUUID()}` });
        }
        if (url.pathname.startsWith("/attachments/") && req.method === "GET") {
          const file = downloads.get(url.pathname.slice("/attachments/".length));
          if (!file) return json(res, 404, { message: "not found" });
          res.writeHead(200, { "content-type": file.contentType, "content-length": file.body.length });
          return res.end(file.body);
        }
        if (!sameSecret(auth, `Bearer ${resendKey}`)) return json(res, 401, { name: "validation_error", message: "API key is invalid" });
        const receiving = url.pathname.match(/^\/emails\/receiving\/([^/]+)(\/attachments)?$/);
        if (req.method === "GET" && receiving) {
          const email = inbound.get(receiving[1]);
          requests.push({ kind: receiving[2] ? "resend_attachments" : "resend_email", emailId: receiving[1] });
          if (!email) return json(res, 404, { name: "not_found", message: "email not found" });
          return json(res, 200, receiving[2]
            ? { object: "list", data: email.attachments }
            : { object: "email", id: receiving[1], text: email.text, html: email.html, headers: email.headers,
              authentication: email.authentication });
        }
        if (req.method === "POST" && url.pathname === "/emails") {
          const failure = sendFailures.shift();
          const email = JSON.parse(raw);
          if (failure) {
            sent.push({ ...email, failed: failure });
            return json(res, failure, { name: "validation_error", message: "synthetic delivery failure" });
          }
          const id = randomUUID();
          sent.push({ ...email, id, idempotencyKey: req.headers["idempotency-key"] ?? null });
          return json(res, 200, { id });
        }
        unhandled.push({ path: url.pathname, marker: null });
        return json(res, 404, { message: "unknown stub route" });
      } catch (error) {
        unhandled.push({ path: url.pathname, error: String(error?.message ?? error) });
        return json(res, 500, { message: "stub error" });
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  return {
    origin,
    requests,
    unhandled,
    firebase,
    marker: () => Array.from(randomBytes(8), (byte) => MARKER_LETTERS[byte % MARKER_LETTERS.length]).join(""),
    model: {
      script: (marker, script) => scripts.set(marker, script),
    },
    resend: {
      sent,
      failNextSend: (status = 422) => sendFailures.push(status),
      inbound: ({ text = null, html = null, sentBy = ACTOR_DOMAIN, attachments = [] } = {}) => {
        const emailId = randomUUID();
        inbound.set(emailId, {
          text, html, ...receivedChecks(sentBy),
          attachments: attachments.map(({ filename, contentType, body }) => {
            const id = randomUUID();
            downloads.set(id, { contentType, body: Buffer.from(body) });
            return {
              id, filename, content_type: contentType, size: Buffer.byteLength(body),
              download_url: `${origin}/attachments/${id}`,
            };
          }),
        });
        return emailId;
      },
    },
    // Signs a webhook body as Resend (Svix) does.
    sign: (body, { secret = webhookSecret, timestamp = Math.floor(Date.now() / 1000) } = {}) => {
      const id = `msg_${randomUUID()}`;
      const key = Buffer.from(secret.slice("whsec_".length), "base64");
      const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
      return { "svix-id": id, "svix-timestamp": String(timestamp), "svix-signature": `v1,${signature}` };
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
