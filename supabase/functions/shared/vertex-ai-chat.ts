import {
  type ReplyKind,
  REPLY_TOOL_DECLARATION,
  withStructuredReplies,
} from "./bot/reply-intent.ts";
import { runWithTimeout } from "./async-timeout.ts";
import { botThinkingLevel } from "./bot/bot-models.ts";
import { getGoogleAccessToken } from "./google-auth.ts";

const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const DEFAULT_VERTEX_LOCATION = "global";
const DEFAULT_VERTEX_BOT_TIMEOUT_MS = 60000;

// Test-only seam for the disposable Local Supabase runner, which serves a
// deterministic model stub on the Docker host (tests/local/provider-stub.mjs).
// It is honoured only inside the local CLI stack (the Edge runtime reaches the
// API as http://kong:8000 there, never in hosted projects), for a plain http
// origin on the Docker host. Any other value fails closed instead of falling
// back to Vertex AI. The stub needs no Google OAuth exchange: its requests
// carry a fixed bearer instead of a service-account token.
const LOCAL_AI_STUB_URL_ENV = "MONEKO_LOCAL_AI_STUB_URL";
const LOCAL_AI_STUB_HOST = "host.docker.internal";
const LOCAL_SUPABASE_EDGE_API_HOST = "kong";
export const LOCAL_AI_STUB_ACCESS_TOKEN = "moneko-local-ai-stub";

export function resolveVertexAiStubOrigin(
  readEnv: (name: string) => string | undefined,
): string | null {
  const stubUrl = readEnv(LOCAL_AI_STUB_URL_ENV)?.trim();
  if (!stubUrl) return null;
  const parse = (value: string | undefined) => {
    try {
      return value ? new URL(value) : null;
    } catch {
      return null;
    }
  };
  const stub = parse(stubUrl);
  const api = parse(readEnv("SUPABASE_URL")?.trim());
  const isLocalStub =
    api?.hostname === LOCAL_SUPABASE_EDGE_API_HOST &&
    stub?.protocol === "http:" &&
    stub.hostname === LOCAL_AI_STUB_HOST &&
    stub.port !== "" &&
    stub.username === "" &&
    stub.password === "" &&
    stub.pathname === "/" &&
    stub.search === "" &&
    stub.hash === "";
  if (!isLocalStub) {
    throw new Error(
      `${LOCAL_AI_STUB_URL_ENV} is only allowed in a local test stack`,
    );
  }
  return stub!.origin;
}

function readRuntimeEnv(name: string): string | undefined {
  return (
    globalThis as {
      Deno?: { env?: { get?: (name: string) => string | undefined } };
    }
  ).Deno?.env?.get?.(name);
}

type VertexPart = {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response?: Record<string, unknown>;
  };
};

type VertexContent = {
  role: string;
  parts: VertexPart[];
};

type VertexToolDeclaration = {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
};

type VertexTool = {
  functionDeclarations?: VertexToolDeclaration[];
  function_declarations?: VertexToolDeclaration[];
};

type VertexAiEnvConfig = {
  project: string;
  location: string;
  serviceAccountJson: string;
};

type VertexChatResponse = {
  text: () => string;
  functionCalls: () => Array<{
    name: string;
    args?: Record<string, unknown>;
  }>;
  raw: unknown;
  // Set by a structured-reply session: what the model declared its reply
  // to be (see bot/reply-intent.ts). Null for an undeclared plain reply.
  replyKind?: ReplyKind | null;
};

type VertexSendMessageOptions = {
  toolConfig?: Record<string, unknown>;
  generationConfig?: Record<string, unknown>;
};

type VertexChatSession = {
  sendMessage: (
    content: unknown,
    options?: VertexSendMessageOptions,
  ) => Promise<{ response: Promise<VertexChatResponse> }>;
  getHistory: () => VertexContent[];
};

type VertexChatOptions = {
  model: string;
  /** Sent with every message of the session; a per-call value overrides it. */
  generationConfig?: Record<string, unknown>;
  systemInstruction?: string;
  history?: VertexContent[];
  tools?: VertexTool[];
  timeoutMs?: number;
  vertex: {
    project: string;
    location: string;
    serviceAccountJson?: string;
    accessToken?: string;
  };
  fetchImpl?: typeof fetch;
};

