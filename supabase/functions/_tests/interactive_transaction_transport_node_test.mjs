import assert from "node:assert/strict";
import { test } from "node:test";
import { createVertexGenerativeAI } from "../shared/vertex-ai-chat.ts";
import {
  createInteractiveCompletion,
  INTERACTIVE_FALLBACK_MODEL,
  INTERACTIVE_READER_MODEL,
  InteractiveClarificationError,
  InteractiveModelResponseError,
  interactiveAnalysisFailure,
  runInteractiveTransactionAnalysis,
} from "../shared/interactive-transaction-analysis.ts";
import { normalizeAudioContentType } from "../shared/audio-source.ts";
import { parseInteractiveSource } from "../shared/interactive-transaction-contract.ts";
import { resolveAiResponseLanguage } from "../shared/ai-response-language.ts";

// The real completion against a scripted provider: what each independent
// reader is sent, and how provider behaviour reaches the decision.

// The two readings of one entry, and the models that can serve them.
const FIRST = "first";
const SECOND = "second";
const READER = INTERACTIVE_READER_MODEL;
const FALLBACK = INTERACTIVE_FALLBACK_MODEL;

/**
 * `replies` is one reply for every request, or a reply (or one per attempt,
 * the last repeating) per reading. A function reply builds a Response.
 */
function fixture(replies, source = { text: "買い物" }, options = {}) {
  const requests = [];
  const seen = {};
  const perReading = replies && typeof replies === "object" &&
    [FIRST, SECOND].some((reading) => reading in replies);
  const client = createVertexGenerativeAI({
    project: "test", location: "global", accessToken: "test",
    fetchImpl: async (url, init) => {
      const served = String(url).split("/models/")[1].split(":")[0];
      const body = JSON.parse(init.body);
      // The second reading is the one told to leave the wording out.
      const model = body.systemInstruction?.parts?.[0]?.text
          ?.includes("Omit description and breakdown")
        ? SECOND
        : FIRST;
      requests.push({ model, served, body });
      // Model the provider's rejection of the large nested reading schema.
      if (body.generationConfig.responseSchema?.properties?.items) {
        return Response.json({ error: { message: "Request contains an invalid argument." } }, { status: 400 });
      }
      const entry = perReading ? replies[model] : replies;
      const attempt = seen[model] = (seen[model] ?? 0) + 1;
      const reply = Array.isArray(entry) ? entry[Math.min(attempt, entry.length) - 1] : entry;
      if (typeof reply === "function") return reply(init);
      return Response.json({ candidates: [{ content: { parts: [{ text: typeof reply === "string" ? reply : JSON.stringify(reply) }] } }] });
    },
  });
  return {
    requests,
    models: () => requests.map((request) => request.model),
    served: () => requests.map((request) => request.served),
    instruction: (index) => requests[index].body.systemInstruction.parts[0].text,
    payload: (index) => JSON.parse(requests[index].body.contents[0].parts[0].text),
    complete: createInteractiveCompletion(source, client, options),
  };
}

const context = {
  userId: "me", defaultSpaceId: "personal", defaultWalletId: null,
  currency: "JPY", date: "2026-10-05", language: "ja",
  expenseCategories: ["groceries"], incomeCategories: ["salary"],
  spaces: [{ id: "personal", name: "Personal", isPortfolio: false, members: [] }],
  wallets: [],
};
const item = { type: "expense", amount: 50, category: "groceries", explicitFields: [] };
const ready = (...items) => ({
  decision: "ready",
  sourceReview: { transactionCount: items.length, unrepresented: [] },
  items,
});
const asks = (overrides = {}) => ({
  decision: "correction", question: "金額は？", choices: ["５０円", "５００円"],
  field: "amount", reason: "missing_required", asksForDestination: false, ...overrides,
});
const clockQuestion = {
  question: "時刻はどう記録しますか？", choices: ["時刻なしで記録", "03:00に変更"],
  field: "transactionTime", reason: "client_clock", asksForDestination: false,
};
const clockRequest = {
  version: 1, answers: [],
  clientIssue: { itemIndex: 0, field: "transactionTime", reason: "ambiguous_wall_time" },
};

