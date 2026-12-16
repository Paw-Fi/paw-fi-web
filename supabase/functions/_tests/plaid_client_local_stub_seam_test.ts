/// <reference lib="deno.ns" />

import {
  assertEquals,
  assertThrows,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { resolvePlaidBaseUrl } from "../shared/plaid-client.ts";

const localStack = {
  SUPABASE_URL: "http://kong:8000",
  MONEKO_LOCAL_PLAID_STUB_URL: "http://host.docker.internal:41009",
};
const reader = (values: Record<string, string | undefined>) => (name: string) =>
  values[name];

Deno.test(
  "Plaid base URL: real environments are used when no stub is configured",
  () => {
    const hosted = reader({ SUPABASE_URL: "https://abc.supabase.co" });
    assertEquals(
      resolvePlaidBaseUrl("sandbox", hosted),
      "https://sandbox.plaid.com",
    );
    assertEquals(
      resolvePlaidBaseUrl("development", hosted),
      "https://development.plaid.com",
    );
    assertEquals(
      resolvePlaidBaseUrl("production", hosted),
      "https://production.plaid.com",
    );
    assertEquals(
      resolvePlaidBaseUrl("unknown", hosted),
      "https://sandbox.plaid.com",
    );
    assertEquals(
      resolvePlaidBaseUrl(
        "production",
        reader({ ...localStack, MONEKO_LOCAL_PLAID_STUB_URL: "  " }),
      ),
      "https://production.plaid.com",
    );
  },
);

Deno.test(
  "Plaid base URL: the local stub is honoured only inside the local CLI stack in sandbox",
  () => {
    assertEquals(
      resolvePlaidBaseUrl("sandbox", reader(localStack)),
      "http://host.docker.internal:41009",
    );
  },
);

Deno.test(
  "Plaid base URL: the stub seam fails closed everywhere else, never falling back to Plaid",
  () => {
    const refused: Array<[string, Record<string, string | undefined>]> = [
      // Hosted projects reach their API on a public host, not the local gateway.
      ["sandbox", { ...localStack, SUPABASE_URL: "https://abc.supabase.co" }],
      ["sandbox", { ...localStack, SUPABASE_URL: "https://kong.example.com" }],
      ["sandbox", { ...localStack, SUPABASE_URL: undefined }],
      ["sandbox", { ...localStack, SUPABASE_URL: "not a url" }],
      // Never in a live Plaid environment.
      ["production", localStack],
      ["development", localStack],
      // Only a plain http origin on the Docker host.
      [
        "sandbox",
        {
          ...localStack,
          MONEKO_LOCAL_PLAID_STUB_URL: "https://host.docker.internal:41009",
        },
      ],
      [
        "sandbox",
        {
          ...localStack,
          MONEKO_LOCAL_PLAID_STUB_URL: "http://evil.example:41009",
        },
      ],
      [
        "sandbox",
        {
          ...localStack,
          MONEKO_LOCAL_PLAID_STUB_URL: "http://127.0.0.1:41009",
        },
      ],
      [
        "sandbox",
        {
          ...localStack,
          MONEKO_LOCAL_PLAID_STUB_URL:
            "http://host.docker.internal.evil.example:41009",
        },
      ],
      [
        "sandbox",
        {
          ...localStack,
          MONEKO_LOCAL_PLAID_STUB_URL: "http://host.docker.internal",
        },
      ],
      [
        "sandbox",
        {
          ...localStack,
          MONEKO_LOCAL_PLAID_STUB_URL:
            "http://user:pw@host.docker.internal:41009",
        },
      ],
      [
        "sandbox",
        {
          ...localStack,
          MONEKO_LOCAL_PLAID_STUB_URL:
            "http://host.docker.internal:41009/proxy",
        },
      ],
      [
        "sandbox",
        {
          ...localStack,
          MONEKO_LOCAL_PLAID_STUB_URL:
            "http://host.docker.internal:41009/?to=x",
        },
      ],
      [
        "sandbox",
        {
          ...localStack,
          MONEKO_LOCAL_PLAID_STUB_URL: "host.docker.internal:41009",
        },
      ],
      [
        "sandbox",
        {
          ...localStack,
          MONEKO_LOCAL_PLAID_STUB_URL: "https://sandbox.plaid.com",
        },
      ],
    ];
    for (const [env, values] of refused) {
      assertThrows(
        () => resolvePlaidBaseUrl(env, reader(values)),
        Error,
        "only allowed in a local test stack",
        `${env} ${JSON.stringify(values)}`,
      );
    }
  },
);