type VertexBotChatSessionOptions = {
  modelName: string;
  systemInstruction: string;
  history: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  tools: any[];
  // The model answers through reply_to_user with a declared kind instead of
  // free text (see bot/reply-intent.ts).
  structuredReplies?: boolean;
  timeoutMs?: number;
  vertexConfig: {
    project: string;
    location: string;
    serviceAccountJson?: string;
    accessToken?: string;
  };
  fetchImpl?: typeof fetch;
};

export type VertexThinkingLevelForModel = (
  model: string,
) => "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | undefined;

type VertexGenerativeAIOptions = {
  project: string;
  location: string;
  serviceAccountJson?: string;
  accessToken?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  deadlineAt?: number;
  requestTimeoutMs?: number;
  thinkingLevelForModel?: VertexThinkingLevelForModel;
  /** Call a regional location on that region's own host. */
  regionalHost?: boolean;
  /** Extra request headers, such as the provider's capacity selection. */
  requestHeaders?: Record<string, string>;
};

type VertexGenerativeModelOptions = {
  model: string;
  systemInstruction?: string;
  tools?: VertexTool[];
};

type ServiceAccountShape = {
  project_id?: string;
};

let cachedAccessToken: {
  key: string;
  token: string;
  expiresAt: number;
} | null = null;

function normalizeVertexLocation(raw: string | undefined): string {
  const value = String(raw || "").trim();
  return value || DEFAULT_VERTEX_LOCATION;
}

function parseServiceAccountJson(
  serviceAccountJson: string,
): ServiceAccountShape {
  try {
    return JSON.parse(serviceAccountJson) as ServiceAccountShape;
  } catch {
    throw new Error("GOOGLE_CLOUD_SERVICE_ACCOUNT is not valid JSON");
  }
}

export function getVertexAiConfigFromEnv(): VertexAiEnvConfig {
  const serviceAccountJson = Deno.env.get("GOOGLE_CLOUD_SERVICE_ACCOUNT") || "";
  if (!serviceAccountJson.trim()) {
    throw new Error("Missing GOOGLE_CLOUD_SERVICE_ACCOUNT");
  }

  const serviceAccount = parseServiceAccountJson(serviceAccountJson);
  const project = (
    Deno.env.get("GOOGLE_CLOUD_PROJECT") ||
    Deno.env.get("VERTEX_AI_PROJECT") ||
    serviceAccount.project_id ||
    ""
  ).trim();
  if (!project) {
    throw new Error(
      "Missing Google Cloud project. Set GOOGLE_CLOUD_PROJECT or include project_id in GOOGLE_CLOUD_SERVICE_ACCOUNT.",
    );
  }

  const location = normalizeVertexLocation(
    Deno.env.get("GOOGLE_CLOUD_LOCATION") || Deno.env.get("VERTEX_AI_LOCATION"),
  );

  return {
    project,
    location,
    serviceAccountJson,
  };
}

// One shared token exchange per isolate: concurrent model calls (for example
// the parallel interactive extractions) must not each sign and exchange a JWT.
let inflightAccessToken: { key: string; promise: Promise<string> } | null =
  null;
const ACCESS_TOKEN_FETCH_TIMEOUT_MS = 10_000;

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function getVertexAccessToken(
  serviceAccountJson: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (resolveVertexAiStubOrigin(readRuntimeEnv)) {
    return LOCAL_AI_STUB_ACCESS_TOKEN;
  }
  const cacheKey = serviceAccountJson;
  if (
    cachedAccessToken &&
    cachedAccessToken.key === cacheKey &&
    cachedAccessToken.expiresAt > Date.now()
  ) {
    return cachedAccessToken.token;
  }

  if (!inflightAccessToken || inflightAccessToken.key !== cacheKey) {
    const fetchedAt = Date.now();
    // The shared exchange is not owned by one caller's cancellation; each
    // caller still stops waiting as soon as its own signal aborts.
    const promise = getGoogleAccessToken({
      serviceAccountJson,
      scope: CLOUD_PLATFORM_SCOPE,
      signal: AbortSignal.timeout(ACCESS_TOKEN_FETCH_TIMEOUT_MS),
    }).then((token) => {
      cachedAccessToken = {
        key: cacheKey,
        token,
        expiresAt: fetchedAt + 55 * 60 * 1000,
      };
      return token;
    });
    const entry = { key: cacheKey, promise };
    inflightAccessToken = entry;
    const clear = () => {
      if (inflightAccessToken === entry) inflightAccessToken = null;
    };
    promise.then(clear, clear);
  }

  return await abortable(inflightAccessToken.promise, signal);
}

