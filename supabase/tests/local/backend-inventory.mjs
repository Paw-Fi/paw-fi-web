import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../../../", import.meta.url));

export const liveSuites = {
  "activity-realtime.local.mjs": [],
  "preferences.local.mjs": [
    "update-preferred-language", "update-preferred-timezone", "update-preferred-platform",
    "update-financial-month-start-day", "update-preferred-currency",
  ],
  "transactions.local.mjs": [
    "save-wallet", "save-expense", "save-income", "update-transactions-batch",
    "list-wallets", "delete-expense", "households-create-invite", "households-accept-invite",
    "create-wallet-transfer", "delete-wallet-transfer", "confirm-recurring-occurrence",
    "update-wallet", "archive-wallet", "restore-wallet", "delete-wallet",
    "update-expense", "update-wallet-transfer",
    "unconfirm-recurring-occurrence", "skip-recurring-occurrence",
    "list-expenses", "list-income", "income-summary",
  ],
  "recurring-wallets.local.mjs": [
    "recurring-read", "recurring-lifecycle", "delete-recurring-template", "confirm-recurring-occurrence",
    "update-wallet-balance", "update-wallet-capture-setting",
  ],
  "households.local.mjs": [
    "households-summary", "households-compute-splits", "households-remind-member", "households-register-device",
    "save-expense", "update-expense", "delete-expense",
  ],
  "database-privileges.local.mjs": [],
  "transactions-journeys.local.mjs": [
    "acknowledge-income", "confirm-recurring-occurrence", "create-wallet-transfer",
    "delete-expense", "households-accept-invite", "households-create-invite",
    "households-summary", "income-summary", "list-expenses",
    "list-income", "list-wallets", "manage-user-categories", "save-expense", "save-income", "save-transactions-batch",
    "save-wallet", "update-expense", "update-transactions-batch",
  ],
  "wallets-journeys.local.mjs": [
    "archive-wallet", "confirm-recurring-occurrence", "create-wallet-transfer", "currency-rates", "delete-wallet",
    "delete-wallet-transfer", "list-wallets", "recurring-read", "restore-wallet", "save-expense", "save-income",
    "save-wallet", "update-expense", "update-recurring-occurrence", "update-transactions-batch", "update-wallet",
    "update-wallet-balance", "update-wallet-transfer", "wallets-overview",
  ],
  "financial-sequences.local.mjs": [
    "create-wallet-transfer", "delete-expense", "delete-wallet-transfer", "list-wallets", "save-expense", "save-income",
    "save-wallet", "update-expense", "update-wallet-transfer",
  ],
  "lifecycle-journeys.local.mjs": [
    "archive-wallet", "bank-sync-processor", "confirm-recurring-occurrence", "create-wallet-transfer", "delete-expense",
    "delete-wallet", "households-accept-invite", "households-create-invite", "households-summary", "list-recurring-occurrences",
    "list-wallets", "manage-user-categories", "plaid-create-link-token", "plaid-exchange-public-token", "plaid-webhook",
    "save-expense", "save-transactions-batch", "save-wallet", "unconfirm-recurring-occurrence", "update-expense",
    "wallets-overview",
  ],
  "transfers-journeys.local.mjs": [
    "create-wallet-transfer", "delete-expense", "delete-wallet", "delete-wallet-transfer", "list-wallets", "save-wallet",
    "update-wallet-transfer", "wallets-overview",
  ],
  "pockets-journeys.local.mjs": [
    "confirm-recurring-occurrence", "delete-expense", "generate-pocket-month-review", "households-accept-invite",
    "households-create-invite", "manage-user-categories", "pockets-month-review-notifications", "save-expense", "save-income",
    "save-wallet", "skip-recurring-occurrence", "unconfirm-recurring-occurrence", "update-expense", "update-financial-month-start-day",
  ],
  "spaces-journeys.local.mjs": [
    "delete-expense", "households-accept-invite", "households-compute-splits", "households-create-invite",
    "households-remind-member", "households-summary", "list-wallets", "save-expense", "save-wallet", "update-expense",
  ],
  "spaces-boundaries.local.mjs": [
    "delete-expense", "delete-wallet", "households-accept-invite", "households-create-invite", "households-revoke-invite",
    "households-summary", "households-validate-invite", "list-wallets", "save-expense", "save-wallet", "update-expense",
  ],
  "recurring-journeys.local.mjs": [
    "confirm-recurring-occurrence", "delete-expense", "delete-recurring-template", "delete-wallet",
    "list-recurring-occurrences", "list-wallets", "manage-user-categories", "recurring-lifecycle", "recurring-read", "save-expense", "save-income", "save-recurring-occurrence-override",
    "save-wallet", "skip-recurring-occurrence", "unconfirm-recurring-occurrence", "update-expense",
    "update-financial-month-start-day", "update-preferred-timezone", "update-recurring-occurrence",
    "update-transactions-batch",
  ],
  // Includes unlabelled iOS report pairing through the internal wallet save.
  "automation-journeys.local.mjs": [
    "archive-wallet", "classify-notification-capture", "delete-wallet", "email-import-review-inspect", "email-import-review-submit",
    "file-import-maintenance",
    "list-wallets", "save-expense", "save-income", "save-transactions-batch", "save-wallet", "save-wallet-transaction",
    "siri-assistant",
    "update-wallet-capture-setting",
  ],
  "public-growth-content.local.mjs": [
    "check-user-claim", "sitemap-generator", "pseo-manager",
  ],
  "dashboards-and-profiles.local.mjs": ["creator-notification-delivery-health"],
  "edge-error-reporting.local.mjs": ["edge-error-digest"],
  "merchants-and-categories.local.mjs": ["merchant-user-search", "merchant-logo-bootstrap", "categories"],
  "invites-and-imports.local.mjs": [
    "households-validate-invite", "households-revoke-invite", "email-import-settings", "email-import-sender-verify",
  ],
  "bank-and-wallet-controls.local.mjs": [
    "plaid-sync-transactions", "plaid-item-control", "update-wallet", "list-recurring-occurrences",
  ],
  "bank-sync-journeys.local.mjs": [
    "plaid-create-link-token", "plaid-exchange-public-token", "bank-sync-processor", "plaid-sync-transactions",
    "plaid-webhook", "plaid-item-control", "plaid-user-offboarding-cleanup", "save-wallet", "update-wallet", "list-wallets",
    "update-expense", "update-transactions-batch", "archive-wallet", "delete-wallet", "save-expense", "confirm-recurring-occurrence",
    "delete-expense", "save-transactions-batch",
  ],
  "category-catalog-compat.local.mjs": [
    "save-expense", "save-income", "save-transactions-batch", "update-expense", "update-transactions-batch",
  ],
  "reference-data.local.mjs": ["currency-rates", "get-subscription-products", "get-subscription"],
  "financial-reads.local.mjs": ["wallets-overview", "list-wallets"],
  "growth-support.local.mjs": [
    "get-referral-code", "validate-referral-code", "accept-referral", "support-ticket-create",
  ],
  "internal-endpoints.local.mjs": [
    "file-import-maintenance", "reset-financial-storage-cleanup", "plaid-user-offboarding-cleanup",
    "stripe-user-offboarding-cleanup",
    "merchant-resolution-worker", "process-subscription-followup-emails", "send-email", "expense-daily-nudges",
    "pockets-month-review-notifications", "households-process-notifications", "households-send-push-notification",
    "households-send-nudge", "households-process-invite-reminders",
    "plaid-webhook", "email-import-review-inspect", "reset-financial-storage-cleanup",
    "save-expense", "save-wallet", "households-create-invite", "households-accept-invite", "update-preferred-timezone",
  ],
  "qa-category-edits.local.mjs": [
    "save-wallet", "save-expense", "update-expense", "manage-user-categories", "list-wallets",
    "update-transactions-batch", "plaid-create-link-token", "plaid-exchange-public-token",
    "bank-sync-processor", "plaid-sync-transactions", "save-recurring-occurrence-override",
  ],
  "qa-wallet-accuracy.local.mjs": [
    "update-preferred-timezone", "save-wallet", "save-expense", "update-wallet-balance", "list-wallets",
    "wallets-overview", "create-wallet-transfer", "delete-wallet-transfer", "update-wallet-transfer",
    "households-compute-splits", "delete-wallet",
  ],
  "qa-installed-clients.local.mjs": [
    "save-wallet", "save-expense", "update-expense", "delete-expense", "list-wallets",
    "create-wallet-transfer", "delete-wallet-transfer",
  ],
  "qa-pockets.local.mjs": [
    "save-expense", "update-expense", "delete-expense", "update-financial-month-start-day",
    "households-create-invite", "households-accept-invite",
  ],
  "qa-file-import.local.mjs": [
    "save-transactions-batch", "file-import-maintenance", "save-wallet", "list-wallets",
    "households-create-invite", "households-accept-invite",
  ],
  "home-dashboard-reads.local.mjs": [
    "save-wallet", "save-expense", "save-income", "delete-expense", "create-wallet-transfer", "delete-wallet-transfer",
    "confirm-recurring-occurrence", "unconfirm-recurring-occurrence", "households-create-invite", "households-accept-invite",
  ],
  "pocket-rollover.local.mjs": [
    "save-expense", "update-financial-month-start-day", "confirm-recurring-occurrence",
    "unconfirm-recurring-occurrence", "skip-recurring-occurrence", "households-create-invite", "households-accept-invite",
  ],
  "import-recurring-series.local.mjs": [
    "save-transactions-batch", "save-wallet", "list-wallets", "save-expense", "update-expense", "confirm-recurring-occurrence", "recurring-read",
    "recurring-lifecycle", "unconfirm-recurring-occurrence", "delete-expense", "households-create-invite", "households-accept-invite",
  ],
  "recurring-suggestions.local.mjs": [
    "recurring-read", "recurring-lifecycle", "save-wallet", "list-wallets", "save-expense", "list-recurring-occurrences",
    "unconfirm-recurring-occurrence", "delete-recurring-template", "households-create-invite", "households-accept-invite",
  ],
  "recurring-series-context.local.mjs": [
    "save-wallet", "save-expense", "update-expense", "confirm-recurring-occurrence", "skip-recurring-occurrence", "recurring-lifecycle",
    "recurring-read", "delete-recurring-template", "associate-recurring-series", "households-create-invite",
    "households-accept-invite",
  ],
  "space-settlements-and-home.local.mjs": [
    "households-create-invite", "households-accept-invite", "save-expense", "delete-expense",
  ],
  "space-lifecycle-and-reset.local.mjs": [
    "households-create-invite", "households-accept-invite", "update-preferred-currency", "save-wallet",
    "create-wallet-transfer", "save-expense", "save-income", "confirm-recurring-occurrence", "manage-user-categories",
    "save-transactions-batch", "update-expense", "households-compute-splits", "delete-expense", "list-wallets",
  ],
  "app-start.local.mjs": [
    "feature-flags-check", "update-preferred-currency", "update-preferred-timezone", "update-preferred-language",
    "update-financial-month-start-day", "save-wallet", "list-wallets", "save-expense", "households-create-invite",
    "households-accept-invite",
  ],
  "bank-review-reads.local.mjs": [
    "plaid-create-link-token", "plaid-exchange-public-token", "bank-sync-processor", "plaid-sync-transactions",
    "plaid-webhook", "plaid-item-control", "sort-bank-payments", "save-expense", "update-expense",
  ],
  "public-table-access.local.mjs": ["households-create-invite", "households-accept-invite", "save-expense"],
  "ai-logging.local.mjs": ["analyze-expense", "save-transactions-batch", "save-wallet"],
  "email-import-inbound.local.mjs": [
    "resend-inbound-webhook", "email-import-settings", "email-import-sender-verify", "email-import-review-inspect",
    "email-import-review-submit",
  ],
  "reminder-pushes.local.mjs": [
    "expense-daily-nudges", "households-send-push-notification", "households-process-notifications",
    "households-register-device", "update-preferred-language", "update-preferred-timezone", "email-import-review-inspect",
    "save-expense", "confirm-recurring-occurrence", "recurring-read", "households-create-invite",
    "households-accept-invite",
  ],
  // RPC-only; loads and removes ~300k synthetic rows, so it runs last.
  "pockets-performance.local.mjs": [],
};