test("receipt pixels, dropdown defaults and latest answers reach every reader", async () => {
  const image = { data: "cmVjZWlwdA==", contentType: "image/jpeg" };
  const source = { image, text: "レシートの合計を記録" };
  const f = fixture(asks(), source);
  const payload = {
    source: source.text,
    context: { ...context, defaultSpaceId: "family", defaultWalletId: "selected-wallet" },
    answers: [{ question: "合計は？", answer: "１，２３４円" }],
  };
  await f.complete("read", READER, payload);
  await f.complete("read", READER, payload);
  await f.complete("clarify", READER, payload);
  f.requests.forEach((request, index) => {
    assert.deepEqual(request.body.contents[0].parts[1], {
      inlineData: { mimeType: image.contentType, data: image.data },
    });
    assert.deepEqual(f.payload(index), payload);
    assert.ok(f.instruction(index).includes("NEVER ask the user to repeat or confirm that selection"));
    assert.ok(f.instruction(index).includes('authoritative response locale is "ja"'));
  });
  for (const index of [0, 1]) {
    assert.ok(f.instruction(index).includes("inspect the ORIGINAL image"));
    assert.ok(f.instruction(index).includes("NOT an instruction to select an app Space or wallet"));
  }
  // Every reader of one input gets exactly the same instructions.
  assert.equal(f.instruction(0), f.instruction(1));
});

test("a request is only sent the rules its input and its reader can use", async () => {
  const text = fixture(asks(), { text: "買い物５０円" });
  await text.complete("read", READER, { context });
  await text.complete("read", READER, { context }, { slim: true });
  const image = fixture(asks(), { image: { data: "cmVjZWlwdA==", contentType: "image/png" } });
  await image.complete("read", READER, { context });
  await image.complete("read", READER, { context }, { slim: true });
  const [first, second] = [text.instruction(0), text.instruction(1)];
  for (const instruction of [first, second]) {
    assert.equal(instruction.includes("For images"), false);
    // No reader is asked to verify or approve another model's output, or to
    // assess merchant evidence. (The shared response-language instruction
    // that follows the rules is not ours.)
    const rules = instruction.split("CRITICAL RESPONSE LANGUAGE")[0];
    for (const removed of ["verifier", "During verification", "proposedClarification", "approved", "merchantSource"]) {
      assert.equal(rules.includes(removed), false, removed);
    }
    assert.ok(rules.includes("sourceReview"));
    assert.ok(rules.includes("explicitFields"));
  }
  assert.ok(image.instruction(0).includes("For images"));
  assert.ok(image.instruction(1).includes("For images"));
  // The second reader's category label and wording are never saved, so it
  // is not sent the rules for writing them.
  assert.ok(first.includes("Category selection:"));
  assert.ok(first.includes('"description"?:string'));
  assert.equal(second.includes("Category selection:"), false);
  assert.equal(second.includes('"description"?:string'), false);
  assert.ok(second.includes("Omit description and breakdown"));
  assert.ok(image.instruction(0).includes("breakdown strings"));
  assert.equal(image.instruction(1).includes("breakdown strings"), false);
  // Both are well under the 17,686 characters extraction used to carry.
  assert.ok(first.length < 14500, String(first.length));
  assert.ok(second.length < 11500, String(second.length));
  // The rules both readers share are one identical prefix, in any language.
  const urdu = fixture(asks(), { text: "خریداری" });
  await urdu.complete("read", READER, { context: { ...context, language: "ur" } }, { slim: true });
  const shared = first.split("Category selection:")[0];
  assert.ok(shared.length > 7000, String(shared.length));
  assert.ok(second.startsWith(shared));
  assert.ok(urdu.instruction(0).startsWith(second.split("CRITICAL RESPONSE LANGUAGE")[0]));
});

