/// <reference lib="deno.ns" />

import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { resolveResendApiBaseUrl } from "../shared/resend-api.ts";
import {
  createVertexGenerativeAI,
  LOCAL_AI_STUB_ACCESS_TOKEN,
  resolveVertexAiStubOrigin,
} from "../shared/vertex-ai-chat.ts";

// The Local Supabase runner's model and Resend stubs (tests/local/provider-stub.mjs)
// follow the Plaid seam: honoured only inside the local CLI stack, for a plain
// http origin on the Docker host, and failing closed for any other value.

const reader = (values: Record<string, string | undefined>) => (name: string) =>
  values[name];

const seams = [
  {
    name: "Vertex AI",
    variable: "MONEKO_LOCAL_AI_STUB_URL",
    resolve: (values: Record<string, string | undefined>) =>
      resolveVertexAiStubOrigin(reader(values)),
    unset: null,
  },
  {
    name: "Resend",
    variable: "MONEKO_LOCAL_RESEND_STUB_URL",
    resolve: (values: Record<string, string | undefined>) =>
      resolveResendApiBaseUrl(reader(values)),
    unset: "https://api.resend.com",
  },
];

for (const seam of seams) {
  const localStack = {
    SUPABASE_URL: "http://kong:8000",
    [seam.variable]: "http://host.docker.internal:41010",
  };

  Deno.test(
    `${seam.name} stub seam: the provider is used when no stub is configured`,
    () => {
      assertEquals(
        seam.resolve({ SUPABASE_URL: "https://abc.supabase.co" }),
        seam.unset,
      );
      assertEquals(seam.resolve({}), seam.unset);
      assertEquals(
        seam.resolve({ ...localStack, [seam.variable]: "  " }),
        seam.unset,
      );
    },
  );

  Deno.test(
    `${seam.name} stub seam: the stub is honoured only inside the local CLI stack`,
    () => {
      assertEquals(
        seam.resolve(localStack),
        "http://host.docker.internal:41010",
      );
      assertEquals(
        seam.resolve({
          ...localStack,
          [seam.variable]: "http://host.docker.internal:41010/",
        }),
        "http://host.docker.internal:41010",
      );
    },
  );

  Deno.test(
    `${seam.name} stub seam: fails closed everywhere else, never falling back to the provider`,
    () => {
      const refused: Array<Record<string, string | undefined>> = [
        // Hosted projects reach their API on a public host, not the local gateway.
        { ...localStack, SUPABASE_URL: "https://abc.supabase.co" },
        { ...localStack, SUPABASE_URL: "https://kong.example.com" },
        { ...localStack, SUPABASE_URL: undefined },
        { ...localStack, SUPABASE_URL: "not a url" },
        // Only a plain http origin on the Docker host.
        {
          ...localStack,
          [seam.variable]: "https://host.docker.internal:41010",
        },
        { ...localStack, [seam.variable]: "http://evil.example:41010" },
        { ...localStack, [seam.variable]: "http://127.0.0.1:41010" },
        {
          ...localStack,
          [seam.variable]: "http://host.docker.internal.evil.example:41010",
        },
        { ...localStack, [seam.variable]: "http://host.docker.internal" },
        {
          ...localStack,
          [seam.variable]: "http://user:pw@host.docker.internal:41010",
        },
        {
          ...localStack,
          [seam.variable]: "http://host.docker.internal:41010/proxy",
        },
        {
          ...localStack,
          [seam.variable]: "http://host.docker.internal:41010/?to=x",
        },
        {
          ...localStack,
          [seam.variable]: "http://host.docker.internal:41010/#x",
        },
        { ...localStack, [seam.variable]: "host.docker.internal:41010" },
        { ...localStack, [seam.variable]: "https://aiplatform.googleapis.com" },
        { ...localStack, [seam.variable]: "https://api.resend.com" },
        { ...localStack, [seam.variable]: "test-key" },
      ];
      for (const values of refused) {
        assertThrows(
          () => seam.resolve(values),
          Error,
          "only allowed in a local test stack",
          JSON.stringify(values),
        );
      }
    },
  );
}

const stubEnv = ["SUPABASE_URL", "MONEKO_LOCAL_AI_STUB_URL"] as const;

async function withEnv(
  values: Record<(typeof stubEnv)[number], string | undefined>,
  run: () => Promise<void>,
) {
  const saved = stubEnv.map((name) => [name, Deno.env.get(name)] as const);
  const apply = (name: string, value: string | undefined) =>
    value == null ? Deno.env.delete(name) : Deno.env.set(name, value);
  try {
    for (const name of stubEnv) apply(name, values[name]);
    await run();
  } finally {
    for (const [name, value] of saved) apply(name, value);
  }
}

// A service account without a private key: nothing could sign a Google token
// exchange with it, so the stub path must not need one.
const syntheticServiceAccount = JSON.stringify({
  project_id: "moneko-local-test",
  client_email: "local-ai-stub@moneko-local-test.invalid",
});

function recordingClient(calls: Array<{ url: string; init?: RequestInit }>) {
  return createVertexGenerativeAI({
    project: "moneko-local-test",
    location: "global",
    serviceAccountJson: syntheticServiceAccount,
    fetchImpl: (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return Promise.resolve(
        Response.json({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "ok" }] },
              finishReason: "STOP",
            },
          ],
        }),
      );
    },
  }).getGenerativeModel({ model: "gemini-2.5-flash" });
}

Deno.test(
  "Vertex AI stub seam: model calls reach only the stub, with its fixed bearer and no Google token exchange",
  async () => {
    await withEnv(
      {
        SUPABASE_URL: "http://kong:8000",
        MONEKO_LOCAL_AI_STUB_URL: "http://host.docker.internal:41010",
      },
      async () => {
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        const response = await recordingClient(calls).generateContent({
          contents: [{ role: "user", parts: [{ text: "ラーメン 980円" }] }],
        });
        assertEquals(response.response.text(), "ok");
        assertEquals(
          calls.map(({ url }) => url),
          [
            "http://host.docker.internal:41010/v1/projects/moneko-local-test/locations/global/publishers/google/models/gemini-2.5-flash:generateContent",
          ],
        );
        assertEquals(
          new Headers(calls[0].init?.headers).get("Authorization"),
          `Bearer ${LOCAL_AI_STUB_ACCESS_TOKEN}`,
        );
      },
    );
  },
);

Deno.test(
  "Vertex AI stub seam: an invalid stub refuses the model call before any request",
  async () => {
    await withEnv(
      {
        SUPABASE_URL: "https://abc.supabase.co",
        MONEKO_LOCAL_AI_STUB_URL: "http://host.docker.internal:41010",
      },
      async () => {
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        await assertRejects(
          () =>
            recordingClient(calls).generateContent({
              contents: [{ role: "user", parts: [{ text: "قهوة ١٥ درهم" }] }],
            }),
          Error,
          "only allowed in a local test stack",
        );
        assertEquals(calls, []);
      },
    );
  },
);
