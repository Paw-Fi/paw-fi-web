import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createVertexGenerativeAI } from "../shared/vertex-ai-chat.ts";
import {
  createInteractiveCompletion,
  INTERACTIVE_FALLBACK_MODEL,
  INTERACTIVE_READER_MODEL,
  InteractiveModelResponseError,
  interactiveTiming,
  runInteractiveTransactionAnalysis,
} from "../shared/interactive-transaction-analysis.ts";

// Provider failures, stalls and budgets, with the real completion and a
// mocked clock. Both readings must arrive: a failed one is read by the
// fallback model at once, a stalled one gets a second concurrent attempt and
// then the fallback model.

// The two readings of one entry, and the models that can serve them.
const FIRST = "first";
const SECOND = "second";
const READER = INTERACTIVE_READER_MODEL;
const FALLBACK = INTERACTIVE_FALLBACK_MODEL;
const now = Date.UTC(2026, 10, 5, 0, 0, 0);
const context = {
  userId: "me", defaultSpaceId: "personal", defaultWalletId: null, currency: "JPY",
  date: "2026-11-05", language: "ja", expenseCategories: ["groceries"],
  incomeCategories: ["salary"],
  spaces: [{ id: "personal", name: "Personal", isPortfolio: false, members: [] }],
  wallets: [],
};
const request = {
  version: 1,
  answers: [{ question: "private question", answer: "private answer" }],
};
const payload = { context, answers: request.answers };
const source = {
  text: "private source",
  audio: { data: "YXVkaW8=", contentType: "audio/mpeg" },
};
const reading = {
  decision: "ready",
  sourceReview: { transactionCount: 1, unrepresented: [] },
  items: [{ type: "expense", amount: 500, category: "groceries", explicitFields: ["amount"] }],
};
const busy = (retryAfter, status = 429) =>
  Response.json(
    { error: { message: "private provider error" } },
    {
      status,
      headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
    },
  );
const candidate = (body, extra = {}) =>
  Response.json({
    candidates: [{ content: { parts: [{ text: body }] }, ...extra }],
    usageMetadata: { promptTokenCount: 4310, candidatesTokenCount: 2072 },
  });
const success = () => candidate(JSON.stringify(reading));
const hangs = (signal) =>
  new Promise((_resolve, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  );
const modelOf = (url) => /models\/([^:]+):/.exec(url)[1];

/** `respond(reading, attempt, signal, model)` scripts the provider. */
function fixture(t, respond, options = {}, random = 0.5) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  t.mock.method(Math, "random", () => random);
  const requests = [];
  const diagnostics = [];
  const seen = {};
  const input = options.source ?? source;
  const deadlineAt = options.deadlineAt ?? now + 140000;
  const client = createVertexGenerativeAI({
    project: "test",
    location: "global",
    accessToken: "test",
    requestTimeoutMs: 45000,
    deadlineAt,
    fetchImpl: async (url, init) => {
      const served = modelOf(url);
      const body = JSON.parse(init.body);
      // The second reading is the one told to leave the wording out.
      const model = body.systemInstruction?.parts?.[0]?.text
          ?.includes("Omit description and breakdown")
        ? SECOND
        : FIRST;
      const attempt = seen[model] = (seen[model] ?? 0) + 1;
      requests.push({ model, served, at: Date.now() - now, body });
      return respond(model, attempt, init.signal, served);
    },
  });
  const complete = createInteractiveCompletion(input, client, {
    deadlineAt,
    signal: options.signal,
    onAttempt: (value) => diagnostics.push(value),
  });
  return {
    requests,
    diagnostics,
    calls: () => requests.map(({ model, served, at }) => [model, served, at]),
    run: () => complete("read", READER, payload),
    analyze: () =>
      runInteractiveTransactionAnalysis({
        source: input, request, context, complete,
        timing: { deadlineAt }, signal: options.signal,
      }),
  };
}

const flush = async () => {
  for (let turn = 0; turn < 8; turn++) await setImmediate();
};
/** Advances the mocked clock, letting pending work run every 50 ms. */
async function advance(t, ms) {
  await flush();
  for (let done = 0; done < ms; done += 50) {
    t.mock.timers.tick(Math.min(50, ms - done));
    await flush();
  }
}

// The second reading answers; the first is scripted per attempt.
const firstReading = (first) => (model, attempt, signal, served) =>
  model === SECOND ? success() : first(attempt, signal, served);