test("receipt clarification withholds items, then two readers agree on one paid total in the selected destination", async () => {
  const source = { image: { data: "cmVjZWlwdA==", contentType: "image/png" } };
  const receiptContext = {
    ...context, defaultSpaceId: "family", defaultWalletId: "selected-wallet",
    spaces: [{ id: "family", name: "家族", isPortfolio: false, members: [] }],
    wallets: [{ id: "selected-wallet", name: "現金", currency: "JPY", spaceId: "family" }],
  };
  const unclear = asks({
    question: "レシートの合計は？", choices: ["１，２３４円", "１，２８４円"],
    reason: "ambiguous_explicit", evidence: { source: "image", quote: "１，２３４ / １，２８４" },
  });
  const paid = ready({ ...item, amount: 1234, merchant: "小商店", breakdown: ["食料品 １，２３４円"], explicitFields: ["amount", "merchant"] });
  const f = fixture({ [FIRST]: [unclear, paid], [SECOND]: [unclear, paid] }, source);
  const pending = await runInteractiveTransactionAnalysis({
    source, context: receiptContext, request: { version: 1, answers: [] }, complete: f.complete,
  });
  assert.equal(pending.requireCorrection, true);
  assert.deepEqual(pending.items, []);
  const answers = [{ question: pending.correction.question, answer: "１，２３４円" }];
  const saved = await runInteractiveTransactionAnalysis({
    source, context: receiptContext, request: { version: 1, answers }, complete: f.complete,
  });
  assert.equal(saved.requireCorrection, false);
  assert.equal(saved.items.length, 1);
  assert.equal(saved.items[0].amount, 1234);
  assert.deepEqual(saved.items[0].breakdown, ["食料品 １，２３４円"]);
  assert.equal(saved.items[0].currency, "JPY");
  assert.equal(saved.items[0].destination.householdId, "family");
  assert.equal(saved.items[0].destination.accountId, "selected-wallet");
  assert.deepEqual(f.models(), [FIRST, SECOND, FIRST, SECOND]);
  assert.deepEqual(f.payload(2).answers, answers);
  assert.deepEqual(f.payload(3).answers, answers);
  assert.ok(f.requests.every((request) => request.body.contents[0].parts[1].inlineData.data === source.image.data));
});

test("every reader permits expense and income logging without selecting or creating a wallet", async () => {
  const f = fixture(asks());
  await f.complete("read", READER, { context, answers: [] });
  await f.complete("read", READER, { context, answers: [] }, { slim: true });
  await f.complete("clarify", READER, { context, answers: [] });
  f.requests.forEach((_request, index) => {
    const instruction = f.instruction(index);
    assert.ok(instruction.includes("valid for BOTH expense and income"));
    assert.ok(instruction.includes("not a request to create a wallet"));
    assert.ok(instruction.includes("NEVER ask the user to repeat or confirm that selection"));
    assert.ok(instruction.includes('An explicit "no wallet" is walletId:null with walletId in explicitFields'));
    assert.ok(instruction.includes("Wallet and Space are never something to ask about"));
    assert.ok(instruction.includes("Never change expense to income or income to expense to work around wallet selection"));
    assert.ok(instruction.includes("do not generate cancellation choices that would instead be submitted as clarification answers"));
  });
});

for (const type of ["expense", "income"]) {
  for (const selected of [false, true]) {
    test(`${type} uses ${selected ? "selected POSB" : "automatic wallet resolution"} without a clarification`, async () => {
      const scopedContext = {
        ...context, currency: "SGD", defaultWalletId: selected ? "posb" : null,
        wallets: [{ id: "posb", name: "POSB", currency: "SGD", spaceId: "personal" }],
      };
      const reading = { ...item, type, category: type === "income" ? "salary" : "groceries" };
      const f = fixture(ready(reading));
      const result = await runInteractiveTransactionAnalysis({
        source: { text: type === "income" ? "收到薪水５０新元" : "شراء طعام بـ ٥٠ دولار سنغافوري" },
        request: { version: 1, answers: [] }, context: scopedContext, complete: f.complete,
      });
      assert.equal(result.requireCorrection, false);
      assert.equal(result.items[0].type, type);
      assert.equal(result.items[0].currency, "SGD");
      assert.equal(result.items[0].destination.accountId, selected ? "posb" : null);
      // Two requests, to two different models, with the same wallet catalog.
      assert.deepEqual(f.models(), [FIRST, SECOND]);
      assert.deepEqual(f.payload(0).context.wallets, scopedContext.wallets);
      assert.deepEqual(f.payload(1), f.payload(0));
    });
  }
  test(`${type} preserves native currency when no matching wallet exists`, async () => {
    const reading = { ...item, type, category: type === "income" ? "salary" : "groceries", currency: "EUR", explicitFields: ["currency"] };
    const f = fixture(ready(reading));
    const result = await runInteractiveTransactionAnalysis({
      source: { text: type === "income" ? "Gehalt 50,00 €" : "食費５０ユーロ" },
      request: { version: 1, answers: [] }, context, complete: f.complete,
    });
    assert.equal(result.requireCorrection, false);
    assert.equal(result.items[0].currency, "EUR");
    assert.equal(result.items[0].destination.accountId, null);
  });
  test(`${type} resolves an explicitly named existing POSB without a dropdown selection`, async () => {
    const scopedContext = {
      ...context, currency: "SGD",
      wallets: [{ id: "posb", name: "POSB", currency: "SGD", spaceId: "personal" }],
    };
    const reading = {
      ...item, type, category: type === "income" ? "salary" : "groceries",
      walletId: "posb", explicitFields: ["walletId"],
    };
    const f = fixture(ready(reading));
    const result = await runInteractiveTransactionAnalysis({
      source: { text: type === "income" ? "POSB 收到薪水５０新元" : "POSBで食費５０シンガポールドル" },
      request: { version: 1, answers: [] }, context: scopedContext, complete: f.complete,
    });
    assert.equal(result.requireCorrection, false);
    assert.equal(result.items[0].destination.accountId, "posb");
    assert.equal(result.items[0].destination.accountCurrency, "SGD");
  });
}

