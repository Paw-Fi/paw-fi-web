/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

function restoreEnv(key: string, value: string | undefined) {
  if (value == null) {
    Deno.env.delete(key);
    return;
  }
  Deno.env.set(key, value);
}

Deno.test("authenticateInternalSecret re-reads env on each call", async () => {
  const originalSecretApiKey = Deno.env.get(
    "SECRET_SUPABASE_SERVICE_ROLE_API_KEY",
  );

  try {
    Deno.env.set("SECRET_SUPABASE_SERVICE_ROLE_API_KEY", "first-secret");

    const { authenticateInternalSecret } = await import(
      `../shared/auth.ts?test=${crypto.randomUUID()}`
    );

    const first = await authenticateInternalSecret(
      new Request("http://localhost", {
        headers: { "X-Moneko-Internal-Key": "first-secret" },
      }),
    );
    assertEquals(first.success, true);

    Deno.env.set("SECRET_SUPABASE_SERVICE_ROLE_API_KEY", "rotated-secret");

    const second = await authenticateInternalSecret(
      new Request("http://localhost", {
        headers: { "X-Moneko-Internal-Key": "rotated-secret" },
      }),
    );
    assertEquals(second.success, true);
  } finally {
    restoreEnv("SECRET_SUPABASE_SERVICE_ROLE_API_KEY", originalSecretApiKey);
  }
});

Deno.test(
  "authenticateInternalSecret accepts legacy X-Internal-Service-Secret header",
  async () => {
    const originalSecretApiKey = Deno.env.get(
      "SECRET_SUPABASE_SERVICE_ROLE_API_KEY",
    );

    try {
      Deno.env.set("SECRET_SUPABASE_SERVICE_ROLE_API_KEY", "legacy-secret");

      const { authenticateInternalSecret } = await import(
        `../shared/auth.ts?test=${crypto.randomUUID()}`
      );

      const result = await authenticateInternalSecret(
        new Request("http://localhost", {
          headers: { "X-Internal-Service-Secret": "legacy-secret" },
        }),
      );

      assertEquals(result.success, true);
      assertEquals(result.isInternalService, true);
    } finally {
      restoreEnv("SECRET_SUPABASE_SERVICE_ROLE_API_KEY", originalSecretApiKey);
    }
  },
);

Deno.test(
  "resolveInternalFunctionKey prefers SECRET_SUPABASE_SERVICE_ROLE_API_KEY",
  async () => {
    const originalSecretApiKey = Deno.env.get(
      "SECRET_SUPABASE_SERVICE_ROLE_API_KEY",
    );

    try {
      Deno.env.set("SECRET_SUPABASE_SERVICE_ROLE_API_KEY", "secret-api-key");

      const { resolveInternalFunctionKey } = await import(
        `../shared/auth.ts?test=${crypto.randomUUID()}`
      );

      assertEquals(resolveInternalFunctionKey(), "secret-api-key");

      Deno.env.delete("SECRET_SUPABASE_SERVICE_ROLE_API_KEY");
      assertEquals(resolveInternalFunctionKey(), "");
    } finally {
      restoreEnv("SECRET_SUPABASE_SERVICE_ROLE_API_KEY", originalSecretApiKey);
    }
  },
);

Deno.test(
  "resolveInternalFunctionKeyWithSource reports selected source",
  async () => {
    const originalSecretApiKey = Deno.env.get(
      "SECRET_SUPABASE_SERVICE_ROLE_API_KEY",
    );

    try {
      Deno.env.set("SECRET_SUPABASE_SERVICE_ROLE_API_KEY", "secret-api-key");

      const { resolveInternalFunctionKeyWithSource } = await import(
        `../shared/auth.ts?test=${crypto.randomUUID()}`
      );

      const first = resolveInternalFunctionKeyWithSource();
      assertEquals(first.source, "SECRET_SUPABASE_SERVICE_ROLE_API_KEY");
      assertEquals(first.key, "secret-api-key");

      Deno.env.delete("SECRET_SUPABASE_SERVICE_ROLE_API_KEY");
      const second = resolveInternalFunctionKeyWithSource();
      assertEquals(second.source, "none");
      assertEquals(second.key, "");
    } finally {
      restoreEnv("SECRET_SUPABASE_SERVICE_ROLE_API_KEY", originalSecretApiKey);
    }
  },
);

Deno.test(
  "resolveAnyInternalFunctionKey falls back to INTERNAL_SERVICE_SECRET",
  async () => {
    const originalSecretApiKey = Deno.env.get(
      "SECRET_SUPABASE_SERVICE_ROLE_API_KEY",
    );
    const originalInternalServiceSecret = Deno.env.get(
      "INTERNAL_SERVICE_SECRET",
    );

    try {
      Deno.env.delete("SECRET_SUPABASE_SERVICE_ROLE_API_KEY");
      Deno.env.set("INTERNAL_SERVICE_SECRET", "internal-service-secret");

      const { resolveAnyInternalFunctionKey } = await import(
        `../shared/auth.ts?test=${crypto.randomUUID()}`
      );

      assertEquals(resolveAnyInternalFunctionKey(), "internal-service-secret");
    } finally {
      restoreEnv("SECRET_SUPABASE_SERVICE_ROLE_API_KEY", originalSecretApiKey);
      restoreEnv("INTERNAL_SERVICE_SECRET", originalInternalServiceSecret);
    }
  },
);

Deno.test(
  "a call to another function carries the internal key and no Supabase key",
  async () => {
    // JWT-shaped, like the legacy anon and service_role keys (built here so
    // that no tracked file carries such a key).
    const part = (value: unknown) =>
      btoa(JSON.stringify(value)).replaceAll("=", "");
    const legacyJwt = `${part({ alg: "HS256" })}.${
      part({ role: "service_role" })
    }.${part("signature")}`;
    const names = [
      "SECRET_SUPABASE_SERVICE_ROLE_API_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      "SUPABASE_ANON_KEY",
    ];
    const originals = names.map((name) => Deno.env.get(name));

    try {
      for (const name of names) Deno.env.set(name, legacyJwt);

      const { buildInternalInvokeHeaders } = await import(
        `../shared/auth.ts?test=${crypto.randomUUID()}`
      );

      assertEquals(buildInternalInvokeHeaders("internal-key"), {
        "X-Moneko-Internal-Key": "internal-key",
        "X-Internal-Service-Secret": "internal-key",
      });
    } finally {
      names.forEach((name, index) => restoreEnv(name, originals[index]));
    }
  },
);
