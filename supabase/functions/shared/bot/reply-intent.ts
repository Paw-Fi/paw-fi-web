// The structured form of a bot reply.
//
// The model does not answer in free text. It calls `reply_to_user` with the
// message and a declared kind, so what a reply claims to be is a value code
// can compare with what the tools did, in any language and without reading
// the text. A reply declared as reporting a change, in a turn where no
// change was stored, is never delivered.
//
// The declaration is the model's own statement about its text. It is a
// second, independent check beside the reply verifier, not a proof: a reply
// whose kind is declared wrongly is still read by the verifier.

export const REPLY_TOOL_NAME = "reply_to_user";

export const REPLY_KINDS = {
  action: "action",
  information: "information",
  clarification: "clarification",
  conversation: "conversation",
  mixed: "mixed",
} as const;

export type ReplyKind = (typeof REPLY_KINDS)[keyof typeof REPLY_KINDS];

const KIND_VALUES = Object.values(REPLY_KINDS) as string[];

export const REPLY_TOOL_DECLARATION = {
  name: REPLY_TOOL_NAME,
  description:
    "Sends your message to the user. This is the only way to answer. Call it alone, after every other tool you need has returned: a reply sent together with other tool calls is discarded, because their results are not known yet.",
  parameters: {
    type: "OBJECT",
    properties: {
      kind: {
        type: "STRING",
        enum: KIND_VALUES,
        description:
          "What the text does. action: it tells the user that something in their Moneko data was created, saved, changed, moved or deleted in this turn. information: it answers from data the tools returned in this turn, or explains something. clarification: it asks the user for something you need before acting. conversation: greeting, thanks or general talk that states nothing about the user's data. mixed: it reports a change made in this turn and also does one of the others.",
      },
      text: {
        type: "STRING",
        description: "The whole message for the user, in the user's language.",
      },
    },
    required: ["kind", "text"],
  },
} as const;

// The model must always call a function: a tool, or the reply.
export const STRUCTURED_REPLY_TOOL_CONFIG = {
  functionCallingConfig: { mode: "ANY" },
} as const;

// The provider refuses to force a call over a tool set it cannot constrain.
// The request is then sent unforced: the model may also answer in text,
// which is an undeclared reply and is read by the verifier.
const UNFORCED_REPLY_TOOL_CONFIG = {
  functionCallingConfig: { mode: "AUTO" },
} as const;

// HTTP 400: the provider refused the request itself and ran nothing.
const isRefusedRequest = (error: unknown): boolean =>
  (error as { status?: unknown } | null)?.status === 400;

// Model and tool sets whose forced request was refused and whose unforced
// request then succeeded, with when to try forcing again. Remembered per
// isolate, so later turns do not repeat the refused request.
const REFUSED_FORCING_TTL_MS = 30 * 60 * 1000;
const refusedForcing = new Map<string, number>();
const forcingRefused = (key: string | undefined): boolean => {
  if (!key) return false;
  const until = refusedForcing.get(key);
  if (until !== undefined && until <= Date.now()) refusedForcing.delete(key);
  return until !== undefined && until > Date.now();
};

// True when a reply says, by its own declaration, that a change was made.
export function declaresChange(kind: unknown): boolean {
  return kind === REPLY_KINDS.action || kind === REPLY_KINDS.mixed;
}

type Part = {
  functionCall?: { name?: unknown };
  functionResponse?: unknown;
};
type Content = { role?: string; parts?: Part[] };

interface ChatResponse {
  text: () => string;
  functionCalls: () => Array<{ name: string; args?: Record<string, unknown> }>;
  raw: unknown;
  replyKind?: ReplyKind | null;
}

interface ChatSession {
  sendMessage: (
    content: unknown,
    // deno-lint-ignore no-explicit-any
    options?: any,
  ) => Promise<{ response: Promise<ChatResponse> }>;
  getHistory: () => Content[];
}