// These tests invoke handlers with fixture transports or provider replies.
// Register a suite only after checking the assertions and the handler it runs.
export const isolatedSuites = {
  "tests/retired-goal-acknowledgement.test.mjs": ["acknowledge-goal"],
  "tests/public-endpoint-exposure.test.mjs": ["send-email"],
  "tests/email-import-review-submit-handler.test.mjs": ["email-import-review-submit"],
  "tests/stripe-webhook-verification.test.mjs": ["stripe-webhook"],
  "tests/security-acknowledge-income-handler.test.mjs": ["acknowledge-income"],
  "tests/security-body-user-endpoints-handler.test.mjs": ["feature-flags-check"],
  "tests/security-bot-link-handler.test.mjs": ["verify-whatsapp-binding", "verify-telegram-binding"],
  "tests/security-preferred-currency-handler.test.mjs": ["update-preferred-currency"],
  "tests/security-transaction-reads-handler.test.mjs": ["list-expenses"],
  "tests/security-retired-assistant-login.test.mjs": [
    "list-expenses", "save-expense", "update-expense", "delete-expense",
  ],
  "tests/save-transactions-batch-privacy-handler.test.mjs": ["save-transactions-batch"],
  "tests/save-replay-after-leaving-handlers.test.mjs": ["save-expense", "save-income"],
  "tests/update-expense-no-wallet-handler.test.mjs": ["update-expense"],
  "tests/save-transactions-batch-saved-not-accessible-handler.test.mjs": ["save-transactions-batch"],
  "tests/wallet-capture-handler.test.mjs": ["save-wallet-transaction"],
  "tests/save-wallet-client-mutation-id.test.mjs": ["save-wallet"],
  "tests/ai-scenario-planner-plus.test.mjs": ["ai-scenario-planner"],
  "tests/manage-user-categories-learning.test.mjs": ["manage-user-categories"],
  "tests/email-import-settings.test.mjs": ["email-import-settings", "email-import-sender-verify"],
  "tests/household-invites.test.mjs": [
    "households-accept-invite", "households-create-invite", "households-process-invite-reminders",
    "households-revoke-invite", "households-validate-invite",
  ],
  "tests/invite-reminders-postgres.test.mjs": [
    "households-process-invite-reminders", "households-process-notifications", "households-send-push-notification",
  ],
  "tests/logging-reminders-postgres.test.mjs": [
    "email-import-review-inspect", "expense-daily-nudges", "households-process-notifications",
    "households-send-push-notification",
  ],
  "tests/recurring-confirm-push-postgres.test.mjs": [
    "households-process-notifications", "households-send-push-notification",
  ],
  "tests/notification-messages-postgres.test.mjs": [
    "households-process-notifications", "households-send-push-notification",
  ],
  "tests/notification-localization.test.mjs": [
    "households-process-notifications", "households-send-nudge", "households-send-push-notification",
  ],
  "tests/subscription-founder-followup.test.mjs": ["subscription-founder-followup"],
  "tests/year-in-review-postgres.test.mjs": ["year-review", "year-review-unsubscribe", "year-review-worker"],
  "tests/bank-payment-questions-postgres.test.mjs": ["sort-bank-payments"],
  "tests/ticket-closed-email.test.mjs": ["send-email-raw"],
  "supabase/functions/_tests/analyze_expense_interactive_handler_node_test.mjs": ["analyze-expense"],
  "supabase/functions/_tests/associate_recurring_series_node_test.mjs": ["associate-recurring-series"],
  "supabase/functions/_tests/notification_capture_handler_node_test.mjs": ["classify-notification-capture"],
  "supabase/functions/_tests/pocket_month_review_proposals_test.ts": ["generate-pocket-month-review"],
  "supabase/functions/_tests/list_recurring_occurrences_batch_http_test.ts": ["list-recurring-occurrences"],
  "supabase/functions/_tests/recurring_occurrence_http_errors_test.ts": [
    "confirm-recurring-occurrence", "save-recurring-occurrence-override", "skip-recurring-occurrence",
    "unconfirm-recurring-occurrence", "update-recurring-occurrence",
  ],
  "supabase/functions/_tests/plaid_lifecycle_node_test.mjs": [
    "bank-sync-processor", "plaid-create-link-token", "plaid-exchange-public-token", "plaid-maintenance",
  ],
  "supabase/functions/_tests/telegram_bot_grounding_e2e_test.ts": ["telegram-ai-bot"],
  "supabase/functions/_tests/whatsapp_bot_grounding_e2e_test.ts": ["twilio-whatsapp-ai-bot"],
};