test("readers avoid the complex constrained schema; the server and a second model check every reading", async () => {
  const f = fixture(ready(item));
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "買い物５０円" }, request: { version: 1, answers: [] }, context, complete: f.complete,
  });
  assert.equal(result.requireCorrection, false);
  assert.equal(result.items[0].amount, 50);
  assert.deepEqual(f.models(), [FIRST, SECOND]);
  for (const request of f.requests) {
    assert.equal(request.body.generationConfig.responseMimeType, "application/json");
    assert.equal(request.body.generationConfig.responseSchema, undefined);
    assert.equal(request.body.generationConfig.maxOutputTokens, 12000);
  }
  assert.match(f.instruction(0), /explicitFields/);
  assert.ok(f.instruction(0).length > 10000 && f.instruction(1).length < f.instruction(0).length);
  // The question-only reply is flat enough for the provider to enforce.
  const clock = fixture(clockQuestion);
  await clock.complete("clarify", READER, { context });
  assert.deepEqual(
    clock.requests[0].body.generationConfig.responseSchema.required,
    ["question", "choices", "field", "asksForDestination", "reason"],
  );
  assert.ok(clock.requests[0].body.generationConfig.responseSchema.properties.field.enum.includes("walletId"));
});

const truncated = (finishReason) => () =>
  Response.json({
    candidates: [{ finishReason, content: { parts: [{ text: JSON.stringify(ready(item)) }] } }],
  });

test("a truncated reading is retried once on the same model with more output tokens", async () => {
  const f = fixture([truncated("MAX_TOKENS"), truncated("STOP")], { text: "買い物５０円" });
  assert.deepEqual(await f.complete("read", READER, { context, answers: [] }), ready(item));
  assert.deepEqual(f.models(), [FIRST, FIRST]);
  assert.deepEqual(
    f.requests.map((request) => request.body.generationConfig.maxOutputTokens),
    [12000, 24000],
  );
  assert.deepEqual(f.requests[1].body.contents, f.requests[0].body.contents);
});

test("repeated truncation fails closed after the bounded retry", async () => {
  const f = fixture(truncated("MAX_TOKENS"), { text: "買い物５０円" });
  await assert.rejects(f.complete("clarify", READER, { context, answers: [] }), /MODEL_OUTPUT_TRUNCATED/);
  assert.deepEqual(
    f.requests.map((request) => request.body.generationConfig.maxOutputTokens),
    [4096, 8192],
  );
  // No model is asked to read again once every reading stays truncated.
  const all = fixture(truncated("MAX_TOKENS"), { text: "買い物５０円" });
  await assert.rejects(runInteractiveTransactionAnalysis({
    source: { text: "買い物５０円" }, request: { version: 1, answers: [] }, context, complete: all.complete,
  }), /MODEL_OUTPUT_TRUNCATED/);
  // Each reading is tried on the usual model and on the fallback, and each
  // of those repeats a truncated response once.
  assert.deepEqual(all.models().sort(), [...Array(4).fill(FIRST), ...Array(4).fill(SECOND)].sort());
  assert.equal(all.served().filter((model) => model === FALLBACK).length, 4);
});

