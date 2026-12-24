import { IconDefinition } from "@fortawesome/fontawesome-svg-core";
import {
  faBook,
  faCamera,
  faChartLine,
  faComments,
  faEdit,
  faEnvelope,
  faGraduationCap,
  faHeadset,
  faUsers,
  faWallet,
  faRobot,
  faSync,
  faLightbulb,
} from "@fortawesome/free-solid-svg-icons";

// Basic plan option interface used in PlanSelector
export interface PlanOption {
  id: string;
  name: string;
  description: string;
  monthlyPrice: number;
  yearlyPrice: number;
  priceMonthly: string;
  priceYearly: string;
  compareAtPriceMonthly?: string;
  compareAtPriceYearly?: string;
  features: string[];
  popular?: boolean;
}

export interface PlanComparisonValue {
  included: boolean | null;
  label?: string;
}

export interface PlanComparisonFeature {
  category: string;
  description: string;
  values: Record<string, PlanComparisonValue>;
}

export const plusChecklistFeatures = [
  "t:pricing-plans.ai_expense_capture",
  "t:pricing-plans.health_report_details",
  "t:pricing-plans.ai_scenarios",
  "t:pricing-plans.whatsapp_telegram",
  "t:pricing-plans.email_receipt_import",
  "t:pricing-plans.unlimited_space_creation",
  "t:pricing-plans.unlimited_wallets",
  "t:pricing-plans.bank_sync_powered_by_plaid_us_canada",
  "t:pricing-plans.multiple_currencies",
  "t:pricing-plans.currency_converter",
  "t:pricing-plans.live_exchange_rates",
  "t:pricing-plans.app_lock",
  "t:pricing-plans.priority_support",
];

export const planComparisonFeatures: PlanComparisonFeature[] = [
  {
    category: "t:pricing-plans.ai_expense_capture",
    description: "t:pricing-plans.log_expenses_with_monekos_ai_assisted_capture",
    values: {
      free: { included: true },
      plus: { included: true },
    },
  },
  {
    category: "t:pricing-plans.health_report_details",
    description: "t:pricing-plans.see_deeper_financial_health_report_insights",
    values: {
      free: { included: false },
      plus: { included: true },
    },
  },
  {
    category: "t:pricing-plans.ai_scenarios",
    description: "t:pricing-plans.run_what_if_planning_with_ai_assisted",
    values: {
      free: { included: false },
      plus: { included: true },
    },
  },
  {
    category: "t:pricing-plans.space_creation",
    description: "t:pricing-plans.create_personal_or_shared_budgeting_spaces",
    values: {
      free: { included: null, label: "2" },
      plus: { included: null, label: "t:pricing-plans.unlimited" },
    },
  },
  {
    category: "t:pricing-plans.wallets",
    description: "t:pricing-plans.create_wallets_to_organize_balances_and",
    values: {
      free: { included: null, label: "2" },
      plus: { included: null, label: "t:pricing-plans.unlimited" },
    },
  },
  {
    category: "t:pricing-plans.whatsapp_telegram",
    description: "t:pricing-plans.capture_spending_from_messaging_app_workflows",
    values: {
      free: { included: false },
      plus: { included: true },
    },
  },
  {
    category: "t:pricing-plans.email_receipt_import",
    description: "t:pricing-plans.forward_receipts_and_import_expenses",
    values: {
      free: { included: false },
      plus: { included: true },
    },
  },
  {
    category: "t:pricing-plans.bank_sync_powered_by_plaid_us_canada",
    description: "t:pricing-plans.connect_supported_us_and_canadian_bank_accounts",
    values: {
      free: { included: false },
      plus: { included: true },
    },
  },
  {
    category: "t:pricing-plans.multiple_currencies",
    description: "t:pricing-plans.track_and_analyze_finances_across_currencies",
    values: {
      free: { included: false },
      plus: { included: true },
    },
  },
  {
    category: "t:pricing-plans.currency_converter",
    description: "t:pricing-plans.convert_between_supported_currencies_inside",
    values: {
      free: { included: false },
      plus: { included: true },
    },
  },
  {
    category: "t:pricing-plans.live_exchange_rates",
    description: "t:pricing-plans.use_up_to_date_rates_for_currency",
    values: {
      free: { included: false },
      plus: { included: true },
    },
  },
  {
    category: "t:pricing-plans.app_lock",
    description: "t:pricing-plans.protect_moneko_with_an_extra_app_level",
    values: {
      free: { included: false },
      plus: { included: true },
    },
  },
  {
    category: "t:pricing-plans.support",
    description: "t:pricing-plans.get_help_when_you_need_support",
    values: {
      free: { included: null, label: "t:pricing-plans.standard" },
      plus: { included: null, label: "t:pricing-plans.priority" },
    },
  },
];

// Feature item interface used in PricingPage
export interface FeatureItem {
  text: string;
  icon: IconDefinition;
}

// Detailed feature interface for comparison grid
export interface FeatureDetail {
  description: string;
  isIncluded: boolean;
  limit?: string;
  highlight?: boolean;
}

