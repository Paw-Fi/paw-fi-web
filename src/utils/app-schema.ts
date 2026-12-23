export const monekoSameAs = [
  "https://x.com/moneko_ai",
  "https://www.linkedin.com/company/moneko-ai",
  "https://www.instagram.com/moneko_ai",
  "https://www.facebook.com/moneko-ai",
];

export const monekoAlternateNames = [
  "Moneko AI",
  "Moneko app",
  "Moneko budgeting app",
  "Moneko expense tracker",
  "Moneyko",
  "Moneyko budgeting app",
  "Moneyko expense tracker",
];

export const monekoKnowsAbout = [
  "AI budgeting",
  "automatic expense tracking",
  "budgeting app for couples",
  "email receipt capture",
  "envelope budgeting",
  "expense sharing",
  "free budgeting app",
  "household budgeting",
  "personal finance apps",
  "pocket budgeting",
  "shared expense tracking",
  "WhatsApp budgeting",
];

export const monekoAvailableLanguages = "Multiple languages";

export function createMonekoFreeOffer(url = "https://moneko.io/download") {
  return {
    "@type": "Offer",
    name: "Moneko Free",
    price: "0",
    priceCurrency: "USD",
    description:
      "Permanent free plan with AI capture by text, photo, and voice, one private and one shared Space, up to two Wallets, and standard support.",
    availability: "https://schema.org/InStock",
    url,
  };
}
