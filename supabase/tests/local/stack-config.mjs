import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const portSettings = [
  ["api", "port"],
  ["db", "port"],
  ["db", "shadow_port"],
  ["db.pooler", "port"],
  ["studio", "port"],
  ["inbucket", "port"],
  ["analytics", "port"],
  ["analytics", "vector_port"],
];

export function isolatedConfig(source, projectId, basePort) {
  assert(projectId.startsWith("moneko-test-"), "Expected a disposable project ID");
  assert(Number.isInteger(basePort) && basePort >= 1024 && basePort <= 65528);
  const pending = new Map(
    portSettings.map(([section, key], offset) => [`${section}.${key}`, basePort + offset]),
  );
  let section = "";
  let foundProject = false;
  const lines = source.split("\n").map((line) => {
    const text = line.trim();
    if (text.startsWith("[") && text.endsWith("]")) section = text.slice(1, -1);
    assert(section !== "remotes" && !section.startsWith("remotes."), "Remote CLI configuration cannot be staged");
    const key = text.split("=", 1)[0].trim();
    if (!section && key === "project_id") {
      foundProject = true;
      return `project_id = ${JSON.stringify(projectId)}`;
    }
    const setting = `${section}.${key}`;
    if (!pending.has(setting)) {
      if (text.includes("=") && !text.startsWith("#")) {
        assert(key !== "port" && !key.endsWith("_port"), `Review isolation for new port setting: ${setting}`);
      }
      return line;
    }
    const port = pending.get(setting);
    pending.delete(setting);
    return `${key} = ${port}`;
  });
  assert(foundProject && pending.size === 0, "Local config layout changed; review port isolation");
  assert(!source.includes("[edge_runtime.secrets]"), "Review checked-in Edge secrets before staging");
  // Synthetic per-run values, read from the runner's environment at start.
  // They let suites call internal routes as a scheduler would.
  const secrets = Object.entries(localEdgeSecretNames)
    .map(([name, variable]) => `${name} = "env(${variable})"`);
  return [...lines, "", "[edge_runtime.secrets]", ...secrets, ""].join("\n");
}

export const localEdgeSecretNames = {
  INTERNAL_SERVICE_SECRET: "MONEKO_LOCAL_INTERNAL_SECRET",
  MONEKO_INTERNAL_API_KEY: "MONEKO_LOCAL_INTERNAL_SECRET",
  // The key an Edge Function sends to another one (resolveInternalFunctionKey):
  // email-import-review-submit calls save-transactions-batch with it.
  SECRET_SUPABASE_SERVICE_ROLE_API_KEY: "MONEKO_LOCAL_INTERNAL_SECRET",
  // The Plaid boundary: synthetic credentials for the loopback stub
  // (plaid-stub.mjs) that shared/plaid-client.ts accepts only in this stack.
  PLAID_CLIENT_ID: "MONEKO_LOCAL_PLAID_CLIENT_ID",
  PLAID_SECRET: "MONEKO_LOCAL_PLAID_SECRET",
  PLAID_ENV: "MONEKO_LOCAL_PLAID_ENV",
  PLAID_ENCRYPTION_KEY: "MONEKO_LOCAL_PLAID_ENCRYPTION_KEY",
  MONEKO_LOCAL_PLAID_STUB_URL: "MONEKO_LOCAL_PLAID_STUB_URL",
  // The model and Resend boundaries: synthetic credentials for the loopback
  // provider stub (provider-stub.mjs) that shared/vertex-ai-chat.ts and
  // shared/resend-api.ts accept only in this stack. The service account has
  // no private key, so nothing can sign a Google token exchange with it.
  GOOGLE_CLOUD_SERVICE_ACCOUNT: "MONEKO_LOCAL_GOOGLE_CLOUD_SERVICE_ACCOUNT",
  GEMINI_API_KEY: "MONEKO_LOCAL_GEMINI_API_KEY",
  MONEKO_LOCAL_AI_STUB_URL: "MONEKO_LOCAL_AI_STUB_URL",
  RESEND_API_KEY: "MONEKO_LOCAL_RESEND_API_KEY",
  RESEND_WEBHOOK_SECRET: "MONEKO_LOCAL_RESEND_WEBHOOK_SECRET",
  MONEKO_LOCAL_RESEND_STUB_URL: "MONEKO_LOCAL_RESEND_STUB_URL",
  // Firebase: a synthetic service account with a key of its own. The staged
  // functions send its pushes to the provider stub (redirectFirebase).
  FIREBASE_PROJECT_ID: "MONEKO_LOCAL_FIREBASE_PROJECT_ID",
  FIREBASE_SERVICE_ACCOUNT_JSON: "MONEKO_LOCAL_FIREBASE_SERVICE_ACCOUNT",
  // The legacy keys are retired. The staged functions read these two names
  // wherever the source names a legacy key variable (retireLegacyKeyNames),
  // and both hold a value no service accepts.
  MONEKO_RETIRED_SERVICE_ROLE_KEY: "MONEKO_LOCAL_RETIRED_KEY",
  MONEKO_RETIRED_ANON_KEY: "MONEKO_LOCAL_RETIRED_KEY",
};

