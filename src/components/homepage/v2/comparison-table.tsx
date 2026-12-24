"use client";

import React, { useState } from "react";
import { Check, X, ArrowRightLeft } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { cn } from "@/lib/utils";
import { useLocalized, useT } from "@/i18n/react";

type VendorKey = "moneko" | "ynab" | "monarch" | "copilot" | "simplifi";

interface Vendor {
  key: VendorKey;
  label: string;
  highlight?: boolean;
}

const vendorsMessages: ReadonlyArray<Vendor> = [
  { key: "moneko", label: "Moneko", highlight: true },
  { key: "ynab", label: "YNAB" },
  { key: "monarch", label: "t:home.monarch_money" },
  { key: "copilot", label: "t:home.copilot_money" },
  { key: "simplifi", label: "t:home.quicken_simplifi" },
];

const competitorsMessages = vendorsMessages.filter((v) => v.key !== "moneko");

type FeatureRow = {
  name: string;
} & Record<VendorKey, string | boolean>;

const featuresMessages: FeatureRow[] = [
  {
    name: "t:home.capture_with_or_without_bank_sync",
    moneko:
      "t:home.ai_quick_add_via_text_photo_voice",
    ynab: "t:home.manual_entry_direct_import_or_file_import",
    monarch: "t:home.bank_import_plus_mobile_receipt_scanning_auto",
    copilot: "t:home.relies_on_connected_accounts_with_ai",
    simplifi:
      "t:home.connect_accounts_or_enter_transactions_manually",
  },
  {
    name: "t:home.whatsapp_budgeting_assistant",
    moneko: true,
    ynab: false,
    monarch: false,
    copilot: false,
    simplifi: false,
  },
  {
    name: "t:home.personal_vs_household_views",
    moneko:
      "t:home.one_tap_personal_household_modes_with_shared",
    ynab: "t:home.share_a_single_budget_via_ynab_together",
    monarch: "t:home.invite_collaborators_to_the_same_workspace_no",
    copilot: "t:home.share_full_account_access_by_forwarding_a",
    simplifi: "t:home.secure_sharing_inside_one_account_no_separate",
  },
  {
    name: "t:home.chat_based_what_if_planning",
    moneko:
      "t:home.ask_natural_language_scenarios_in_app_or",
    ynab: "t:home.loan_calculator_manual_targets_no_conversational",
    monarch:
      "t:home.in_app_ai_assistant_answers_account_questions",
    copilot:
      "t:home.ai_explains_spending_trends_but_no",
    simplifi: "t:home.projected_cash_flow_dashboard_no_chat_assistant",
  },
];

const getCellContent = (value: string | boolean) => {
  if (value === true) {
    return (
      <div className="flex justify-center">
        <div className="bg-primary/10 rounded-full p-1">
          <Check className="text-primary h-5 w-5" />
        </div>
      </div>
    );
  }

  if (value === false) {
    return (
      <div className="flex justify-center">
        <div className="rounded-full bg-neutral-100 p-1 dark:bg-neutral-800">
          <X className="text-muted-foreground/50 h-4 w-4" />
        </div>
      </div>
    );
  }

  return (
    <span className="text-foreground/90 text-sm leading-relaxed md:text-base">
      {value}
    </span>
  );
};

