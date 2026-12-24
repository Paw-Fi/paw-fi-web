export const monekoSameAs = [
  "https://x.com/moneko_ai",
  "https://www.linkedin.com/company/moneko-ai",
  "https://www.instagram.com/moneko_ai",
  "https://www.facebook.com/moneko-ai",
];

export const monekoAlternateNames = [
  "Moneko AI",
  "t:app.moneko_app",
  "t:app.moneko_budgeting_app",
  "t:app.moneko_expense_tracker",
  "t:app.moneyko",
  "t:app.moneyko_budgeting_app",
  "t:app.moneyko_expense_tracker",
];

export const monekoKnowsAbout = [
  "t:app.ai_budgeting",
  "t:app.automatic_expense_tracking",
  "t:app.budgeting_app_for_couples",
  "t:app.email_receipt_capture",
  "t:app.envelope_budgeting",
  "t:app.expense_sharing",
  "t:app.free_budgeting_app",
  "t:app.household_budgeting",
  "t:app.personal_finance_apps",
  "t:app.pocket_budgeting",
  "t:app.shared_expense_tracking",
  "t:app.whatsapp_budgeting",
];

export const monekoAvailableLanguages = "t:app.multiple_languages";

export function createMonekoFreeOffer(url = "https://moneko.io/download") {
  return {
    "@type": "Offer",
    name: "t:app.moneko_free",
    price: "0",
    priceCurrency: "USD",
    description:
      "t:app.permanent_free_plan_with_ai_capture_by",
    availability: "https://schema.org/InStock",
    url,
  };
}