for (const [name, failure] of [
  ["HTTP 429", () => busy()],
  ["HTTP 429 with Retry-After", () => busy("9")],
  ["HTTP 503", () => busy(undefined, 503)],
  ["HTTP 400", () => busy(undefined, 400)],
]) {
  test(`a reading that fails with ${name} is read by the fallback model at once, with the exact request`, async (t) => {
    const { requests, diagnostics, calls, analyze } = fixture(
      t,
      firstReading((attempt) => (attempt === 1 ? failure() : success())),
    );
    const result = await analyze();
    assert.equal(result.requireCorrection, false);
    assert.equal(result.approvalPath, "quorum_fallback");
    // No backoff, whatever the failing model's Retry-After says.
    assert.deepEqual(calls(), [[FIRST, READER, 0], [SECOND, READER, 0], [FIRST, FALLBACK, 0]]);
    assert.deepEqual(requests[2].body, requests[0].body);
    assert.equal(JSON.stringify(diagnostics).includes("private"), false);
    assert.equal(JSON.stringify(diagnostics).includes("YXVkaW8="), false);
  });
}

for (const status of [429, 503]) {
  test(`repeated HTTP ${status} on both models stops after one attempt on each`, async (t) => {
    const { requests, analyze } = fixture(t, () => busy(undefined, status));
    await assert.rejects(analyze(), (error) => error.status === status);
    await advance(t, 140000);
    assert.equal(requests.length, 4);
    for (const model of [READER, FALLBACK]) {
      assert.equal(requests.filter((entry) => entry.served === model).length, 2);
    }
  });
}

test("cancellation stops waiting readings without another request", async (t) => {
  const controller = new AbortController();
  const { requests, analyze } = fixture(
    t,
    (_model, _attempt, signal) => hangs(signal),
    { signal: controller.signal },
  );
  const reason = new DOMException("cancelled", "AbortError");
  const rejected = assert.rejects(analyze(), (error) => error === reason);
  await advance(t, 1000);
  controller.abort(reason);
  await rejected;
  await advance(t, 140000);
  // No hedge and no fallback after the request was cancelled.
  assert.equal(requests.length, 2);
});

test("a reading that fails after the deadline is not handed to another model", async (t) => {
  const { requests, analyze } = fixture(
    t,
    firstReading(() => busy()),
    { deadlineAt: now + 500 },
  );
  await assert.rejects(analyze(), /Analysis timed out/);
  assert.equal(requests.length, 2);
});

for (const [name, input] of [["text", { text: "private source" }], ["audio", source]]) {
  test(`one ${name} reading has its own budget and reports a timeout explicitly`, async (t) => {
    const budget = interactiveTiming(input).attemptTimeoutMs;
    let providerSignal;
    const { requests, diagnostics, run } = fixture(t, (_model, _attempt, signal) => {
      providerSignal = signal;
      return hangs(signal);
    }, { source: input });
    const rejected = assert.rejects(run(), /timed out/);
    await advance(t, budget - 50);
    assert.equal(providerSignal.aborted, false);
    await advance(t, 50);
    await rejected;
    assert.equal(providerSignal.aborted, true);
    // The completion never repeats a request on its own.
    assert.equal(requests.length, 1);
    assert.equal(diagnostics[0].errorType, "timeout");
    assert.equal(diagnostics[0].elapsedMs, budget);
  });
}

test("a reading that never arrives gets a second concurrent attempt, and is cancelled once that one answers", async (t) => {
  let stalled;
  const { calls, diagnostics, analyze } = fixture(t, (model, attempt, signal) => {
    if (model !== SECOND || attempt > 1) return success();
    stalled = signal;
    return hangs(signal);
  });
  const result = analyze();
  const { hedgeMs } = interactiveTiming(source);
  await advance(t, hedgeMs);
  assert.equal((await result).approvalPath, "quorum_hedged");
  // The duplicate goes to the usual model, not the slower one.
  assert.deepEqual(calls(), [[FIRST, READER, 0], [SECOND, READER, 0], [SECOND, READER, hedgeMs]]);
  assert.equal(stalled.aborted, true);
  // A reading this request cancelled itself is not a provider failure.
  assert.ok(diagnostics.some((entry) => entry.reading === SECOND && entry.outcome === "cancelled"));
  assert.equal(diagnostics.some((entry) => entry.outcome === "provider_error"), false);
});

test("a reading the usual model never returns is read by the fallback model", async (t) => {
  const { calls, analyze } = fixture(t, (model, _attempt, signal, served) =>
    model === SECOND && served === READER ? hangs(signal) : success()
  );
  const result = analyze();
  const { hedgeMs, fallbackMs } = interactiveTiming(source);
  await advance(t, fallbackMs);
  assert.equal((await result).approvalPath, "quorum_fallback");
  assert.deepEqual(calls(), [
    [FIRST, READER, 0],
    [SECOND, READER, 0],
    [SECOND, READER, hedgeMs],
    [SECOND, FALLBACK, fallbackMs],
  ]);
});