/**
 * Starts the service-account token exchange without waiting for it, so a cold
 * isolate overlaps it with request parsing and database reads. Failures are
 * ignored here; the first model call surfaces them as before.
 */
export function prewarmVertexAccessToken(config: {
  serviceAccountJson?: string;
  accessToken?: string;
}): void {
  if (config.accessToken || !config.serviceAccountJson) return;
  getVertexAccessToken(config.serviceAccountJson).catch(() => {});
}

function cloneContent(content: VertexContent): VertexContent {
  return {
    role: content.role,
    parts: content.parts.map((part) => ({
      ...(part.text != null ? { text: part.text } : {}),
      ...(part.thought != null ? { thought: part.thought } : {}),
      ...(part.thoughtSignature != null
        ? { thoughtSignature: part.thoughtSignature }
        : {}),
      ...(part.functionCall
        ? {
            functionCall: {
              name: part.functionCall.name,
              ...(part.functionCall.args
                ? { args: structuredClone(part.functionCall.args) }
                : {}),
            },
          }
        : {}),
      ...(part.functionResponse
        ? {
            functionResponse: {
              name: part.functionResponse.name,
              ...(part.functionResponse.response
                ? { response: structuredClone(part.functionResponse.response) }
                : {}),
            },
          }
        : {}),
    })),
  };
}

function normalizeTools(
  tools: VertexTool[] | undefined,
): VertexTool[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) {
    return undefined;
  }

  return tools.map((tool) => {
    if (Array.isArray(tool.functionDeclarations)) {
      return tool;
    }
    if (Array.isArray(tool.function_declarations)) {
      return {
        functionDeclarations: tool.function_declarations,
      };
    }
    return tool;
  });
}

function normalizeSendMessageInput(content: unknown): VertexContent {
  if (typeof content === "string") {
    return {
      role: "user",
      parts: [{ text: content }],
    };
  }

  if (
    Array.isArray(content) &&
    content.every(
      (item) => item && typeof item === "object" && "functionResponse" in item,
    )
  ) {
    // Vertex generateContent accepts only `user` and `model` content roles.
    // Function responses are sent as user content (not OpenAI's `tool` role).
    return {
      role: "user",
      parts: content.map((item) => ({
        functionResponse: structuredClone(
          (item as { functionResponse: Record<string, unknown> })
            .functionResponse,
        ) as VertexPart["functionResponse"],
      })),
    };
  }

  if (
    content &&
    typeof content === "object" &&
    typeof (content as VertexContent).role === "string" &&
    Array.isArray((content as VertexContent).parts)
  ) {
    return cloneContent(content as VertexContent);
  }

  throw new Error("Unsupported chat content payload for Vertex AI");
}

function buildEndpoint(
  model: string,
  vertex: { project: string; location: string; regionalHost?: boolean },
): string {
  const modelPath =
    `projects/${vertex.project}/locations/${vertex.location}` +
    `/publishers/google/models/${model}`;
  // A region is served by its own host; the shared host serves `global`.
  const host =
    vertex.regionalHost && vertex.location !== "global"
      ? `${vertex.location}-aiplatform.googleapis.com`
      : "aiplatform.googleapis.com";
  const origin = resolveVertexAiStubOrigin(readRuntimeEnv) ?? `https://${host}`;
  return `${origin}/v1/${modelPath}:generateContent`;
}

