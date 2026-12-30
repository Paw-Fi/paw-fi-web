import { directFunctionFetch } from "../direct-functions.ts";

/**
 * The functions the tools of both bots call. They run in the bot's process,
 * each loaded when a message first needs it.
 */
export const BOT_FUNCTIONS: Parameters<typeof directFunctionFetch>[0] = {
  "confirm-recurring-occurrence": () => import("../../confirm-recurring-occurrence/handler.ts"),
  "create-wallet-transfer": () => import("../../create-wallet-transfer/handler.ts"),
  "delete-expense": () => import("../../delete-expense/handler.ts"),
  "delete-recurring-template": () => import("../../delete-recurring-template/handler.ts"),
  "list-recurring-occurrences": () => import("../../list-recurring-occurrences/handler.ts"),
  "list-wallets": () => import("../../list-wallets/handler.ts"),
  "recurring-lifecycle": () => import("../../recurring-lifecycle/handler.ts"),
  "recurring-read": () => import("../../recurring-read/handler.ts"),
  "save-expense": () => import("../../save-expense/handler.ts"),
  "save-income": () => import("../../save-income/handler.ts"),
  "save-wallet": () => import("../../save-wallet/handler.ts"),
  "skip-recurring-occurrence": () => import("../../skip-recurring-occurrence/handler.ts"),
  "unconfirm-recurring-occurrence": () => import("../../unconfirm-recurring-occurrence/handler.ts"),
  "update-expense": () => import("../../update-expense/handler.ts"),
  "update-preferred-language": () => import("../../update-preferred-language/handler.ts"),
  "update-recurring-occurrence": () => import("../../update-recurring-occurrence/handler.ts"),
  "update-wallet": () => import("../../update-wallet/handler.ts"),
  "wallets-overview": () => import("../../wallets-overview/handler.ts"),
  "save-transactions-batch": () => import("../../save-transactions-batch/index.ts"),
};

/** What the bots' database client sends its requests through. */
export const botFunctionFetch = directFunctionFetch(BOT_FUNCTIONS);
