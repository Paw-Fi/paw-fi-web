/**
 * Name and summary of every page a feature page may link to, as message
 * references, so each link reads in the visitor's language.
 */
import featurePages from "./feature-pages.json";

export { featurePages };

export interface PageLink {
  name: string;
  summary?: string;
}

export type FeatureSlug = keyof typeof featurePages.pages;

const hub = featurePages.hub;

const featurePageLinks: Record<string, PageLink> = Object.fromEntries(
  Object.entries(featurePages.pages).map(([slug, page]) => [
    `/features/${slug}`,
    { name: page.name, summary: page.title },
  ]),
);

export const PAGE_LINKS: Record<string, PageLink> = {
  ...featurePageLinks,
  "/features/pockets-system": {
    name: "t:common.pockets_system",
    summary: "t:common.modern_envelope_budgeting_give_every_dollar_a",
  },
  "/features/household-mode": {
    name: "t:common.household_mode",
    summary: "t:common.manage_joint_finances_and_shared_bills_without",
  },
  "/features/whatsapp-assistant": {
    name: "t:common.whatsapp_assistant",
    summary: "t:common.track_spending_naturally_via_text_voice_or",
  },
  "/features/ai-insights": {
    name: "t:common.ai_insights",
    summary: "t:common.ask_can_i_afford_this_and_get",
  },
  "/telegram-budgeting-app": {
    name: "t:geo.telegram-budgeting-app.eyebrow",
    summary: "t:geo.telegram-budgeting-app.description",
  },
  "/email-based-budgeting": {
    name: "t:geo.email-based-budgeting.eyebrow",
    summary: "t:geo.email-based-budgeting.description",
  },
  "/apple-wallet-budgeting-app": {
    name: "t:geo.apple-wallet-budgeting-app.eyebrow",
    summary: "t:geo.apple-wallet-budgeting-app.description",
  },
  "/android-expense-tracker": {
    name: "t:geo.android-expense-tracker.eyebrow",
    summary: "t:geo.android-expense-tracker.description",
  },
  "/shared-expense-tracker": {
    name: hub.shared_name,
    summary: hub.shared_summary,
  },
  "/track-expenses-automatically": {
    name: "t:feature-page.name_auto_tracking",
  },
  "/pricing": {
    name: "t:common.pricing",
    summary: "t:common.simple_plans_for_powerful_tools",
  },
  "/guides/how-to-calculate-net-worth": {
    name: "t:feature-page.name_net_worth_guide",
  },
  "/help/automatically-track-transactions-from-iphone-notifications-moneko": {
    name: "t:help.automatically-track-transactions-from-iphone-notifications-moneko.title",
  },
  "/help/automatically-track-android-notifications-moneko": {
    name: "t:help.automatically-track-android-notifications-moneko.title",
  },
  "/help/automatically-track-apple-pay-transactions-moneko": {
    name: "t:help.automatically-track-apple-pay-transactions-moneko.title",
  },
  "/help/how-to-track-email-receipts-and-online-purchases": {
    name: "t:help.how-to-track-email-receipts-and-online-purchases.title",
  },
  "/help/log-expenses-via-whatsapp-telegram-moneko": {
    name: "t:help.log-expenses-via-whatsapp-telegram-moneko.title",
  },
  "/help/how-to-log-expense-moneko": {
    name: "t:help.how-to-log-expense-moneko.title",
  },
  "/help/ios-home-screen-widgets": {
    name: "t:feature-page.name_widgets_guide",
  },
  "/budgeting-app/bills-reminder-alternative": {
    name: "t:feature-page.name_bills_alternative",
  },
};

/** The hub page's sections, in display order. */
export const FEATURE_GROUPS: { heading: string; paths: string[] }[] = [
  {
    heading: hub.group_capture,
    paths: [
      "/features/receipt-scanner",
      "/features/voice-expense-tracker",
      "/features/ai-expense-logging",
      "/features/whatsapp-assistant",
      "/features/telegram-assistant",
      "/features/email-forwarding",
      "/features/apple-pay-tracking",
      "/features/iphone-notification-capture",
      "/features/android-notification-capture",
      "/features/bank-sync",
    ],
  },
  {
    heading: hub.group_plan,
    paths: [
      "/features/pockets-system",
      "/features/recurring-bills",
      "/features/wallets",
      "/features/financial-health",
      "/features/ai-insights",
    ],
  },
  {
    heading: hub.group_share,
    paths: [
      "/features/household-mode",
      "/shared-expense-tracker",
      "/features/multi-currency",
    ],
  },
  {
    heading: hub.group_data,
    paths: ["/features/import-export", "/features/widgets-and-siri"],
  },
];

export function pageLink(path: string) {
  const link = PAGE_LINKS[path];
  if (!link) throw new Error(`No link entry for ${path}`);
  return { path, ...link };
}

/**
 * Every way a transaction gets into Moneko; each topic page links to all of
 * them. Names only, so linking pages load no extra translation namespaces.
 */
export const CAPTURE_LINKS = [
  "/features/receipt-scanner",
  "/features/voice-expense-tracker",
  "/features/ai-expense-logging",
  "/features/whatsapp-assistant",
  "/features/telegram-assistant",
  "/features/email-forwarding",
  "/features/apple-pay-tracking",
  "/features/iphone-notification-capture",
  "/features/android-notification-capture",
  "/features/bank-sync",
  "/features/import-export",
].map((path) => ({ path, name: PAGE_LINKS[path].name }));
