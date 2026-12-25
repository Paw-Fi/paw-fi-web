/// <reference lib="deno.ns" />

// One message to a bot, or one analysis, on a simulated clock: the real
// handler, where each database call, model call and request takes the time a
// test gives it. A test reads off when the save was sent and stored and when
// the reply left.
// With only `db` given, a milestone / db is the longest chain of database
// calls that wait for each other.

import {
  type Json,
  loadWebhookHandler,
  type Outcome,
  type Scenario,
  WEBHOOK_SECRET,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

export interface Takes {
  /** A database request. */
  db?: number;
  /** Any other request to Telegram, Twilio or Google sign-in. */
  http?: number;
  /** A transaction save function, whatever it does inside. */
  save?: number;
  /** Model calls by what they decide; one that is not named takes `model`. */
  model?: number;
  chat?: number;
  replyCheck?: number;
  merchantSource?: number;
  merchantChoice?: number;
  /** Reading the transactions from an attachment, and their categories. */
  analysis?: number;
  categories?: number;
}

export interface TimelineEvent {
  at: number;
  name: string;
}

export interface Timeline {
  outcome: Outcome;
  events: TimelineEvent[];
  /** Simulated ms from the webhook to the first event of that name. */
  at(name: string): number | null;
  count(name: string): number;
}

/** What the merchant check decides about each proposed merchant text. */
export type MerchantAnswer = (merchant: string) => boolean;

const TICK_MS = 10;

function simulatedClock() {
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    dateNow: Date.now,
  };
  const timers = new Map<number, { at: number; run: () => void }>();
  let nextId = 1;
  let now = real.dateNow();
  let installed = false;
  // Work on the thread pool is not on the simulated clock: it is waited for.
  let realWork = 0;
  const subtle = crypto.subtle;
  const trackedSubtle = new Proxy(subtle, {
    get: (target, method) => {
      const member = Reflect.get(target, method, target);
      return typeof member !== "function"
        ? member
        : (...args: unknown[]) => {
            realWork += 1;
            return (member.apply(target, args) as Promise<unknown>).finally(
              () => (realWork -= 1),
            );
          };
    },
  });
  const settle = () =>
    new Promise<void>((resolve) =>
      real.setTimeout.call(globalThis, resolve, 0),
    );
  return {
    now: () => now,
    install() {
      installed = true;
      now = real.dateNow();
      Date.now = () => now;
      globalThis.setTimeout = ((
        run: (...args: unknown[]) => void,
        ms = 0,
        ...args: unknown[]
      ) => {
        const id = nextId++;
        timers.set(id, { at: now + Math.max(0, ms), run: () => run(...args) });
        return id;
      }) as typeof globalThis.setTimeout;
      globalThis.clearTimeout = ((id?: number) => {
        if (id !== undefined) timers.delete(id);
      }) as typeof globalThis.clearTimeout;
      Object.defineProperty(crypto, "subtle", {
        value: trackedSubtle,
        configurable: true,
      });
    },
    /** Runs the clock until `work`, which installs it, has finished. */
    async run<T>(work: Promise<T>): Promise<T> {
      let done = false;
      const settled = work.finally(() => (done = true));
      settled.catch(() => {});
      try {
        for (let idle = 0; !done; ) {
          for (let turn = 0; turn < 4 && !done; turn += 1) await settle();
          if (done) break;
          const next = [...timers].sort(
            (a, b) => a[1].at - b[1].at || a[0] - b[0],
          )[0];
          if (!installed || realWork > 0 || !next) {
            if ((idle += 1) > 5_000) throw new Error("The turn never settled");
            continue;
          }
          idle = 0;
          now = Math.max(now, next[1].at);
          timers.delete(next[0]);
          next[1].run();
        }
        return await settled;
      } finally {
        globalThis.setTimeout = real.setTimeout;
        globalThis.clearTimeout = real.clearTimeout;
        Date.now = real.dateNow;
        // Uncovers the getter again.
        delete (crypto as unknown as { subtle?: unknown }).subtle;
      }
    },
  };
}

/** Which question a model request asks, from the request's own shape. */
function modelQuestion(body: Json): keyof Takes & string {
  const system = JSON.stringify(body.systemInstruction ?? "");
  if (system.includes("independent fact-checker")) return "replyCheck";
  if (system.includes("You are Moneko")) return "chat";
  const tools = JSON.stringify(body.tools ?? "");
  if (tools.includes("choose_merchant_candidate")) return "merchantChoice";
  if (tools.includes("categorize_transactions")) return "categories";
  const schema = JSON.stringify(
    (body.generationConfig as Json | undefined)?.responseSchema ?? "",
  );
  return schema.includes("verdicts") ? "merchantSource" : "analysis";
}

const loaded = new Map<string, Promise<WebhookHandler>>();
/** The handler of one function; its module registers it only once. */
export const handlerOf = (name: string) => {
  let handler = loaded.get(name);
  if (!handler) {
    handler = loadWebhookHandler(`../${name}/index.ts`);
    loaded.set(name, handler);
  }
  return handler;
};

let nextMessage = 88_000;

