export const REQUIRED_TELEGRAM_TOOL_NAMES = [
  "create_custom_category",
  "add_transaction",
  "add_transactions_batch",
  "update_transaction",
  "delete_transaction",
  "list_expenses",
  "get_budget",
  "draft_budget",
  "confirm_budget",
  "set_budget",
  "set_pocket",
  "delete_pocket",
  "set_currency",
  "generate_chart_url",
  "financial_insight",
  "manage_recurring",
];

export function buildTelegramVerificationUrl(
  baseUrl: string,
  code: string,
): string {
  const sanitizedBaseUrl = baseUrl.replace(/\/$/, "");
  return `${sanitizedBaseUrl}/verify-telegram?otp=${encodeURIComponent(code)}`;
}