// The runtime always sets the legacy key variables itself, to working legacy
// keys. Staging the functions with other names in their place is how every
// run proves that nothing still depends on a legacy key: a function that
// reads one gets the retired value and its requests are refused.
export const retiredLegacyKeyNames = {
  SUPABASE_SERVICE_ROLE_KEY: "MONEKO_RETIRED_SERVICE_ROLE_KEY",
  SUPABASE_ANON_KEY: "MONEKO_RETIRED_ANON_KEY",
};

export function retireLegacyKeyNames(source) {
  let staged = source;
  for (const [name, retired] of Object.entries(retiredLegacyKeyNames)) {
    staged = staged.replaceAll(name, retired);
  }
  return staged;
}

// Five functions name Google's two hosts for pushes. Their staged copies name
// the provider stub instead, so no run can reach Firebase or a real phone.
export function redirectFirebase(source, basePort) {
  const stub = `http://host.docker.internal:${providerStubPort(basePort)}`;
  return source
    .replaceAll("https://oauth2.googleapis.com", stub)
    .replaceAll("https://fcm.googleapis.com", stub);
}

// The stubs listen on the host loopback in the run's private port block
// (the stack uses basePort..basePort+7; the file-import worker basePort+11);
// Docker Desktop forwards host.docker.internal from the Edge runtime to them.
export const plaidStubPort = (basePort) => basePort + 9;
export const providerStubPort = (basePort) => basePort + 10;

// Random per-run values for every staged secret; never hosted or provider keys.
export function localSecretValues(basePort, random) {
  return {
    MONEKO_LOCAL_INTERNAL_SECRET: random(32).toString("hex"),
    MONEKO_LOCAL_PLAID_CLIENT_ID: `local-${random(12).toString("hex")}`,
    MONEKO_LOCAL_PLAID_SECRET: random(32).toString("hex"),
    MONEKO_LOCAL_PLAID_ENV: "sandbox",
    MONEKO_LOCAL_PLAID_ENCRYPTION_KEY: random(32).toString("base64"),
    MONEKO_LOCAL_PLAID_STUB_URL: `http://host.docker.internal:${plaidStubPort(basePort)}`,
    MONEKO_LOCAL_GOOGLE_CLOUD_SERVICE_ACCOUNT: JSON.stringify({
      type: "service_account",
      project_id: "moneko-local-test",
      client_email: `local-${random(6).toString("hex")}@moneko-local-test.invalid`,
    }),
    MONEKO_LOCAL_GEMINI_API_KEY: `local-${random(24).toString("hex")}`,
    MONEKO_LOCAL_AI_STUB_URL: `http://host.docker.internal:${providerStubPort(basePort)}`,
    MONEKO_LOCAL_RESEND_API_KEY: `local-${random(24).toString("hex")}`,
    MONEKO_LOCAL_RESEND_WEBHOOK_SECRET: `whsec_${random(24).toString("base64")}`,
    MONEKO_LOCAL_RESEND_STUB_URL: `http://host.docker.internal:${providerStubPort(basePort)}`,
    MONEKO_LOCAL_FIREBASE_PROJECT_ID: "moneko-local-push",
    MONEKO_LOCAL_FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
      type: "service_account",
      project_id: "moneko-local-push",
      client_email: "push@moneko-local-push.invalid",
      private_key_id: random(8).toString("hex"),
      private_key: generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      }).privateKey,
    }),
    MONEKO_LOCAL_RETIRED_KEY: `retired-legacy-key-${random(16).toString("hex")}`,
  };
}

export function localConnections(status, basePort) {
  const api = new URL(status.API_URL);
  const db = new URL(status.DB_URL);
  assert.equal(api.origin, `http://127.0.0.1:${basePort}`, "Unexpected local API origin");
  assert.equal(api.href, `${api.origin}/`, "Unexpected local API URL");
  assert.equal(db.protocol, "postgresql:");
  assert.equal(db.host, `127.0.0.1:${basePort + 1}`, "Unexpected local database host");
  assert.equal(db.pathname, "/postgres");
  assert.equal(db.search, "", "Database URL cannot override connection settings");
  assert.equal(db.hash, "");
  // The public key every client uses. It is the publishable key; "anon key"
  // stays its name here because the apps' own build settings keep that name.
  const anonKey = status.PUBLISHABLE_KEY;
  assert(typeof anonKey === "string" && anonKey.startsWith("sb_publishable_"), "Local publishable key is required");
  // Server-side callers only (the import worker, a database webhook).
  const secretKey = status.SECRET_KEY;
  assert(typeof secretKey === "string" && secretKey.startsWith("sb_secret_"), "Local secret key is required");
  return { api: api.origin, db: db.href, anonKey, secretKey };
}

export function isolatedEnvironment(source, home) {
  const socket = source.DOCKER_HOST;
  if (socket) {
    assert(socket.startsWith("unix:///"), "Use a local Docker Unix socket");
  }
  // In particular, do not forward hosted credentials, .env loaders, PG* settings,
  // external provider keys, HTTP proxies, or a Docker context pointing elsewhere.
  return {
    PATH: source.PATH,
    HOME: home,
    TMPDIR: home,
    SUPABASE_TELEMETRY_DISABLED: "true",
    ...(socket ? { DOCKER_HOST: socket } : {}),
  };
}
