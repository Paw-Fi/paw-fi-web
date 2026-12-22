/// <reference lib="deno.ns" />

// Which attachment a bot reads and how fetching it fails
// (shared/bot/telegram-media.ts, shared/bot/provider-media.ts), and that a
// currency the model could not determine is a refusal, never the user's
// default currency. Classification is structural: the wording of a message
// never decides it.

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  type EdgeErrorRecord,
  setEdgeErrorTransportForTests,
} from "../shared/edge-error-alert.ts";
import {
  classifyBotToolResult,
  reportBotToolResultError,
  sanitizeProviderDescription,
} from "../shared/bot/error-reporting.ts";
import {
  currentTelegramAttachment,
  downloadTelegramFileBytes,
  fetchTelegramFileInfo,
  resolveTelegramAttachment,
  telegramFileReference,
} from "../shared/bot/telegram-media.ts";
import { downloadTwilioMedia } from "../shared/bot/provider-media.ts";
import {
  executeTransactionSave,
  normalizeTransactionToolArgs,
} from "../shared/bot/transaction-tool.ts";

const MAX = 8 * 1024 * 1024;
const TOKEN = "123456:SECRET-BOT-TOKEN";
const PHOTO_ID = "AgACAgQAAxkBAAIBc2VkZmFrZS1waG90by1pZA";

const historyWith = (fileId: string) => [
  {
    role: "user",
    parts: [
      {
        text: `[User sent an image receipt. If you need to extract transactions, call analyze_expense with media { kind: "image" }. Recorded as ${telegramFileReference(
          fileId,
        )}.]`,
      },
    ],
  },
  { role: "model", parts: [{ text: "Listo." }] },
];

function fetchReturning(response: Response | Error) {
  const urls: string[] = [];
  const impl = ((input: string | URL | Request) => {
    urls.push(String(input));
    return response instanceof Error
      ? Promise.reject(response)
      : Promise.resolve(response);
  }) as typeof fetch;
  return { impl, urls };
}