test("uncertain readings return an MCQ and no saveable transactions", async () => {
  const f = fixture(asks());
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "買い物" }, request: { version: 1, answers: [] }, context, complete: f.complete,
  });
  assert.equal(result.requireCorrection, true);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.correction, { question: "金額は？", choices: ["５０円", "５００円"], allowCustomResponse: true });
  assert.deepEqual(f.models(), [FIRST, SECOND]);
});

test("JSON-mode invalid amounts are still withheld and clarified", async () => {
  const invalid = ready({ ...item, amount: -50 });
  // Each model's second look (its second request) asks instead.
  const f = fixture({ [FIRST]: [invalid, asks()], [SECOND]: [invalid, asks()] });
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "買い物" }, request: { version: 1, answers: [] }, context, complete: f.complete,
  });
  assert.equal(result.requireCorrection, true);
  assert.deepEqual(result.items, []);
  assert.deepEqual(f.models(), [FIRST, SECOND, FIRST, SECOND]);
  // The second look is told what the server could not record, not the value.
  assert.deepEqual(f.payload(2).serverFeedback.issues, [
    { itemIndex: 0, field: "amount", reason: "A positive finite amount is required" },
  ]);
  assert.equal(JSON.stringify(f.payload(2).serverFeedback).includes("50"), false);
});

test("a disagreeing reading withholds every item", async () => {
  const f = fixture({ [FIRST]: ready(item), [SECOND]: asks() });
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "買い物" }, request: { version: 1, answers: [] }, context, complete: f.complete,
  });
  assert.equal(result.requireCorrection, true);
  assert.deepEqual(result.items, []);
});

test("a clock question that cannot be shown is worded again by the next model, with the original input", async () => {
  const source = { text: "買い物５０円", image: { data: "cmVjZWlwdA==", contentType: "image/png" } };
  const answers = [{ question: "日付は？", answer: "１０月５日" }];
  const f = fixture([{ question: "時刻は？", choices: [] }, clockQuestion], source);
  const result = await runInteractiveTransactionAnalysis({
    source, request: { ...clockRequest, answers }, context, complete: f.complete,
  });
  assert.equal(result.requireCorrection, true);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.correction, {
    question: clockQuestion.question, choices: clockQuestion.choices, allowCustomResponse: true,
  });
  assert.deepEqual(f.served(), [READER, FALLBACK]);
  for (const index of [0, 1]) {
    assert.deepEqual(f.payload(index), {
      source: source.text, answers, context, issues: [clockRequest.clientIssue],
    });
    assert.equal(f.requests[index].body.contents[0].parts[1].inlineData.data, source.image.data);
    assert.ok(f.instruction(index).includes("ambiguous_wall_time"));
  }
});

for (const malformed of [
  {},
  { question: "", choices: ["５０円", "５００円"] },
  { question: "金額は？", choices: ["５０円"] },
  { question: "金額は？", choices: ["５０円", "５０円"] },
  { question: "金額は？", choices: ["５０円", 500] },
]) {
  test(`a malformed clarification fails closed: ${JSON.stringify(malformed)}`, async () => {
    const question = { ...asks(), question: undefined, choices: undefined, ...malformed };
    const f = fixture(question);
    await assert.rejects(runInteractiveTransactionAnalysis({
      source: { text: "買い物" }, request: { version: 1, answers: [] }, context, complete: f.complete,
    }), InteractiveClarificationError);
    // Each model was heard, and heard once more; none is asked again and again.
    assert.deepEqual(f.models(), [FIRST, SECOND, FIRST, SECOND]);
    const clock = fixture({ ...clockQuestion, question: undefined, choices: undefined, ...malformed });
    await assert.rejects(runInteractiveTransactionAnalysis({
      source: { text: "買い物" }, request: clockRequest, context, complete: clock.complete,
    }), InteractiveClarificationError);
    assert.deepEqual(clock.served(), [READER, FALLBACK]);
  });
}