// Feature comparison structure derived from main_shell.md
export interface FeatureComparison {
  fastCapture: FeatureDetail;
  pockets: FeatureDetail;
  whatsapp: FeatureDetail;
  scenarioPlanning: FeatureDetail;
  personalHousehold: FeatureDetail;
  recurring: FeatureDetail;
  multiCurrency: FeatureDetail;
  homeWidgets: FeatureDetail;
  emailCapture: FeatureDetail;
  householdSharing: FeatureDetail;
}

// Pricing tier interface used in PricingPage
export interface PricingTier {
  title: string;
  subtitle: string;
  priceMonthly: string;
  priceYearly?: string;
  effectiveMonthlyPrice?: string;
  compareAtPriceMonthly?: string;
  compareAtPriceYearly?: string;
  annualTotal?: number;
  priceFrequencyText: string;
  description: string;
  features: FeatureItem[];
  actionText: string;
  actionLink: string;
  highlight?: boolean;
  trialText?: string;
  audienceText?: string;
  badgeText?: string;
  bgColor: string;
  textColor: string;
  borderColor?: string;
}

// Define the complete plan data type
export interface PlanData {
  id: string;
  name: string;
  title: string;
  subtitle: string;
  description: string;
  monthlyPrice: number;
  yearlyPrice: number;
  compareAtMonthlyPrice?: number;
  compareAtYearlyPrice?: number;
  annualTotal?: number;
  priceMonthly: string;
  priceYearly: string;
  compareAtPriceMonthly?: string;
  compareAtPriceYearly?: string;
  priceFrequencyText: string;
  highlight: boolean;
  popular?: boolean;
  actionText: string;
  actionLink: string;
  audienceText?: string;
  badgeText?: string;
  trialText?: string;
  bgColor: string;
  textColor: string;
  borderColor?: string;
  features: string[];
  featureItems: FeatureItem[];
  featureComparison: FeatureComparison;
}

// Shared plan data that can be transformed for different components
export const planData: Record<string, PlanData> = {
  plus: {
    id: "plus",
    name: "t:pricing-plans.plus",
    title: "t:pricing-plans.plus",
    subtitle: "t:pricing-plans.ai_powered_budgeting_with_unlimited_capture",
    description:
      "t:pricing-plans.full_featured_budgeting_with_ai_expense_capture",
    monthlyPrice: 10.99,
    yearlyPrice: 79.99,
    compareAtYearlyPrice: 131.88,
    annualTotal: 79.99,
    priceMonthly: "$10.99",
    priceYearly: "$79.99",
    compareAtPriceYearly: "$131.88",
    priceFrequencyText: "t:pricing-plans.month",
    highlight: true,
    popular: true,
    actionText: "t:pricing-plans.upgrade_to_plus",
    actionLink: "/checkout?plan=plus",
    badgeText: "t:pricing-plans.early_bird",
    audienceText: "",
    bgColor:
      "bg-gradient-to-br from-purple-50 to-indigo-50 dark:from-purple-900/20 dark:to-indigo-900/20",
    textColor: "text-gray-900 dark:text-white",
    borderColor: "border-purple-200 dark:border-purple-800",
    features: [
      "t:pricing-plans.unlimited_ai_expense_capture_text_photo_voice",
      "t:pricing-plans.smart_email_receipt_capture_forward_receipts_to",
      "t:pricing-plans.whatsapp_budgeting_assistant_capture_summaries",
      "t:pricing-plans.personal_household_modes_solo_or_shared_finances",
      "t:pricing-plans.one_subscription_shared_across_all_household",
      "t:pricing-plans.recurring_bills_income_tracking_never_miss_a",
      "t:pricing-plans.scenario_planning_what_if_insights_with_ai",
      "t:pricing-plans.multi_currency_support_track_spending_globally",
      "t:pricing-plans.home_screen_widgets_quick_add_budget_glance",
      "t:pricing-plans.bank_sync_via_plaid_auto_import_transactions",
      "t:pricing-plans.custom_dashboards_build_focused_money_views",
      "t:pricing-plans.unlimited_learning_modules_guided_money_skills",
      "t:pricing-plans.priority_support_faster_help_when_you_need",
    ],
    featureItems: [
      {
        text: "t:pricing-plans.unlimited_ai_expense_capture_text_photo_voice",
        icon: faRobot,
      },
      {
        text: "t:pricing-plans.smart_email_receipt_capture_forward_receipts_to",
        icon: faEnvelope,
      },
      {
        text: "t:pricing-plans.whatsapp_budgeting_assistant_capture_summaries",
        icon: faComments,
      },
      {
        text: "t:pricing-plans.personal_household_modes_solo_or_shared_finances",
        icon: faUsers,
      },
      {
        text: "t:pricing-plans.one_subscription_shared_across_all_household",
        icon: faUsers,
      },
      {
        text: "t:pricing-plans.recurring_bills_income_tracking_never_miss_a",
        icon: faSync,
      },
      {
        text: "t:pricing-plans.scenario_planning_what_if_insights_with_ai",
        icon: faLightbulb,
      },
      {
        text: "t:pricing-plans.multi_currency_support_track_spending_globally",
        icon: faChartLine,
      },
      {
        text: "t:pricing-plans.currency_converter_and_live_exchange_rates",
        icon: faChartLine,
      },
      {
        text: "t:pricing-plans.bank_sync_via_plaid_auto_import_transactions",
        icon: faWallet,
      },
      {
        text: "t:pricing-plans.custom_dashboards_build_focused_money_views",
        icon: faChartLine,
      },
      {
        text: "t:pricing-plans.unlimited_learning_modules_guided_money_skills",
        icon: faGraduationCap,
      },
      {
        text: "t:pricing-plans.priority_support_faster_help_when_you_need",
        icon: faHeadset,
      },
    ],
    featureComparison: {
      fastCapture: {
        description: "t:pricing-plans.fast_capture_workflow",
        isIncluded: true,
        limit: "t:pricing-plans.text_photo_voice_email",
        highlight: true,
      },
      pockets: {
        description: "t:pricing-plans.pockets_envelopes",
        isIncluded: true,
        highlight: true,
      },
      whatsapp: {
        description: "t:pricing-plans.whatsapp_assistant",
        isIncluded: true,
        limit: "t:pricing-plans.chat_capture_summaries",
        highlight: true,
      },
      scenarioPlanning: {
        description: "t:pricing-plans.scenario_planning",
        isIncluded: true,
        highlight: true,
      },
      personalHousehold: {
        description: "t:pricing-plans.personal_vs_household_mode",
        isIncluded: true,
        highlight: true,
      },
      recurring: {
        description: "t:pricing-plans.recurring_bills_income",
        isIncluded: true,
        highlight: true,
      },
      multiCurrency: {
        description: "t:pricing-plans.advanced_multi_currency_view",
        isIncluded: true,
        limit: "t:pricing-plans.conversion_tools",
        highlight: true,
      },
      homeWidgets: {
        description: "t:pricing-plans.home_screen_widgets",
        isIncluded: true,
        highlight: true,
      },
      emailCapture: {
        description: "t:pricing-plans.email_receipt_capture",
        isIncluded: true,
        limit: "t:pricing-plans.unlimited_forwarding",
        highlight: true,
      },
      householdSharing: {
        description: "t:pricing-plans.shared_household_subscription",
        isIncluded: true,
        limit: "t:pricing-plans.all_members",
        highlight: true,
      },
    },
  },
};