/** The webhook request of one message; `photo` sends an image with it. */
function messageRequest(
  channel: "telegram" | "whatsapp",
  text: string,
  photo = false,
): Request {
  const id = nextMessage++;
  return channel === "telegram"
    ? new Request("https://bot.test.invalid/telegram-ai-bot", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: id,
          message: {
            message_id: id,
            chat: { id: 4242 },
            from: { language_code: "es" },
            ...(photo
              ? {
                  photo: [{ file_id: "photo-1", file_size: 4 }],
                  ...(text ? { caption: text } : {}),
                }
              : { text }),
          },
        }),
      })
    : new Request("https://bot.test.invalid/twilio-whatsapp-ai-bot", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          From: "whatsapp:+34600000000",
          To: "whatsapp:+14150000000",
          Body: text,
          NumMedia: photo ? "1" : "0",
          ...(photo
            ? {
                MediaUrl0:
                  "https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages/MM1/Media/ME1",
                MediaContentType0: "image/jpeg",
              }
            : {}),
          MessageSid: `SM${String(id).padStart(32, "0")}`,
        }).toString(),
      });
}

export interface TimelineParams {
  scenario: Scenario;
  takes: Takes;
  approvesMerchant?: MerchantAnswer;
  /**
   * Answers a request instead of the faked backend; it takes the same time as
   * the request it replaces.
   */
  intercept?: (
    url: URL,
    init: { method: string; body: Json },
  ) => Response | undefined;
}

/** Runs one message until its reply and everything after it are done. */
export async function botTimeline(
  params: TimelineParams & {
    channel?: "telegram" | "whatsapp";
    text?: string;
    photo?: boolean;
  },
): Promise<Timeline> {
  const channel = params.channel ?? "telegram";
  const handler = await handlerOf(
    channel === "telegram" ? "telegram-ai-bot" : "twilio-whatsapp-ai-bot",
  );
  return await timeline(params, async (mark) => {
    const response = await handler(
      messageRequest(channel, params.text ?? "Baluard 1,45 €", params.photo),
    );
    await response.text();
    if (response.status !== 200) {
      throw new Error(`The webhook answered ${response.status}`);
    }
    mark("webhook answered");
  });
}

/** Runs `run` until everything it started is done. */
export async function timeline(
  params: TimelineParams,
  run: (mark: (name: string) => void) => Promise<void>,
): Promise<Timeline> {
  const clock = simulatedClock();
  const events: TimelineEvent[] = [];
  let startedAt = 0;
  const mark = (name: string) =>
    events.push({ at: clock.now() - startedAt, name });
  const takes = (ms = 0) =>
    ms > 0
      ? new Promise<void>((resolve) => setTimeout(resolve, ms))
      : Promise.resolve();

  const timed =
    (edge: typeof fetch): typeof fetch =>
    async (input, init) => {
      const request = input instanceof Request ? input : null;
      const url = new URL(request ? request.url : String(input));
      const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
      const raw =
        init?.body != null
          ? String(init.body)
          : request
            ? await request.clone().text()
            : "";
      let body: Json = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        // A form body, which no test reads here.
      }
      const answer = () => {
        const own = params.intercept?.(url, { method, body });
        return own ? Promise.resolve(own) : edge(input, init);
      };

      if (url.hostname === "aiplatform.googleapis.com") {
        const question = modelQuestion(body);
        mark(`model ${question}`);
        await takes(params.takes[question] ?? params.takes.model);
        if (question === "merchantSource" && params.approvesMerchant) {
          const parts = (
            body.contents as Array<{ parts: Array<{ text: string }> }>
          )[0].parts;
          const { proposals } = JSON.parse(parts[0].text) as {
            proposals: Array<{ itemIndex: number; merchant: string }>;
          };
          return modelText({
            verdicts: proposals.map(({ itemIndex, merchant }) => ({
              itemIndex,
              approved: params.approvesMerchant!(merchant),
              evidence: merchant,
            })),
          });
        }
        return await answer();
      }
      if (url.pathname.startsWith("/functions/v1/")) {
        const name = url.pathname.slice("/functions/v1/".length);
        mark(name);
        await takes(params.takes.save);
        const response = await answer();
        if (response.ok) mark(`${name} done`);
        return response;
      }
      if (url.hostname === "supabase.test.invalid") {
        const target = url.pathname.replace("/rest/v1/", "");
        mark(`${method} ${target}`);
        await takes(params.takes.db);
        return await answer();
      }
      const sent = url.pathname.split("/").pop() ?? "";
      mark(
        method === "GET" ||
          !/^(sendMessage|sendPhoto|Messages\.json)$/.test(sent)
          ? `${url.hostname} ${sent}`
          : "reply",
      );
      await takes(params.takes.http);
      return await answer();
    };

  const outcome = await clock.run(
    withBotBackend(params.scenario, async () => {
      clock.install();
      startedAt = clock.now();
      globalThis.fetch = timed(globalThis.fetch);
      await run(mark);
    }),
  );
  return {
    outcome,
    events,
    at: (name) => events.find((event) => event.name === name)?.at ?? null,
    count: (name) => events.filter((event) => event.name === name).length,
  };
}

/** A model's text answer as the model endpoint returns it. */
export function modelText(value: unknown): Response {
  return Response.json({
    candidates: [
      { content: { role: "model", parts: [{ text: JSON.stringify(value) }] } },
    ],
  });
}

/** `at` rounded to the clock's precision, for reading a table. */
export const seconds = (ms: number | null): string =>
  ms === null ? "–" : ((Math.round(ms / TICK_MS) * TICK_MS) / 1000).toFixed(2);
