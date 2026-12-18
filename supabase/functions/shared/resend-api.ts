// The Resend HTTP API origin. Kept free of imports so every Resend caller can
// use it.
//
// Test-only seam for the disposable Local Supabase runner, which serves a
// deterministic Resend stub on the Docker host (tests/local/provider-stub.mjs).
// It is honoured only inside the local CLI stack (the Edge runtime reaches the
// API as http://kong:8000 there, never in hosted projects), for a plain http
// origin on the Docker host. Any other value fails closed instead of falling
// back to Resend.
const RESEND_API_ORIGIN = "https://api.resend.com";
const LOCAL_RESEND_STUB_URL_ENV = "MONEKO_LOCAL_RESEND_STUB_URL";
const LOCAL_RESEND_STUB_HOST = "host.docker.internal";
const LOCAL_SUPABASE_EDGE_API_HOST = "kong";

export function resolveResendApiBaseUrl(
  readEnv: (name: string) => string | undefined = readRuntimeEnv,
): string {
  const stubUrl = readEnv(LOCAL_RESEND_STUB_URL_ENV)?.trim();
  if (!stubUrl) return RESEND_API_ORIGIN;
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
    stub.hostname === LOCAL_RESEND_STUB_HOST &&
    stub.port !== "" &&
    stub.username === "" &&
    stub.password === "" &&
    stub.pathname === "/" &&
    stub.search === "" &&
    stub.hash === "";
  if (!isLocalStub) {
    throw new Error(
      `${LOCAL_RESEND_STUB_URL_ENV} is only allowed in a local test stack`,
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