const NOT_DELIVERED = {
  delivered: false,
  reason:
    "This reply was written before the other tool calls returned, so it was not sent. Read their results, then reply.",
};

// Function calls of the last model turn that have not been answered yet.
function unansweredCalls(history: Content[]): string[] {
  const last = history[history.length - 1];
  if (last?.role !== "model" || !Array.isArray(last.parts)) return [];
  return last.parts.flatMap((part) =>
    typeof part?.functionCall?.name === "string"
      ? [part.functionCall.name]
      : [],
  );
}

// The provider requires one response for every function call, in order.
// The tool loop answers the tools it ran; the replies are answered here.
function answerReplyCalls(content: unknown, calls: string[]): unknown {
  if (!calls.includes(REPLY_TOOL_NAME)) return content;
  const supplied = Array.isArray(content) ? [...content] : [];
  // A plain message that follows an undelivered reply is the backend's
  // correction of it.
  let correction: unknown = Array.isArray(content) ? undefined : content;
  return calls
    .map((name) => {
      if (name !== REPLY_TOOL_NAME) return supplied.shift();
      const response =
        correction === undefined
          ? NOT_DELIVERED
          : { delivered: false, system_message: correction };
      correction = undefined;
      return { functionResponse: { name: REPLY_TOOL_NAME, response } };
    })
    .filter(Boolean);
}

function readReply(response: ChatResponse): ChatResponse {
  const calls = response.functionCalls();
  const replies = calls.filter((call) => call.name === REPLY_TOOL_NAME);
  if (replies.length === 0) return response;
  const tools = calls.filter((call) => call.name !== REPLY_TOOL_NAME);
  if (tools.length > 0) {
    // Written before the tools ran: never a reply.
    return { ...response, text: () => "", functionCalls: () => tools };
  }
  const text = replies
    .map((call) =>
      typeof call.args?.text === "string" ? call.args.text.trim() : "",
    )
    .filter(Boolean)
    .join("\n\n");
  const kinds = replies.map((call) => call.args?.kind);
  const kind =
    kinds.find(declaresChange) ??
    kinds.find((value) => KIND_VALUES.includes(value as string)) ??
    null;
  return {
    ...response,
    text: () => text,
    functionCalls: () => [],
    replyKind: kind as ReplyKind | null,
  };
}

// Wraps a chat session so the rest of the bot keeps reading a response as
// "tool calls or text", with the declared kind beside the text.
export function withStructuredReplies<T extends ChatSession>(
  session: T,
  // Identifies the model and tool set, to remember a refused forced request.
  memory: { forcingKey?: string } = {},
): T {
  // Forced until the provider refuses it; then unforced for the session.
  let toolConfig: unknown = forcingRefused(memory.forcingKey)
    ? UNFORCED_REPLY_TOOL_CONFIG
    : STRUCTURED_REPLY_TOOL_CONFIG;
  return {
    ...session,
    async sendMessage(content: unknown, options?: Record<string, unknown>) {
      const answered = answerReplyCalls(
        content,
        unansweredCalls(session.getHistory()),
      );
      const send = () =>
        session.sendMessage(answered, { toolConfig, ...options });
      const result = await send().catch(async (error: unknown) => {
        const forced = toolConfig === STRUCTURED_REPLY_TOOL_CONFIG;
        if (!forced || !isRefusedRequest(error)) throw error;
        console.warn(
          "[bot-reply-intent] forced function calling refused; sending the request unforced",
          { message: error instanceof Error ? error.message : String(error) },
        );
        toolConfig = UNFORCED_REPLY_TOOL_CONFIG;
        const unforced = await send();
        if (memory.forcingKey) {
          refusedForcing.set(
            memory.forcingKey,
            Date.now() + REFUSED_FORCING_TTL_MS,
          );
        }
        return unforced;
      });
      return { response: Promise.resolve(readReply(await result.response)) };
    },
  };
}
