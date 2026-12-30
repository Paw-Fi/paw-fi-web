/// <reference lib="deno.ns" />

// The Supabase client loads it (import_map.json); deploy tools upload only what our files import.
import "./native-fetch.ts";

/**
 * The one place that decides which Supabase API key server code uses.
 *
 * Supabase injects the new keys as JSON objects keyed by name
 * (`SUPABASE_SECRET_KEYS`, `SUPABASE_PUBLISHABLE_KEYS`); the key named
 * `default` is the project's own. The legacy JWT keys
 * (`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`) are the fallback until
 * they are switched off.
 *
 * Setting the function secret `MONEKO_SUPABASE_LEGACY_KEYS=true` puts the
 * legacy keys first again, for every function, without a deploy.
 */

const DEFAULT_KEY_NAME = "default";

function readEnv(name: string): string | undefined {
  const value = Deno.env.get(name)?.trim();
  return value ? value : undefined;
}

function readDefaultKey(name: string): string | undefined {
  const raw = readEnv(name);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const value = (parsed as Record<string, unknown>)[DEFAULT_KEY_NAME];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

function legacyKeysFirst(): boolean {
  return readEnv("MONEKO_SUPABASE_LEGACY_KEYS")?.toLowerCase() === "true";
}

function resolveKey(
  newKeysVariable: string,
  legacyVariable: string,
): string | undefined {
  const current = readDefaultKey(newKeysVariable);
  const legacy = readEnv(legacyVariable);
  return legacyKeysFirst() ? (legacy ?? current) : (current ?? legacy);
}

/** The key that bypasses row-level security. Server code only. */
export function supabaseSecretKey(): string | undefined {
  return resolveKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
}

/** The public key that clients use; requests with it obey row-level security. */
export function supabasePublishableKey(): string | undefined {
  return resolveKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
}