export function ComparisonTable() {
  const t = useT("home");
  const vendors = useLocalized(vendorsMessages);
  const features = useLocalized(featuresMessages);
  const competitors = useLocalized(competitorsMessages);
  const [selectedCompetitor, setSelectedCompetitor] =
    useState<VendorKey>("ynab");

  return (
    <section className="bg-background relative overflow-hidden py-24">
      <div className="relative z-10 container mx-auto max-w-6xl px-4 md:px-6">
        <div className="mb-16 space-y-4 text-center">
          <h2 className="text-foreground text-3xl font-bold tracking-tighter sm:text-4xl md:text-5xl">
            {t("moneko_vs_traditional_budgeting_apps")}
          </h2>
          <p className="text-muted-foreground mx-auto max-w-[700px] md:text-xl">
            {t("moneko_is_built_around_chat_based_capture")}
          </p>
        </div>

        {/* Competitor Selector Pills */}
        <div className="mb-12 flex flex-wrap justify-center gap-2">
          <div className="bg-muted/50 border-border/50 inline-flex rounded-full border p-1.5 backdrop-blur-sm">
            {competitors.map((vendor) => (
              <button
                key={vendor.key}
                onClick={() => setSelectedCompetitor(vendor.key)}
                className={cn(
                  "rounded-full px-4 py-2 text-sm font-medium transition-all duration-300",
                  selectedCompetitor === vendor.key
                    ? "text-foreground scale-105 bg-white font-semibold shadow-sm dark:bg-neutral-800"
                    : "text-muted-foreground hover:text-foreground hover:bg-neutral-200/50 dark:hover:bg-neutral-700/50",
                )}
              >
                {vendor.label}
              </button>
            ))}
          </div>
        </div>

        {/* Comparison Grid */}
        <div className="mx-auto max-w-5xl">
          {/* Header Row */}
          <div className="mb-8 grid grid-cols-1 items-center gap-4 px-6 md:grid-cols-12 md:gap-8">
            <div className="text-muted-foreground/50 hidden pl-4 text-lg font-bold tracking-widest uppercase md:col-span-4 md:block">
              {t("feature")}
            </div>
            <div className="col-span-12 text-center md:col-span-4">
              <div className="text-primary flex items-center justify-center gap-2 text-2xl font-bold">
                <div className="bg-primary/20 text-primary flex h-8 w-8 items-center justify-center rounded-lg">
                  {t("m")}
                </div>
                Moneko
              </div>
            </div>
            <div className="col-span-12 hidden text-center md:col-span-4 md:block">
              <AnimatePresence mode="wait">
                <motion.div
                  key={selectedCompetitor}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  className="text-muted-foreground text-xl font-bold"
                >
                  {vendors.find((v) => v.key === selectedCompetitor)?.label}
                </motion.div>
              </AnimatePresence>
            </div>
          </div>

          {/* Feature Rows */}
          <div className="space-y-4">
            {features.map((feature, i) => (
              <div key={feature.name} className="group relative">
                {/* Card Layout */}
                <div
                  className={cn(
                    "bg-card border-border/50 hover:border-primary/20 grid grid-cols-1 gap-0 overflow-hidden rounded-3xl border transition-all duration-300 hover:shadow-lg md:grid-cols-12 md:gap-8 dark:bg-neutral-900/50",
                    i % 2 === 0
                      ? "bg-neutral-50/50 dark:bg-neutral-900/20"
                      : "",
                  )}
                >
                  {/* Feature Name (Left) */}
                  <div className="border-border/30 flex items-center p-6 md:col-span-4 md:border-r md:p-8">
                    <span className="text-foreground/80 font-semibold">
                      {feature.name}
                    </span>
                  </div>

                  {/* Moneko Value (Center - Highlighted) */}
                  <div className="bg-primary/5 dark:bg-primary/10 relative flex items-center justify-center p-6 text-center md:col-span-4 md:p-8">
                    <div className="via-primary/20 absolute top-0 left-0 h-[1px] w-full bg-gradient-to-r from-transparent to-transparent opacity-50 md:h-full md:w-[1px] md:bg-gradient-to-b" />
                    <div className="via-primary/20 absolute right-0 bottom-0 h-[1px] w-full bg-gradient-to-r from-transparent to-transparent opacity-50 md:h-full md:w-[1px] md:bg-gradient-to-b" />
                    {getCellContent(feature.moneko)}
                  </div>

                  {/* Competitor Value (Right) */}
                  <div className="relative flex min-h-[100px] items-center justify-center p-6 text-center md:col-span-4 md:p-8">
                    <AnimatePresence mode="wait">
                      <motion.div
                        key={selectedCompetitor}
                        initial={{ opacity: 0, x: 10 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: -10 }}
                        transition={{ duration: 0.2 }}
                        className="flex w-full justify-center"
                      >
                        {/* Mobile Label for context */}
                        <span className="text-muted-foreground/50 absolute top-2 left-1/2 -translate-x-1/2 text-[10px] tracking-wider uppercase md:hidden">
                          {
                            vendors.find((v) => v.key === selectedCompetitor)
                              ?.label
                          }
                        </span>
                        {getCellContent(feature[selectedCompetitor])}
                      </motion.div>
                    </AnimatePresence>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