const retired = new Set(["acknowledge-goal"]);
// AGENTS.md: Goals is abandoned; new work must not call or rely on it.
const abandonedGoals = new Set([
  "add-contribution", "create-goal", "goal-tracker-ai", "list-goals",
]);

function evidenceFor(endpoint, suites, results) {
  return Object.entries(suites)
    .filter(([, endpoints]) => endpoints.includes(endpoint))
    .map(([suite]) => ({ suite, result: results[suite] ?? "not run" }));
}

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
      const configured = config.split(`[functions.${name}]`)[1]
        ?.split("\n[")[0].split("\n")
        .find((line) => line.trim().startsWith("verify_jwt"))?.split("=")[1]?.trim();
      const liveEvidence = evidenceFor(name, liveSuites, suiteResults);
      const isolatedEvidence = evidenceFor(name, isolatedSuites, suiteResults);
      const existingTestReferences = tests
        .filter(([, text]) => [`/${name}/`, `"${name}"`, `'${name}'`, `\`${name}\``]
          .some((needle) => text.includes(needle)))
        .map(([file]) => file);
      return {
        endpoint: name,
        verifyJwt: configured === undefined ? "CLI default" : configured === "true",
        registeredLocalSuites: liveEvidence.map(({ suite }) => suite),
        liveEvidence,
        isolatedEvidence,
        lifecycle: retired.has(name) ? "retired"
          : abandonedGoals.has(name) ? "abandoned feature (Goals): do not extend or test"
          : "deployed entry point",
        liveStatus: liveEvidence.some(({ result }) => result === "passed") ? "verified"
          : liveEvidence.some(({ result }) => result === "failed") ? "registered suite failed"
          : liveEvidence.length ? "registered suite not run"
          : existingTestReferences.length ? "static references only" : "no registered scenario or test reference",
        behavioralStatus: liveEvidence.some(({ result }) => result === "passed") ? "verified live"
          : isolatedEvidence.some(({ result }) => result === "passed") ? "verified isolated"
          : [...liveEvidence, ...isolatedEvidence].length ? "registered evidence not verified"
          : existingTestReferences.length ? "static references only" : "no identified evidence",
        // A text match is a discovery lead, not proof the test runs the handler.
        existingTestReferences,
      };
    })
    .sort((a, b) => a.endpoint.localeCompare(b.endpoint));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(edgeInventory(), null, 2));
}
