import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../../../", import.meta.url));

export const liveSuites = {
  "chat.local.mjs": ["chat_sessions", "chat_messages"],
  "transactions.local.mjs": [
    "save-wallet", "save-expense", "save-income", "update-transactions-batch",
    "list-wallets", "delete-expense", "households-create-invite", "households-accept-invite",
    "create-wallet-transfer", "delete-wallet-transfer", "confirm-recurring-occurrence",
    "update-wallet", "archive-wallet", "restore-wallet", "delete-wallet",
    "update-expense", "update-wallet-transfer",
    "unconfirm-recurring-occurrence", "skip-recurring-occurrence",
  ],
};

const liveClientSuites = { "web-conversation-contract.ts": ["chat_sessions", "chat_messages"] };

function files(directory, suffixes) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix)))
    .map((entry) => resolve(entry.parentPath, entry.name))
    .sort();
}

export function edgeInventory(suiteResults = {}) {
  const root = resolve(web, "supabase/functions");
  const config = readFileSync(resolve(web, "supabase/config.toml"), "utf8");
  const tests = [
    ...files(resolve(web, "tests"), [".test.mjs"]),
    ...files(resolve(root, "_tests"), ["_test.ts", "_test.mjs"]),
  ].map((file) => [file.slice(web.length), readFileSync(file, "utf8")]);
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(resolve(root, entry.name, "index.ts")))
    .map(({ name }) => {
      const local = Object.entries({ ...liveSuites, ...liveClientSuites })
        .filter(([, endpoints]) => endpoints.includes(name))
        .map(([suite]) => suite);
      const configured = config.split(`[functions.${name}]`)[1]
        ?.split("\n[")[0].split("\n")
        .find((line) => line.trim().startsWith("verify_jwt"))?.split("=")[1]?.trim();
      const liveEvidence = local.map((suite) => ({ suite, result: suiteResults[suite] ?? "not run" }));
      const existingTestReferences = tests
        .filter(([, text]) => [`/${name}/`, `"${name}"`, `'${name}'`, `\`${name}\``]
          .some((needle) => text.includes(needle)))
        .map(([file]) => file);
      return {
        endpoint: name,
        verifyJwt: configured === undefined ? "CLI default" : configured === "true",
        registeredLocalSuites: local,
        liveEvidence,
        liveStatus: liveEvidence.some(({ result }) => result === "passed") ? "verified"
          : liveEvidence.some(({ result }) => result === "failed") ? "registered suite failed"
          : local.length ? "registered suite not run"
          : existingTestReferences.length ? "static references only" : "no registered scenario or test reference",
        // A text match is a discovery lead, not proof the test runs the handler.
        existingTestReferences,
      };
    })
    .sort((a, b) => a.endpoint.localeCompare(b.endpoint));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(edgeInventory(), null, 2));
}
