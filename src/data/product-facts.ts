interface ProductFact {
  statement: string;
  source: string;
  verifiedAt: string;
}

export const productFacts = {
  ordinaryAiCapture: {
    statement:
      "t:help.fact_ordinary_ai_capture",
    source:
      "moneko-mobile/lib/features/home/presentation/widgets/home_ai_fab.dart",
    verifiedAt: "2026-09-03",
  },
  recurringItems: {
    statement:
      "t:help.fact_recurring_items",
    source:
      "moneko-obsidian-vault/moneko-app-file-relationship-architecture.md",
    verifiedAt: "2026-09-03",
  },
  walletCurrencies: {
    statement:
      "t:help.fact_wallet_currencies",
    source: "AGENTS.md: Moneko Multi-Currency Behavior",
    verifiedAt: "2026-09-03",
  },
  walletTransfers: {
    statement:
      "t:help.fact_wallet_transfers",
    source: "AGENTS.md: Moneko Multi-Currency Behavior",
    verifiedAt: "2026-12-23",
  },
  pricing: {
    statement:
      "t:help.fact_pricing",
    source: "https://www.moneko.io/pricing",
    verifiedAt: "2026-09-03",
  },
  privacy: {
    statement:
      "t:help.fact_privacy",
    source: "https://www.moneko.io/privacy-policy",
    verifiedAt: "2026-09-03",
  },
} as const satisfies Record<string, ProductFact>;
