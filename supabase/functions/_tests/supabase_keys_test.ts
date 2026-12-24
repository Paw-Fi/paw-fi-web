import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

import {
  supabasePublishableKey,
  supabaseSecretKey,
} from "../shared/supabase-keys.ts";

const variables = [
  "SUPABASE_SECRET_KEYS",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_PUBLISHABLE_KEYS",
  "SUPABASE_ANON_KEY",
  "MONEKO_SUPABASE_LEGACY_KEYS",
] as const;

function withEnv(values: Record<string, string>, run: () => void) {
  const before = new Map(variables.map((name) => [name, Deno.env.get(name)]));
  try {
    for (const name of variables) Deno.env.delete(name);
    for (const [name, value] of Object.entries(values)) {
      Deno.env.set(name, value);
    }
    run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
}

Deno.test(
  "server code uses the default new key when Supabase provides one",
  () => {
    withEnv(
      {
        SUPABASE_SECRET_KEYS: JSON.stringify({
          default: "sb_secret_default",
          other: "sb_secret_other",
        }),
        SUPABASE_SERVICE_ROLE_KEY: "legacy-service",
        SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({
          default: "sb_publishable_default",
        }),
        SUPABASE_ANON_KEY: "legacy-anon",
      },
      () => {
        assertEquals(supabaseSecretKey(), "sb_secret_default");
        assertEquals(supabasePublishableKey(), "sb_publishable_default");
      },
    );
  },
);

Deno.test("the legacy key is the fallback when no new key is provided", () => {
  for (
    const newKeys of [
      undefined,
      "",
      "not json",
      "[]",
      JSON.stringify({ other: "sb_secret_other" }),
      JSON.stringify({ default: "  " }),
      JSON.stringify({ default: 7 }),
    ]
  ) {
    withEnv(
      {
        ...(newKeys === undefined ? {} : {
          SUPABASE_SECRET_KEYS: newKeys,
          SUPABASE_PUBLISHABLE_KEYS: newKeys,
        }),
        SUPABASE_SERVICE_ROLE_KEY: "legacy-service",
        SUPABASE_ANON_KEY: "legacy-anon",
      },
      () => {
        assertEquals(supabaseSecretKey(), "legacy-service", String(newKeys));
        assertEquals(supabasePublishableKey(), "legacy-anon", String(newKeys));
      },
    );
  }
});

Deno.test(
  "the new key works when the legacy variables are gone or invalid placeholders are never preferred",
  () => {
    withEnv(
      {
        SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_default" }),
        SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({
          default: "sb_publishable_default",
        }),
      },
      () => {
        assertEquals(supabaseSecretKey(), "sb_secret_default");
        assertEquals(supabasePublishableKey(), "sb_publishable_default");
      },
    );
    withEnv(
      {
        SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_default" }),
        SUPABASE_SERVICE_ROLE_KEY: "invalid",
        SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({
          default: "sb_publishable_default",
        }),
        SUPABASE_ANON_KEY: "invalid",
      },
      () => {
        assertEquals(supabaseSecretKey(), "sb_secret_default");
        assertEquals(supabasePublishableKey(), "sb_publishable_default");
      },
    );
  },
);

Deno.test("one function secret puts the legacy keys first again", () => {
  for (const flag of ["true", "TRUE", " true "]) {
    withEnv(
      {
        MONEKO_SUPABASE_LEGACY_KEYS: flag,
        SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_default" }),
        SUPABASE_SERVICE_ROLE_KEY: "legacy-service",
        SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({
          default: "sb_publishable_default",
        }),
        SUPABASE_ANON_KEY: "legacy-anon",
      },
      () => {
        assertEquals(supabaseSecretKey(), "legacy-service", flag);
        assertEquals(supabasePublishableKey(), "legacy-anon", flag);
      },
    );
  }
  // The switch never leaves a function without a key.
  withEnv(
    {
      MONEKO_SUPABASE_LEGACY_KEYS: "true",
      SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_default" }),
      SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({
        default: "sb_publishable_default",
      }),
    },
    () => {
      assertEquals(supabaseSecretKey(), "sb_secret_default");
      assertEquals(supabasePublishableKey(), "sb_publishable_default");
    },
  );
  for (const flag of ["false", "", "1", "yes"]) {
    withEnv(
      {
        MONEKO_SUPABASE_LEGACY_KEYS: flag,
        SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_default" }),
        SUPABASE_SERVICE_ROLE_KEY: "legacy-service",
      },
      () => {
        assertEquals(supabaseSecretKey(), "sb_secret_default", flag);
      },
    );
  }
});

Deno.test("no key at all reads as undefined, like a missing variable", () => {
  withEnv({}, () => {
    assertEquals(supabaseSecretKey(), undefined);
    assertEquals(supabasePublishableKey(), undefined);
  });
});