function buildResponseWrapper(payload: any): VertexChatResponse {
  const modelContent = payload?.candidates?.[0]?.content;
  const parts = Array.isArray(modelContent?.parts) ? modelContent.parts : [];

  return {
    text() {
      return parts
        .map((part: any) =>
          part?.thought !== true && typeof part?.text === "string"
            ? part.text
            : "",
        )
        .join("")
        .trim();
    },
    functionCalls() {
      return parts
        .map((part: any) => part?.functionCall)
        .filter((call: any) => call && typeof call.name === "string")
        .map((call: any) => ({
          name: call.name,
          ...(call.args && typeof call.args === "object"
            ? { args: call.args as Record<string, unknown> }
            : {}),
        }));
    },
    raw: payload,
  };
}

async function resolveAccessToken(
  options: VertexChatOptions["vertex"],
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (options.accessToken) {
    return options.accessToken;
  }
  if (options.serviceAccountJson) {
    return await getVertexAccessToken(options.serviceAccountJson, signal);
  }
  throw new Error(
    "Vertex AI auth is not configured. Provide accessToken or serviceAccountJson.",
  );
}

function parseVertexRetryAfterMs(header: string | null): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  // Avoid Date.parse interpreting invalid numeric values (e.g. "-1") as dates.
  const delayMs = /^\d+(?:\.\d+)?$/.test(value)
    ? Number(value) * 1000
    : /^[a-z]{3}, /i.test(value)
      ? Math.max(0, Date.parse(value) - Date.now())
      : NaN;
  return Number.isFinite(delayMs) ? Math.ceil(delayMs) : undefined;
}

function buildError(
  status: number,
  payload: unknown,
  retryAfterHeader: string | null = null,
): Error {
  const message =
    (payload as any)?.error?.message ||
    (payload as any)?.message ||
    `Vertex AI request failed with status ${status}`;
  const error = new Error(String(message));
  (error as any).status = status;
  (error as any).statusCode = status;
  (error as any).response = { status, data: payload };
  const retryAfterMs = parseVertexRetryAfterMs(retryAfterHeader);
  if (retryAfterMs !== undefined) (error as any).retryAfterMs = retryAfterMs;
  return error;
}

export function createVertexChatSession(
  options: VertexChatOptions,
): VertexChatSession {
  const fetchImpl = options.fetchImpl || fetch;
  const history = Array.isArray(options.history)
    ? options.history.map(cloneContent)
    : [];
  const tools = normalizeTools(options.tools);

  return {
    async sendMessage(
      content: unknown,
      perCallOptions?: VertexSendMessageOptions,
    ) {
      const nextContent = normalizeSendMessageInput(content);
      const requestContents = [
        ...history.map(cloneContent),
        cloneContent(nextContent),
      ];
      const accessToken = await resolveAccessToken(options.vertex);
      const response = await fetchImpl(
        buildEndpoint(options.model, options.vertex),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contents: requestContents,
            ...(options.systemInstruction
              ? {
                  systemInstruction: {
                    role: "system",
                    parts: [{ text: options.systemInstruction }],
                  },
                }
              : {}),
            ...(tools ? { tools } : {}),
            ...(perCallOptions?.toolConfig
              ? { toolConfig: perCallOptions.toolConfig }
              : {}),
            ...(options.generationConfig || perCallOptions?.generationConfig
              ? {
                  generationConfig: {
                    ...options.generationConfig,
                    ...perCallOptions?.generationConfig,
                  },
                }
              : {}),
          }),
          signal: AbortSignal.timeout(options.timeoutMs ?? 30000),
        },
      );

      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw buildError(response.status, payload);
      }

      const wrapped = buildResponseWrapper(payload);
      history.push(cloneContent(nextContent));

      const modelContent = payload?.candidates?.[0]?.content;
      if (modelContent && Array.isArray(modelContent.parts)) {
        history.push(cloneContent(modelContent as VertexContent));
      }

      return {
        response: Promise.resolve(wrapped),
      };
    },
    getHistory() {
      return history.map(cloneContent);
    },
  };
}