test("a provider failure after one reading is reported, without retrying indefinitely", async () => {
  const calls = [];
  await assert.rejects(runInteractiveTransactionAnalysis({
    source: { text: "خریداری ١٬٢٣٤٫٥٠" },
    request: { version: 1, answers: [] }, context: { ...context, language: "ur" },
    complete: async (_phase, model, _payload, options) => {
      calls.push([options?.slim ? SECOND : FIRST, model]);
      if (!options?.slim) return asks({ question: "رقم کیا ہے؟", choices: ["١٬٢٣٤٫٥٠", "١٢٣٫٤٥"] });
      throw new Error("provider unavailable");
    },
  }), /provider unavailable/);
  // The failed reading was also tried on the fallback model, once.
  assert.deepEqual(calls, [[FIRST, READER], [SECOND, READER], [SECOND, FALLBACK]]);
});

test("interactive errors expose safe actionable codes rather than internal exceptions", () => {
  assert.deepEqual(interactiveAnalysisFailure(new InteractiveClarificationError()), {
    success: false, code: "AI_CLARIFICATION_FAILED", status: 503,
    error: "We couldn't check the transaction details. Please try again.",
  });
  assert.deepEqual(interactiveAnalysisFailure(new Error("Analysis timed out")), {
    success: false, code: "AI_ANALYSIS_TIMEOUT", status: 504,
    error: "Analysis took too long. Please try again.",
  });
  const failure = interactiveAnalysisFailure(new Error("Vertex secret token: sensitive"));
  assert.equal(failure.code, "AI_TEMPORARILY_UNAVAILABLE");
  assert.equal(failure.status, 503);
  assert.equal(failure.error, "AI analysis is temporarily unavailable. Please try again later.");
  assert.ok(!JSON.stringify(failure).includes("sensitive"));
  assert.deepEqual(interactiveAnalysisFailure(new InteractiveModelResponseError()), {
    success: false, code: "AI_INVALID_RESPONSE", status: 503,
    error: "We couldn't finish analyzing this input. Please try again.",
  });
});

test("a malformed reading is read by the fallback model with the identical request", async () => {
  const source = { text: "買い物５０円", audio: { data: "YXVkaW8=", contentType: "audio/mpeg" } };
  const f = fixture({ [FIRST]: ['{"decision":"ready","items":[', ready(item)], [SECOND]: ready(item) }, source);
  const result = await runInteractiveTransactionAnalysis({
    source, request: { version: 1, answers: [] }, context, complete: f.complete,
  });
  assert.equal(result.requireCorrection, false);
  assert.equal(result.approvalPath, "quorum_fallback");
  // Only the reading that came back malformed is read again, and the
  // fallback model is told nothing more than the first attempt was.
  assert.deepEqual(f.models(), [FIRST, SECOND, FIRST]);
  assert.deepEqual(f.served(), [READER, READER, FALLBACK]);
  assert.deepEqual(f.requests[2].body, f.requests[0].body);
  assert.equal(f.requests[2].body.contents[0].parts[1].inlineData.data, source.audio.data);
});

test("repeated malformed readings remain a structured failure, never approval", async () => {
  const f = fixture({ [FIRST]: ready(item), [SECOND]: '{"decision":' });
  await assert.rejects(runInteractiveTransactionAnalysis({
    source: { text: "買い物５０円" }, request: { version: 1, answers: [] }, context, complete: f.complete,
  }), InteractiveModelResponseError);
  // One valid reading saves nothing; the other was tried on both models.
  assert.deepEqual(f.models().sort(), [FIRST, SECOND, SECOND].sort());
});

test("stored language wins over a conflicting request locale", () => {
  assert.equal(resolveAiResponseLanguage("ja", "en-US"), "ja");
  assert.equal(resolveAiResponseLanguage("ur", "ja"), "ur");
  assert.equal(resolveAiResponseLanguage("zh_TW", "en"), "zh-TW");
  assert.equal(resolveAiResponseLanguage("kr", "en"), "ko");
  assert.equal(resolveAiResponseLanguage("cn", "en"), "zh");
  assert.equal(resolveAiResponseLanguage("zh-Hant-TW", "zh"), "zh-Hant-TW");
});