function telegramError(status: number, description: string): Response {
  return new Response(
    JSON.stringify({ ok: false, error_code: status, description }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

Deno.test(
  "the current message's attachment wins over the model's file id",
  () => {
    const current = currentTelegramAttachment({
      photo: [
        { file_id: "small", file_size: 10 },
        { file_id: PHOTO_ID, file_size: 2048 },
      ],
    });
    assertEquals(current, { fileId: PHOTO_ID, kind: "image", fileSize: 2048 });
    const resolved = resolveTelegramAttachment({
      args: { media: { kind: "file", file_id: "invented-by-the-model" } },
      current,
      history: [],
      maxBytes: MAX,
    });
    assertEquals(resolved, current);
    // A voice note is audio, a document a file.
    assertEquals(
      currentTelegramAttachment({ voice: { file_id: "v1" } })?.kind,
      "audio",
    );
    assertEquals(
      currentTelegramAttachment({ document: { file_id: "d1" } })?.kind,
      "file",
    );
    // No media requested: nothing is read.
    assertEquals(
      resolveTelegramAttachment({
        args: { text: "café 3 €" },
        current,
        history: [],
        maxBytes: MAX,
      }),
      null,
    );
  },
);

Deno.test(
  "an oversized attachment is refused before Telegram is called",
  () => {
    const resolved = resolveTelegramAttachment({
      args: { media: { kind: "image" } },
      current: { fileId: PHOTO_ID, kind: "image", fileSize: MAX + 1 },
      history: [],
      maxBytes: MAX,
    });
    assertEquals(classifyBotToolResult(resolved as Record<string, unknown>), {
      severity: "expected",
      code: "ATTACHMENT_TOO_LARGE",
    });
  },
);

Deno.test(
  "an earlier attachment is read only if the history recorded it",
  () => {
    const recorded = resolveTelegramAttachment({
      args: { media: { kind: "image", file_id: PHOTO_ID } },
      current: null,
      history: historyWith(PHOTO_ID),
      maxBytes: MAX,
    });
    assertEquals(recorded, { fileId: PHOTO_ID, kind: "image" });
    // Recorded under the old prompt wording.
    assertEquals(
      resolveTelegramAttachment({
        args: { telegram_file_id: "old-id" },
        current: null,
        history: [
          {
            role: "user",
            parts: [{ text: `[... (or telegram_file_id: "old-id").]` }],
          },
        ],
        maxBytes: MAX,
      }),
      { fileId: "old-id" },
    );
    for (const history of [
      [],
      historyWith("another-file"),
      // The model's own words are not a record of an attachment.
      [{ role: "model", parts: [{ text: telegramFileReference(PHOTO_ID) }] }],
    ]) {
      const refused = resolveTelegramAttachment({
        args: { media: { kind: "image", file_id: PHOTO_ID } },
        current: null,
        history,
        maxBytes: MAX,
      });
      assertEquals(classifyBotToolResult(refused as Record<string, unknown>), {
        severity: "expected",
        code: "ATTACHMENT_UNAVAILABLE",
      });
    }
    // Media asked for without any id and without an attachment.
    assertEquals(
      (
        resolveTelegramAttachment({
          args: { media: { kind: "image" } },
          current: null,
          history: historyWith(PHOTO_ID),
          maxBytes: MAX,
        }) as { code?: string }
      ).code,
      "ATTACHMENT_UNAVAILABLE",
    );
  },
);

Deno.test(
  "Telegram fetch failures are classified by status, not wording",
  async () => {
    const cases: Array<[Response | Error, string, string]> = [
      [
        new TypeError(
          "error sending request for url (https://api.telegram.org/bot123456:SECRET-BOT-TOKEN/getFile)",
        ),
        "warning",
        "TELEGRAM_MEDIA_UNREACHABLE",
      ],
      [
        telegramError(429, "Too Many Requests: retry after 5"),
        "warning",
        "TELEGRAM_MEDIA_UNAVAILABLE",
      ],
      [
        telegramError(502, "Bad Gateway"),
        "warning",
        "TELEGRAM_MEDIA_UNAVAILABLE",
      ],
      [
        telegramError(400, "Bad Request: invalid file_id"),
        "error",
        "TELEGRAM_MEDIA_FAILED",
      ],
      [telegramError(401, "Unauthorized"), "error", "TELEGRAM_MEDIA_FAILED"],
      [
        new Response(JSON.stringify({ ok: false, description: "Not ok" }), {
          status: 200,
        }),
        "error",
        "TELEGRAM_MEDIA_FAILED",
      ],
    ];
    for (const [response, severity, code] of cases) {
      const { impl } = fetchReturning(response);
      const result = await fetchTelegramFileInfo(TOKEN, PHOTO_ID, impl);
      assert("error" in result, `${code}: expected a failure`);
      assertEquals(
        classifyBotToolResult(result as unknown as Record<string, unknown>),
        { severity, code },
      );
      assertEquals(JSON.stringify(result).includes("SECRET"), false);
      assertEquals(JSON.stringify(result).includes(PHOTO_ID), false);
    }
    const { impl, urls } = fetchReturning(
      new Response(
        JSON.stringify({
          ok: true,
          result: { file_path: "photos/file_7.jpg", file_size: 512 },
        }),
      ),
    );
    assertEquals(await fetchTelegramFileInfo(TOKEN, PHOTO_ID, impl), {
      filePath: "photos/file_7.jpg",
      fileSize: 512,
    });
    assertEquals(urls.length, 1);
    const download = await downloadTelegramFileBytes(
      TOKEN,
      "photos/file_7.jpg",
      fetchReturning(telegramError(503, "Service Unavailable")).impl,
    );
    assertEquals(
      classifyBotToolResult(download as unknown as Record<string, unknown>)
        ?.severity,
      "warning",
    );
  },
);

Deno.test(
  "a provider failure is reported with its status and a sanitized description",
  async () => {
    const { impl } = fetchReturning(
      telegramError(
        400,
        `Bad Request: wrong file_id "${PHOTO_ID}" for chat 424242 token=abc123`,
      ),
    );
    const result = await fetchTelegramFileInfo(TOKEN, PHOTO_ID, impl);
    const records: EdgeErrorRecord[] = [];
    setEdgeErrorTransportForTests(async (record) => {
      records.push(record);
    });
    try {
      await reportBotToolResultError({
        functionName: "telegram-ai-bot",
        toolName: "analyze_expense",
        toolResult: result,
        userId: "674a78c1-0000-4000-8000-0000000000ff",
      });
    } finally {
      setEdgeErrorTransportForTests(null);
    }
    assertEquals(records.length, 1);
    assertEquals(records[0].severity, "error");
    assertEquals(records[0].code, "TELEGRAM_MEDIA_FAILED");
    assertEquals(records[0].context.provider, "telegram");
    assertEquals(records[0].context.stage, "getFile");
    assertEquals(records[0].context.status, 400);
    const providerError = String(records[0].context.provider_error);
    assert(providerError.startsWith("Bad Request: wrong"), providerError);
    for (const leaked of [PHOTO_ID, "424242", "abc123", "SECRET"]) {
      assertEquals(JSON.stringify(records[0]).includes(leaked), false, leaked);
    }
    assertEquals(sanitizeProviderDescription(42), undefined);
    assertEquals(sanitizeProviderDescription("   "), undefined);
  },
);

Deno.test("a transient provider failure is a retryable warning", async () => {
  const { impl } = fetchReturning(telegramError(502, "Bad Gateway"));
  const result = await fetchTelegramFileInfo(TOKEN, PHOTO_ID, impl);
  const records: EdgeErrorRecord[] = [];
  setEdgeErrorTransportForTests(async (record) => {
    records.push(record);
  });
  try {
    await reportBotToolResultError({
      functionName: "telegram-ai-bot",
      toolName: "analyze_expense",
      toolResult: result,
      userId: "674a78c1-0000-4000-8000-0000000000ff",
    });
  } finally {
    setEdgeErrorTransportForTests(null);
  }
  assertEquals(records.length, 1);
  assertEquals(records[0].severity, "warning");
  assertEquals(records[0].retryable, true);
  assertEquals(records[0].context.status, 502);
});

Deno.test(
  "WhatsApp media failures are classified like Telegram's",
  async () => {
    const base = {
      index: 0,
      mediaUrl:
        "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/MM1/Media/ME1",
      accountSid: "AC1",
      authToken: "twilio-token",
      maxBytes: 4,
    };
    const classify = (value: unknown) =>
      classifyBotToolResult(value as Record<string, unknown>);
    assertEquals(
      classify(await downloadTwilioMedia({ ...base, mediaUrl: undefined })),
      {
        severity: "expected",
        code: "ATTACHMENT_UNAVAILABLE",
      },
    );
    assertEquals(
      classify(await downloadTwilioMedia({ ...base, authToken: "" })),
      {
        severity: "error",
        code: "TWILIO_CREDENTIALS_MISSING",
      },
    );
    const cases: Array<[Response | Error, string, string]> = [
      [
        new TypeError("connection reset"),
        "warning",
        "TWILIO_MEDIA_UNREACHABLE",
      ],
      [
        new Response("{}", { status: 503 }),
        "warning",
        "TWILIO_MEDIA_UNAVAILABLE",
      ],
      [
        new Response(
          JSON.stringify({
            code: 20404,
            message: "The requested resource was not found",
          }),
          { status: 404 },
        ),
        "error",
        "TWILIO_MEDIA_FAILED",
      ],
      [new Response(new Uint8Array(5)), "expected", "ATTACHMENT_TOO_LARGE"],
    ];
    for (const [response, severity, code] of cases) {
      const result = await downloadTwilioMedia({
        ...base,
        fetchImpl: fetchReturning(response).impl,
      });
      assertEquals(classify(result), { severity, code });
      assertEquals(JSON.stringify(result).includes("twilio-token"), false);
    }
    const ok = await downloadTwilioMedia({
      ...base,
      fetchImpl: fetchReturning(
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "image/jpeg; charset=binary" },
        }),
      ).impl,
    });
    assertEquals(ok, {
      bytes: new Uint8Array([1, 2, 3]),
      contentType: "image/jpeg",
    });
  },
);