for (const [header, expected] of [
  ["0", 0],
  ["2", 2000],
  ["1.25", 1250],
  [new Date(now + 5000).toUTCString(), 5000],
  [new Date(now - 5000).toUTCString(), 0],
  [undefined, undefined],
  ["", undefined],
  ["-1", undefined],
  ["Infinity", undefined],
  ["nonsense", undefined],
]) {
  test(`Vertex preserves only a valid Retry-After delay: ${header}`, async (t) => {
    t.mock.method(Date, "now", () => now);
    const client = createVertexGenerativeAI({
      project: "test",
      location: "global",
      accessToken: "test",
      fetchImpl: async () => busy(header),
    });
    await assert.rejects(
      client.getGenerativeModel({ model: "test" }).generateContent({}),
      (error) => {
        assert.equal(error.status, 429);
        assert.equal(error.statusCode, 429);
        assert.equal(error.response.status, 429);
        assert.equal(error.retryAfterMs, expected);
        return true;
      },
    );
  });
}

test("malformed JSON is one failed reading: the completion reports it and never retries it itself", async (t) => {
  const { requests, diagnostics, run } = fixture(t, () =>
    candidate('{"decision": private "garbage"'),
  );
  await assert.rejects(run(), InteractiveModelResponseError);
  assert.equal(requests.length, 1);
  assert.deepEqual(
    diagnostics.map(({ model, attempt, outcome }) => ({ model, attempt, outcome })),
    [{ model: READER, attempt: 1, outcome: "invalid_json" }],
  );
  assert.equal(JSON.stringify(diagnostics).includes("private"), false);
  assert.equal(JSON.stringify(diagnostics).includes("garbage"), false);
});

test("malformed JSON from both models remains a structured failure, never approval", async (t) => {
  const { requests, diagnostics, analyze } = fixture(t, () =>
    candidate('{"decision": "ready", "question": "private', { finishReason: "STOP" }),
  );
  await assert.rejects(analyze(), InteractiveModelResponseError);
  assert.equal(requests.length, 4);
  assert.ok(diagnostics.every(({ outcome }) => outcome === "invalid_json"));
  assert.equal(JSON.stringify(diagnostics).includes("private"), false);
});

for (const { name, response, expected } of [
    {
      name: "unterminated object",
      response: () => candidate('{"approved": true, "question": "private answer', { finishReason: "STOP" }),
      expected: {
        responseTextShape: "object_unterminated",
        jsonErrorKind: "unexpected_end",
        finishReason: "STOP",
        candidateCount: 1,
        partCount: 1,
        thoughtPartCount: 0,
        responseTextLength: 46,
      },
    },
    {
      name: "trailing content after a complete object",
      response: () => candidate('{"approved":true}{"private":1}', { finishReason: "STOP" }),
      expected: {
        responseTextShape: "object",
        jsonErrorKind: "trailing_content",
        jsonErrorPosition: 17,
        responseTextLength: 30,
      },
    },
    {
      name: "markdown fence",
      response: () => candidate('```json\n{"approved":true}\n```'),
      expected: { responseTextShape: "fenced", jsonErrorKind: "unexpected_token" },
    },
    {
      name: "blocked candidate without visible text",
      response: () =>
        Response.json({
          candidates: [{ finishReason: "SAFETY", content: { role: "model" } }],
          usageMetadata: { promptTokenCount: 4310, candidatesTokenCount: 2072 },
        }),
      expected: {
        responseTextShape: "empty",
        responseTextLength: 0,
        jsonErrorKind: "unexpected_end",
        finishReason: "SAFETY",
        candidateCount: 1,
        promptTokenCount: 4310,
        candidatesTokenCount: 2072,
      },
    },
    {
      name: "blocked prompt without candidates",
      response: () =>
        Response.json({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }),
      expected: {
        responseTextShape: "empty",
        promptBlockReason: "PROHIBITED_CONTENT",
      },
    },
    {
      name: "thought-only parts and an unlisted finish reason",
      response: () =>
        Response.json({
          candidates: [{
            finishReason: "private reason",
            content: { parts: [{ thought: true, text: "private thinking" }] },
          }],
          promptFeedback: { blockReason: "private reason" },
        }),
      expected: {
        responseTextShape: "empty",
        finishReason: "unknown",
        promptBlockReason: "unknown",
        partCount: 1,
        thoughtPartCount: 1,
      },
    },
]) {
  test(`invalid_json diagnostics distinguish ${name} without exposing content`, async (t) => {
    const { diagnostics, run } = fixture(t, () => response());
    await assert.rejects(run(), InteractiveModelResponseError);
    const [entry] = diagnostics;
    assert.equal(entry.outcome, "invalid_json");
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(entry[key], value, key);
    }
    assert.equal(JSON.stringify(diagnostics).includes("private"), false);
  });
}