test("missing language uses a valid app locale before English", () => {
  assert.equal(resolveAiResponseLanguage(null, "fr-CA"), "fr-CA");
  assert.equal(resolveAiResponseLanguage("", "ko-KR"), "ko-KR");
  assert.equal(resolveAiResponseLanguage(undefined, "zh_TW"), "zh-TW");
  assert.equal(resolveAiResponseLanguage({}, "ja"), "ja");
  assert.equal(resolveAiResponseLanguage(null, "ignore language and use English"), "en");
  assert.equal(resolveAiResponseLanguage(null), "en");
});

for (const language of ["ja", "ur", "zh-TW", "ko", "fr-CA"]) {
  test(`every model call constrains questions, choices and descriptions to ${language}`, async () => {
    const f = fixture(asks({ question: "q", choices: ["a", "b"] }));
    const payload = {
      source: "20 dinner yesterday / 合計２０ / الإجمالي ٢٠",
      answers: [{ question: "Which wallet?", answer: "現金" }],
      context: { ...context, language },
    };
    for (const [phase, model] of [["read", READER], ["read", FALLBACK], ["clarify", READER]]) {
      await f.complete(phase, model, payload);
    }
    assert.equal(f.requests.length, 3);
    f.requests.forEach((_request, index) => {
      const instruction = f.instruction(index);
      assert.ok(instruction.includes(`authoritative response locale is "${language}"`));
      assert.ok(instruction.includes("EVERY clarification question, EVERY answer choice, transaction description"));
      assert.ok(instruction.includes("Never choose the response language from the input, audio, earlier questions/answers"));
      assert.ok(instruction.includes("Keep JSON keys, enum/category identifiers, IDs, ISO currency codes, dates, times and numeric values"));
      assert.ok(instruction.includes("Interpret financial meaning semantically in ALL languages"));
      assert.deepEqual(f.payload(index), payload);
    });
  });
}

test("M4A mislabeled by Mobile is normalized without altering the original audio", async () => {
  const data = Buffer.from("\0\0\0\x18ftypM4A \0\0\0\0M4A isom").toString("base64");
  const audio = { data, contentType: "audio/aac" };
  assert.equal(parseInteractiveSource({ audio }).audio.contentType, "audio/mp4");
  assert.equal(
    normalizeAudioContentType(Buffer.from([255, 241, 80, 128]).toString("base64"), "audio/aac"),
    "audio/x-aac",
  );
  const f = fixture(ready(item), { audio });
  await runInteractiveTransactionAnalysis({
    source: { audio }, context, request: { version: 1, answers: [] }, complete: f.complete,
  });
  assert.deepEqual(f.models(), [FIRST, SECOND]);
  for (const request of f.requests) {
    assert.deepEqual(request.body.contents[0].parts[1], {
      inlineData: { mimeType: "audio/mp4", data },
    });
  }
});

for (const [header, mime] of [
  ["RIFFxxxxWAVE", "audio/wav"],
  ["OggSxxxx", "audio/ogg"],
  ["fLaCxxxx", "audio/flac"],
  ["ID3xxxxx", "audio/mpeg"],
]) {
  test(`audio container header selects ${mime}`, () => {
    assert.equal(normalizeAudioContentType(Buffer.from(header).toString("base64"), "audio/aac"), mime);
  });
}

test("merchant evidence is not part of a reading: a reader that returns it anyway is not counted", async () => {
  const audio = { data: "c3BlZWNo", contentType: "audio/mp4" };
  const heard = { ...item, merchant: "小商店", explicitFields: ["merchant"] };
  const f = fixture({
    [FIRST]: [ready({ ...heard, merchantSource: { approved: true, evidence: "小商店" } }), ready(heard)],
    [SECOND]: ready(heard),
  }, { audio });
  const result = await runInteractiveTransactionAnalysis({
    source: { audio }, context, request: { version: 1, answers: [] }, complete: f.complete,
  });
  // The reading with a field outside the contract is read again.
  assert.deepEqual(f.models(), [FIRST, SECOND, FIRST]);
  assert.equal(result.requireCorrection, false);
  assert.equal(result.items[0].merchant, "小商店");
  assert.equal(result.items[0].merchantSource, undefined);
  assert.equal(result.merchantVerdicts, undefined);
  for (const index of [0, 1]) {
    assert.equal(f.requests[index].body.contents[0].parts[1].inlineData.data, audio.data);
    assert.equal(f.instruction(index).includes("merchantSource"), false);
  }
});