Deno.test(
  "an undetermined currency is a refusal, never the default currency",
  () => {
    const base = {
      type: "expense",
      amount: 500,
      category: "food",
      date: "2026-12-17",
    };
    const fallback = {
      date: "2026-12-17",
      currency: "EUR",
      currencyEvidenceText: "ラーメン 500",
    };
    const cases: Array<[Record<string, string>, string]> = [
      [{ currency_source: "unresolved" }, "CURRENCY_UNRESOLVED"],
      // Claimed but not named.
      [{ currency_source: "stated" }, "CURRENCY_UNRESOLVED"],
      // Named, but not a supported currency.
      [
        {
          currency: "ZZZ",
          currency_source: "stated",
          currency_evidence: "ZZZ",
        },
        "CURRENCY_UNSUPPORTED",
      ],
    ];
    for (const [currencyArgs, code] of cases) {
      const result = normalizeTransactionToolArgs(
        { ...base, ...currencyArgs },
        fallback,
      );
      assertEquals(result.ok, false, JSON.stringify(currencyArgs));
      assertEquals(
        classifyBotToolResult(result as unknown as Record<string, unknown>),
        { severity: "expected", code },
      );
      assertEquals("transaction" in result, false);
    }
  },
);

// Production 2026-12-18..22: "đ" written by a Vietnamese user and passed as
// the currency was refused as unsupported. It names only the dong.
Deno.test(
  "a currency sign only one currency uses is saved in that currency",
  () => {
    for (const [currency, callerCurrency] of [
      ["đ", "USD"],
      ["₫", "VND"],
      ["VNĐ", "EUR"],
      ["₹", "USD"],
    ]) {
      const result = normalizeTransactionToolArgs(
        {
          type: "expense",
          amount: 23000,
          category: "entertainment",
          currency,
          currency_source: "stated",
          currency_evidence: currency,
        },
        {
          date: "2026-12-19",
          currency: callerCurrency,
          currencyEvidenceText: `phim 23 ${currency}`,
        },
      );
      assertEquals(result.ok, true, currency);
      assertEquals(
        result.ok ? result.transaction.currency : null,
        currency === "₹" ? "INR" : "VND",
        currency,
      );
    }
    // A shared sign is still not a currency on its own.
    const shared = normalizeTransactionToolArgs(
      {
        type: "expense",
        amount: 500,
        category: "food",
        currency: "¥",
        currency_source: "stated",
        currency_evidence: "¥",
      },
      { date: "2026-12-19", currency: "EUR", currencyEvidenceText: "¥500" },
    );
    assertEquals(shared.ok, false);
  },
);

Deno.test("a save refused before sending is a counted refusal, never sent", async () => {
  let invoked = false;
  const saved = await executeTransactionSave(
    {
      functions: {
        invoke: () => {
          invoked = true;
          return Promise.resolve({ data: null, error: null });
        },
      },
    } as never,
    "internal-key",
    "674a78c1-0000-4000-8000-0000000000ff",
    {
      type: "expense",
      amount: 12.5,
      category: "groceries",
      currency: "EUR",
      date: "2026-12-17",
      householdId: "not-a-space-id",
    },
  );
  assertEquals(invoked, false);
  assertEquals(saved.refusedBeforeSend, true);
  assertEquals(
    classifyBotToolResult(saved.result as unknown as Record<string, unknown>),
    { severity: "expected", code: "SPACE_ACCESS_DENIED" },
  );
});