export function createVertexBotChatSession(
  options: VertexBotChatSessionOptions,
): VertexChatSession {
  const tools = normalizeTools(options.tools) ?? [];
  const declarations = [
    ...tools.flatMap((tool) => tool.functionDeclarations ?? []),
    REPLY_TOOL_DECLARATION,
  ];
  const thinkingLevel = botThinkingLevel(options.modelName);
  const session = createVertexChatSession({
    model: options.modelName,
    ...(thinkingLevel
      ? { generationConfig: { thinkingConfig: { thinkingLevel } } }
      : {}),
    systemInstruction: options.systemInstruction,
    history: options.history as VertexContent[],
    tools: options.structuredReplies
      ? [{ functionDeclarations: declarations }]
      : options.tools,
    timeoutMs: options.timeoutMs ?? DEFAULT_VERTEX_BOT_TIMEOUT_MS,
    vertex: options.vertexConfig,
    fetchImpl: options.fetchImpl,
  });
  if (!options.structuredReplies) return session;
  return withStructuredReplies(session, {
    forcingKey: [
      options.modelName,
      ...declarations.map((declaration) => declaration.name).sort(),
    ].join("|"),
  });
}

export function createVertexGenerativeAI(options: VertexGenerativeAIOptions) {
  const fetchImpl = options.fetchImpl || fetch;

  return {
    getGenerativeModel(modelOptions: VertexGenerativeModelOptions) {
      return {
        async generateContent(
          request: Record<string, unknown>,
          requestOptions?: { signal?: AbortSignal },
        ) {
          const signals = [options.signal, requestOptions?.signal].filter(
            (signal): signal is AbortSignal => Boolean(signal),
          );
          const parentSignal = signals.length
            ? AbortSignal.any(signals)
            : undefined;
          const timeoutMs = Math.min(
            options.requestTimeoutMs ?? Infinity,
            options.deadlineAt === undefined
              ? Infinity
              : options.deadlineAt - Date.now(),
          );
          const generate = async (signal?: AbortSignal) => {
            signal?.throwIfAborted();
            const accessToken = await resolveAccessToken(options, signal);
            signal?.throwIfAborted();
            const generationConfig = request.generationConfig as
              | Record<string, unknown>
              | undefined;
            const thinkingLevel =
              generationConfig?.thinkingConfig == null
                ? options.thinkingLevelForModel?.(modelOptions.model)
                : undefined;
            const response = await fetchImpl(
              buildEndpoint(modelOptions.model, options),
              {
                method: "POST",
                signal,
                headers: {
                  ...options.requestHeaders,
                  Authorization: `Bearer ${accessToken}`,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  ...request,
                  ...(thinkingLevel
                    ? {
                        generationConfig: {
                          ...generationConfig,
                          thinkingConfig: { thinkingLevel },
                        },
                      }
                    : {}),
                  ...(modelOptions.systemInstruction &&
                  request.systemInstruction == null
                    ? {
                        systemInstruction: {
                          role: "system",
                          parts: [{ text: modelOptions.systemInstruction }],
                        },
                      }
                    : {}),
                  ...(modelOptions.tools && request.tools == null
                    ? { tools: normalizeTools(modelOptions.tools) }
                    : {}),
                }),
              },
            );

            const payload = await response.json().catch(() => null);
            signal?.throwIfAborted();
            if (!response.ok) {
              throw buildError(
                response.status,
                payload,
                response.headers.get("retry-after"),
              );
            }
            if (
              payload?.candidates?.some(
                (candidate: { finishReason?: string }) =>
                  candidate.finishReason === "MAX_TOKENS",
              )
            ) {
              const usage = payload?.usageMetadata;
              throw Object.assign(new Error("MODEL_OUTPUT_TRUNCATED"), {
                usageMetadata: Object.fromEntries(
                  [
                    "promptTokenCount",
                    "candidatesTokenCount",
                    "thoughtsTokenCount",
                  ].flatMap((key) =>
                    Number.isSafeInteger(usage?.[key]) && usage[key] >= 0
                      ? [[key, usage[key]]]
                      : [],
                  ),
                ),
              });
            }

            return {
              response: buildResponseWrapper(payload),
            };
          };
          if (Number.isFinite(timeoutMs)) {
            return await runWithTimeout({
              operation: generate,
              timeoutMs,
              signal: parentSignal,
              timeoutMessage: "Analysis timed out: request deadline exceeded",
            });
          }
          return await generate(parentSignal);
        },
      };
    },
  };
}