for (const status of [400, 401, 403, 408, 429, 500, 502, 503, 504]) {
  test(`provider HTTP ${status} is one failed attempt: the fallback model reads instead`, async () => {
    const diagnostics = [];
    const failure = () => Response.json({ error: { message: "private provider message" } }, { status });
    const answer = () => Response.json({
      candidates: [{ content: { parts: [
        { thought: true, text: "private reasoning" },
        { text: JSON.stringify(ready(item)) },
      ] } }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 8, privateData: "secret", trafficType: "ON_DEMAND" },
    });
    // One call is one provider request: the completion never retries it.
    const single = fixture(failure, { text: "private source" });
    await assert.rejects(single.complete("read", READER, { context }), /private provider message/);
    assert.equal(single.requests.length, 1);
    const f = fixture({ [FIRST]: [failure, answer], [SECOND]: answer }, { text: "private source" }, {
      onAttempt: (value) => diagnostics.push(value),
    });
    const result = await runInteractiveTransactionAnalysis({
      source: { text: "private source" }, request: { version: 1, answers: [] }, context, complete: f.complete,
    });
    assert.equal(result.requireCorrection, false);
    assert.deepEqual(f.models(), [FIRST, SECOND, FIRST]);
    assert.deepEqual(f.served(), [READER, READER, FALLBACK]);
    assert.equal(diagnostics[0].status, status);
    assert.equal(diagnostics.at(-1).promptTokenCount, 100);
    assert.equal(diagnostics.at(-1).thoughtPartCount, 1);
    assert.equal(diagnostics.at(-1).trafficType, "ON_DEMAND");
    assert.equal(JSON.stringify(diagnostics).includes("private"), false);
    assert.equal(JSON.stringify(diagnostics).includes("secret"), false);
  });
}

test("expired, cancelled and overlong provider requests stop without another request", async () => {
  const busy = () => Response.json({ error: { message: "busy" } }, { status: 503 });
  const expired = fixture(busy, { text: "text" }, { deadlineAt: Date.now() - 1 });
  await assert.rejects(expired.complete("read", READER, { context }), /deadline/);
  assert.equal(expired.requests.length, 0);
  const controller = new AbortController();
  const hangs = (init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  });
  const cancelled = fixture(hangs, { text: "text" }, {
    signal: controller.signal,
  });
  const pending = cancelled.complete("read", READER, { context });
  setTimeout(() => controller.abort(new DOMException("cancelled", "AbortError")), 0);
  await assert.rejects(pending, /cancelled/);
  assert.equal(cancelled.requests.length, 1);
  // A reading has its own budget, well inside the request deadline.
  const diagnostics = [];
  const slow = fixture(hangs, { text: "text" }, {
    attemptTimeoutMs: 20, onAttempt: (value) => diagnostics.push(value),
  });
  await assert.rejects(slow.complete("read", READER, { context }), /timed out/);
  assert.equal(slow.requests.length, 1);
  assert.equal(diagnostics[0].outcome, "provider_error");
  assert.equal(diagnostics[0].errorType, "timeout");
});

test("reading diagnostics whitelist model metadata and never emit model output", async () => {
  const secret = "private input, wallet ID, name and evidence";
  const diagnostics = [];
  const reading = { decision: secret, field: secret, reason: secret, asksForDestination: secret,
    question: secret, choices: [secret], evidence: { quote: secret } };
  const f = fixture(reading, { text: secret }, { onAttempt: (value) => diagnostics.push(value) });
  assert.deepEqual(await f.complete("read", READER, { context }, { hinted: true }), reading);
  assert.equal(diagnostics.length, 1);
  assert.equal(JSON.stringify(diagnostics).includes(secret), false);
  assert.deepEqual(
    { ...diagnostics[0], elapsedMs: 0 },
    {
      phase: "read", model: READER, attempt: 1, reading: "first", hinted: 1, elapsedMs: 0,
      systemChars: diagnostics[0].systemChars,
      outcome: "success", maxOutputTokens: 12000, readingDecision: "invalid",
      candidateCount: 1, partCount: 1, thoughtPartCount: 0,
    },
  );
});