// Helper function to get plans as an array for PlanSelector
export function getPlanOptions(): PlanOption[] {
  return Object.values(planData).map((plan) => ({
    id: plan.id,
    name: plan.name,
    description: plan.description,
    monthlyPrice: plan.monthlyPrice,
    yearlyPrice: plan.yearlyPrice,
    priceMonthly: plan.priceMonthly,
    priceYearly: plan.priceYearly,
    compareAtPriceMonthly: plan.compareAtPriceMonthly,
    compareAtPriceYearly: plan.compareAtPriceYearly,
    features: plan.id === "plus" ? plusChecklistFeatures : plan.features,
    popular: plan.popular || false,
  }));
}

// Helper function to get pricing tiers for PricingPage
export function getPricingTiers(prices?: {
  monthly: string;
  yearly: string;
  effectiveMonthly: string;
  compareAtYearly: string;
}): PricingTier[] {
  // Plus Monthly
  const plusMonthly: PricingTier = {
    title: planData.plus.title,
    subtitle: "t:pricing-plans.monthly_subscription_to_moneko_plus",
    priceMonthly: prices?.monthly ?? "$10.99",
    priceFrequencyText: "t:pricing-plans.month",
    description: planData.plus.description,
    features: planData.plus.featureItems,
    actionText: "t:pricing-plans.subscribe_monthly",
    actionLink: "/checkout?plan=plus&billing=monthly",
    highlight: false,
    trialText: planData.plus.trialText,
    audienceText: planData.plus.audienceText,
    badgeText: "t:pricing-plans.early_bird",
    bgColor: planData.plus.bgColor,
    textColor: planData.plus.textColor,
    borderColor: planData.plus.borderColor,
  };

  // Plus Yearly
  const plusYearly: PricingTier = {
    title: "t:pricing-plans.plus_yearly",
    subtitle: "t:pricing-plans.best_value_annual_subscription_to_moneko_plus",
    priceMonthly: prices?.yearly ?? "$79.99",
    effectiveMonthlyPrice: prices?.effectiveMonthly ?? "$6.67",
    compareAtPriceMonthly: prices?.compareAtYearly ?? "$131.88",
    priceFrequencyText: "t:pricing-plans.year",
    description: planData.plus.description,
    features: planData.plus.featureItems,
    actionText: "t:pricing-plans.subscribe_yearly",
    actionLink: "/checkout?plan=plus&billing=yearly",
    highlight: true,
    trialText: planData.plus.trialText,
    audienceText: planData.plus.audienceText,
    badgeText: "t:pricing-plans.best_value",
    bgColor: planData.plus.bgColor,
    textColor: planData.plus.textColor,
    borderColor: planData.plus.borderColor,
  };

  return [plusMonthly, plusYearly];
}
