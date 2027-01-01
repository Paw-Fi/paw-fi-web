import * as React from "react";

import { formatDate } from "@/lib/utils";
import { Helmet } from "@/components/seo/helmet";
import { motion, useReducedMotion } from "framer-motion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Entrance } from "@/components/ui/entrance";
import { Separator } from "@/components/ui/separator";
import { HomeHeader } from "@/components/index/header";
import { Timeline } from "@/components/ui/timeline";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Coins,
  ExternalLink,
  Landmark,
  Layers,
  Loader2,
  type LucideIcon,
  Plug,
} from "lucide-react";
import { useSearch } from "@tanstack/react-router";
import { useLocale, useLocalized, useT } from "@/i18n/react";
import { getLocaleInfo } from "@/i18n/locales";

interface InProgressItem {
  title: string;
  description: string;
  icon: LucideIcon;
  status: string;
  color: string;
  cta?: { label: string; href: string };
}

const inProgressItemsMessages: InProgressItem[] = [
  {
    title: "t:changelog.moneko_desktop",
    description:
      "t:changelog.manage_your_finances_on_a_bigger_screen",
    icon: Layers,
    status: "t:changelog.in_beta_testing",
    color: "from-blue-500/20 to-violet-500/20",
    cta: { label: "t:changelog.try_the_beta", href: "https://dashboard.moneko.io" },
  },
  {
    title: "t:changelog.moneko_mcp",
    description: "t:changelog.connect_your_ai_assistant_to_moneko",
    icon: Plug,
    status: "t:changelog.in_development",
    color: "from-emerald-500/20 to-teal-500/20",
  },
];

interface ChangelogEntryBase {
  title: string;
  date: string;
  version?: string;
  tags?: string[];
  description: string;
}

interface ChangelogGroup {
  title: string;
  items: string[];
}

type ChangelogEntry = ChangelogEntryBase &
  (
    | { items: string[]; sections?: never; groups?: never }
    | {
        items?: never;
        sections: { improvements: string[]; fixes: string[] };
        groups?: never;
      }
    | { items?: never; sections?: never; groups: ChangelogGroup[] }
  );

function getChangelogGroups(
  entry: ChangelogEntry,
  t: (key: string) => string,
): ChangelogGroup[] {
  if (entry.groups) return entry.groups;
  if (entry.sections) {
    return [
      {
        title: t("improvements_new_features"),
        items: entry.sections.improvements,
      },
      { title: t("issues_fixed"), items: entry.sections.fixes },
    ];
  }
  return [];
}

const mobileChangelogsMessages: ChangelogEntry[] = [
  {
    title: "t:changelog.v610_title",
    date: "2027-01-01",
    version: "6.1.0",
    tags: ["t:changelog.bank", "t:changelog.recurring", "t:changelog.notifications"],
    description: "t:changelog.v610_description",
    sections: {
      improvements: [
        "t:changelog.v610_recurring",
        "t:changelog.v610_bank",
        "t:changelog.v610_ai",
        "t:changelog.v610_year",
        "t:changelog.v610_notifications",
        "t:changelog.v610_income",
      ],
      fixes: ["t:changelog.v610_fixes"],
    },
  },
  {
    title: "t:changelog.v605_title",
    date: "2026-12-24",
    version: "6.0.5",
    tags: [
      "t:changelog.fix",
      "t:changelog.import",
      "t:changelog.pockets",
      "t:changelog.recurring",
    ],
    description: "t:changelog.v605_description",
    sections: {
      improvements: ["t:changelog.v605_onboarding"],
      fixes: [
        "t:changelog.v605_saving",
        "t:changelog.v605_import",
        "t:changelog.v605_pockets",
        "t:changelog.v605_recurring",
        "t:changelog.v605_wallets",
        "t:changelog.v605_spaces",
      ],
    },
  },
  {
    title: "t:changelog.more_reliable_saving_smarter_imports",
    date: "2026-12-23",
    version: "6.0.3",
    tags: ["t:changelog.fix", "AI", "t:changelog.import", "t:changelog.pockets", "t:changelog.recurring"],
    description:
      "t:changelog.moneko_6_0_3_makes_saving_more",
    sections: {
      improvements: [
        "t:changelog.choose_a_space_again_when_adding_an",
        "t:changelog.entries_that_couldnt_be_saved_stay_available",
        "t:changelog.file_imports_can_find_recurring_payments_which",
        "t:changelog.when_a_documents_currency_isnt_clear_moneko",
      ],
      fixes: [
        "t:changelog.file_imports_read_amounts_and_currencies_more",
        "t:changelog.pocket_changes_carry_over_amounts_and_plans",
        "t:changelog.deleting_a_recorded_recurring_payment_makes_it",
        "t:changelog.editing_transactions_and_recurring_payments",
        "t:changelog.wallet_balance_changes_and_shared_settlement",
        "t:changelog.dates_and_times_follow_your_selected_time",
        "t:changelog.sign_out_android_notification_capture_and_bank",
      ],
    },
  },
  {
    title: "t:changelog.a_reworked_faster_moneko",
    date: "2026-12-16",
    version: "6.0.0",
    tags: ["t:changelog.performance", "AI", "t:changelog.feature", "t:changelog.pockets", "t:changelog.recurring"],
    description:
      "t:changelog.moneko_6_0_0_has_been_reworked",
    groups: [
      {
        title: "t:changelog.new_features",
        items: [
          "t:changelog.a_reworked_moneko_built_for_speed_weve",
          "t:changelog.pockets_now_carry_forward_automatically_every",
          "t:changelog.choose_exactly_which_pocket_an_expense_counts",
          "t:changelog.pockets_now_work_across_currencies_expenses_you",
          "t:changelog.add_recurring_reminders_for_things_that_repeat",
          "t:changelog.a_clearer_recurring_page_organized_into_all",
          "t:changelog.more_control_over_recurring_schedules_end_a",
          "t:changelog.transfer_money_between_wallets_in_different",
          "t:changelog.moneko_can_remember_a_merchants_category_after",
          "t:changelog.invite_people_to_a_space_with_a",
          "t:changelog.settle_up_after_leaving_a_space_balances",
          "t:changelog.send_a_diagnostic_report_straight_from_an",
        ],
      },
      {
        title: "t:changelog.improvements",
        items: [
          "t:changelog.faster_loading_transactions_reports_wallets_and",
          "t:changelog.more_dependable_offline_use_manual_entries_edits",
          "t:changelog.edits_cant_overwrite_newer_changes_if_a",
          "t:changelog.smoother_ai_expense_entry_a_small_activity",
          "t:changelog.faster_ai_expense_analysis_for_text_voice",
          "t:changelog.get_a_confirmation_when_a_transaction_you",
          "t:changelog.a_redesigned_create_space_page_makes_the",
          "t:changelog.your_currency_choice_is_now_remembered",
          "t:changelog.the_telegram_and_whatsapp_assistants_are_more",
          "t:changelog.siri_on_iphone_now_confirms_the_budget",
          "t:changelog.notifications_show_category_names_in_your",
          "t:changelog.file_imports_check_for_duplicates_before",
          "t:changelog.clearer_messages_when_something_cant_be_done",
        ],
      },
      {
        title: "t:changelog.whats_changed",
        items: [
          "t:changelog.simpler_default_categories_moneko_now_uses_a",
          "t:changelog.ai_logging_now_follows_where_you_are",
          "t:changelog.shared_expenses_are_better_protected_only_the",
          "t:changelog.private_transactions_stay_private_other_members",
          "t:changelog.a_recurring_schedule_that_has_history_cant",
          "t:changelog.full_name_is_now_nickname_accounts_without",
          "t:changelog.home_opens_on_the_current_period_each",
          "t:changelog.if_the_space_an_emailed_import_was",
          "t:changelog.restoring_an_archived_wallet_now_counts_toward",
          "t:changelog.new_pockets_start_with_manual_allocation_if",
        ],
      },
      {
        title: "t:changelog.bug_fixes",
        items: [
          "t:changelog.fixed_an_issue_where_changing_a_transactions",
          "t:changelog.edit_amount_on_a_wallet_now_lands",
          "t:changelog.sync_bank_on_an_expired_bank_login",
          "t:changelog.editing_a_transaction_that_has_no_wallet",
          "t:changelog.a_retried_wallet_transfer_is_saved_only",
          "t:changelog.a_receipt_photo_is_no_longer_lost",
          "t:changelog.payments_for_recurring_series_created_by_file",
          "t:changelog.choosing_no_wallet_on_a_recorded_recurring",
          "t:changelog.an_invitation_that_has_already_been_used",
          "t:changelog.settle_up_balances_update_correctly_right_after",
          "t:changelog.a_space_member_can_now_edit_a",
          "t:changelog.setting_up_starter_pockets_in_a_second",
          "t:changelog.a_retried_import_now_counts_rows_saved",
          "t:changelog.android_purchases_made_through_stripe_now",
          "t:changelog.on_iphone_a_capture_refused_for_one",
          "t:changelog.moneko_checks_for_a_required_update_every",
        ],
      },
    ],
  },
  {
    title: "t:changelog.more_reliable_tracking_everyday_fixes",
    date: "2026-12-03",
    version: "5.0.9",
    tags: ["t:changelog.fix", "t:changelog.pockets", "t:changelog.household", "AI", "t:changelog.wallet"],
    description:
      "t:changelog.moneko_5_0_9_fixes_an_issue",
    sections: {
      improvements: [
        "t:changelog.ai_quick_logging_now_shows_an_animated",
        "t:changelog.ai_expense_analysis_has_been_tuned_to",
        "t:changelog.adjust_a_pockets_carry_over_amount_and",
        "t:changelog.ask_the_telegram_or_whatsapp_bot_for",
      ],
      fixes: [
        "t:changelog.fixed_an_issue_where_expenses_you_logged",
        "t:changelog.fixed_an_issue_that_prevented_shared_spaces",
        "t:changelog.shared_expenses_now_update_more_reliably_when",
        "t:changelog.settle_up_balances_refresh_more_reliably_when",
        "t:changelog.fixed_an_issue_that_could_prevent_shared",
        "t:changelog.fixed_pocket_carry_over_calculations_and_month",
        "t:changelog.pocket_budget_insights_stay_visible_while",
        "t:changelog.fixed_transaction_export_totals_for_refunds",
        "t:changelog.financial_reports_load_wallet_information_more",
        "t:changelog.fixed_a_problem_choosing_a_wallet_for",
        "t:changelog.changes_to_transaction_categories_now_appear",
        "t:changelog.fixed_problems_that_could_occur_when_rearranging",
        "t:changelog.if_choosing_a_merchant_fails_the_app",
        "t:changelog.app_lock_recovery_and_the_fallback_from",
        "t:changelog.fixed_camera_and_file_selection_issues_when",
        "t:changelog.if_you_decline_microphone_access_the_text",
        "t:changelog.android_notification_capture_is_more_reliable",
        "t:changelog.fixed_issues_with_the_transaction_menu_during",
        "t:changelog.plan_selection_remains_usable_when_subscription",
        "t:changelog.telegram_and_whatsapp_better_distinguish",
        "t:changelog.email_sender_verification_is_more_reliable_and",
      ],
    },
  },
  {
    title: "t:changelog.more_reliable_saves_easier_entry",
    date: "2026-12-01",
    version: "5.0.8",
    tags: ["t:changelog.fix", "AI", "t:changelog.currency", "t:changelog.accessibility", "UI"],
    description:
      "t:changelog.moneko_5_0_8_makes_ai_transaction",
    sections: {
      improvements: [
        "t:changelog.add_a_transaction_manually_directly_from_the",
        "t:changelog.added_support_for_bolivian_boliviano_bob",
      ],
      fixes: [
        "t:changelog.ai_transactions_waiting_to_be_saved_are",
        "t:changelog.the_bottom_navigation_stays_visible_while_the",
        "t:changelog.transaction_summaries_show_clearer_totals_by",
        "t:changelog.transaction_category_icons_are_now_preserved",
      ],
    },
  },
  {
    title: "t:changelog.more_reliable_transactions_file_imports",
    date: "2026-11-24",
    version: "5.0.6",
    tags: ["t:changelog.fix", "t:changelog.import", "AI", "t:changelog.reports", "t:changelog.notifications"],
    description:
      "t:changelog.moneko_5_0_6_makes_transaction_tracking",
    items: [
      "t:changelog.fixed_an_issue_where_recently_saved_transactions",
      "t:changelog.file_imports_can_continue_in_the_background",
      "t:changelog.ai_expenses_can_resume_saving_after_an",
      "t:changelog.monthly_reports_now_give_more_accurate_safe",
      "t:changelog.financial_data_resets_can_resume_safely_if",
      "t:changelog.android_transaction_capture_from_notifications",
    ],
  },
  {
    title: "t:changelog.smarter_ai_capture_smoother_entry",
    date: "2026-11-09",
    version: "5.0.4",
    tags: ["AI", "t:changelog.feature", "t:changelog.voice", "t:changelog.household", "t:changelog.fix"],
    description:
      "t:changelog.moneko_5_0_4_makes_it_easier",
    sections: {
      improvements: [
        "t:changelog.analyze_shared_photos_and_files_in_the",
        "t:changelog.use_native_background_analysis_on_iphone_and",
        "t:changelog.hold_to_record_voice_entries_with_a",
        "t:changelog.preview_a_household_invitation_before_accepting",
      ],
      fixes: [
        "t:changelog.receipt_camera_capture_now_keeps_your",
        "t:changelog.settlement_suggestions_now_stay_consistent_with",
        "t:changelog.wallet_choices_load_more_smoothly_across",
        "t:changelog.onboarding_progress_is_preserved_when_you_open",
      ],
    },
  },
  {
    title: "t:changelog.a_cleaner_more_modern_moneko",
    date: "2026-10-08",
    version: "5.0.0",
    tags: ["t:changelog.design", "t:changelog.feature", "t:changelog.tag_home", "t:changelog.recurring", "t:changelog.currency"],
    description:
      "t:changelog.moneko_5_0_0_brings_a_cleaner",
    sections: {
      improvements: [
        "t:changelog.enjoy_a_cleaner_more_modern_look_throughout",
        "t:changelog.new_category_icons_make_spending_categories",
        "t:changelog.see_your_budget_progress_and_get_helpful",
        "t:changelog.ask_siri_to_add_expenses_and_confirm",
        "t:changelog.choose_when_daily_payments_are_due_confirm",
        "t:changelog.verify_trusted_email_senders_manage_receipts",
        "t:changelog.drag_to_reorder_wallet_cards_and_start",
        "t:changelog.track_spending_in_honduran_lempiras_hnl_and",
      ],
      fixes: [
        "t:changelog.bank_updates_are_less_likely_to_disrupt",
        "t:changelog.transfers_now_appear_in_the_right_totals",
        "t:changelog.pocket_changes_save_more_reliably",
        "t:changelog.interrupted_expense_saves_and_apple_pay_captures",
        "t:changelog.moneko_checks_merchant_details_more_carefully",
        "t:changelog.fixed_notification_issues_and_crashes_when",
        "t:changelog.fixed_android_widget_links_that_opened_the",
      ],
    },
  },
  {
    title: "t:changelog.a_faster_smoother_moneko",
    date: "2026-10-01",
    version: "4.1.0",
    tags: ["t:changelog.feature", "t:changelog.wallet", "t:changelog.recurring", "t:changelog.performance", "t:changelog.fix"],
    description:
      "t:changelog.moneko_4_1_0_brings_a_faster",
    items: [
      "t:changelog.moneko_feels_faster_transaction_history_loads",
      "t:changelog.wallet_balances_now_update_more_reliably_after",
      "t:changelog.choose_a_time_for_wallet_transfers_and",
      "t:changelog.exported_spreadsheets_now_include_more_helpful",
      "t:changelog.recurring_payment_confirmations_are_remembered",
      "t:changelog.set_recurring_payments_to_end_further_in",
      "t:changelog.transaction_history_and_recurring_payment_lists",
      "t:changelog.added_armenian_dram_amd_support_for_tracking",
      "t:changelog.iphone_shortcuts_now_show_a_refreshed_list",
    ],
  },
  {
    title: "t:changelog.merchant_logos_ios_27_notification_capture",
    date: "2026-09-23",
    version: "4.0.0",
    tags: ["t:changelog.feature", "t:changelog.merchant", "t:changelog.notifications", "t:changelog.accessibility", "t:changelog.currency"],
    description:
      "t:changelog.moneko_4_0_0_adds_ai_powered",
    items: [
      "t:changelog.added_merchant_logo_support_monekos_ai_can",
      "t:changelog.iphone_users_on_ios_27_can_set",
      "t:changelog.recurring_transactions_now_support_custom",
      "t:changelog.improved_the_appearance_across_different_pages",
      "t:changelog.added_liquid_glass_support_for_ios_26",
      "t:changelog.added_moroccan_dirham_mad_support_and_improved",
      "t:changelog.improved_accessibility_for_users_who_rely_on",
      "t:changelog.fixed_bugs_and_improved_general_stability_across",
    ],
  },
  {
    title: "t:changelog.ai_budget_suggestions_recurring_fixes",
    date: "2026-09-15",
    version: "3.1.1",
    tags: ["t:changelog.feature", "AI", "t:changelog.pockets", "t:changelog.fix"],
    description:
      "t:changelog.moneko_3_1_1_brings_ai_powered",
    items: [
      "t:changelog.new_ai_budget_suggestions_for_your_pockets",
      "t:changelog.fixed_an_issue_where_recurring_transactions",
      "t:changelog.fixed_a_crash_that_could_happen_when",
      "t:changelog.verification_codes_now_keep_your_place_when",
      "t:changelog.added_missing_translations_and_improved_the",
    ],
  },
  {
    title: "t:changelog.smoother_transactions_email_receipt_fixes",
    date: "2026-08-05",
    version: "3.0.5",
    tags: ["t:changelog.fix", "t:changelog.performance", "t:changelog.email", "t:changelog.wallet", "AI"],
    description:
      "t:changelog.moneko_3_0_5_makes_adding_editing",
    items: [
      "t:changelog.when_you_forward_an_email_receipt_and",
      "t:changelog.fixed_an_issue_where_duplicate_recurring",
      "t:changelog.improved_app_performance_and_responsiveness_when",
      "t:changelog.fixed_an_issue_where_wallet_amounts_on",
    ],
  },
  {
    title: "t:changelog.recurring_tracking_reports_more",
    date: "2026-07-29",
    version: "3.0.0",
    tags: ["t:changelog.feature", "t:changelog.recurring", "t:changelog.reports", "t:changelog.wallet", "AI"],
    description:
      "t:changelog.moneko_3_0_0_makes_recurring_money",
    items: [
      "t:changelog.manage_recurring_transaction_series_review_their",
      "t:changelog.manage_recurring_schedules_and_individual",
      "t:changelog.filter_your_home_dashboard_by_a_specific",
      "t:changelog.selected_wallets_can_be_excluded_from_analytics",
      "t:changelog.added_moldovan_leu_mdl_and_mauritian_rupee",
      "t:changelog.improved_recovery_after_an_account_reset_pocket",
      "t:changelog.more_reliable_android_notification_capture_plus",
    ],
  },
  {
    title: "t:changelog.more_reliable_tracking_health_reports",
    date: "2026-07-15",
    version: "2.2.6",
    tags: ["t:changelog.fix", "t:changelog.notifications", "t:changelog.performance", "t:changelog.currency"],
    description:
      "t:changelog.this_release_makes_automatic_transaction_capture",
    items: [
      "t:changelog.android_notification_capture_is_now_more",
      "t:changelog.monthly_health_reports_now_load_and_display",
      "t:changelog.recurring_transactions_work_correctly_when",
      "t:changelog.household_subscription_sharing_is_more_reliable",
      "t:changelog.transaction_currencies_wallets_recurring",
      "t:changelog.general_stability_and_performance_improvements",
    ],
  },
  {
    title: "t:changelog.your_financial_month_your_way",
    date: "2026-07-13",
    version: "2.2.5",
    tags: ["t:changelog.fix", "t:changelog.wallet", "t:changelog.household", "t:changelog.performance", "UI"],
    description:
      "t:changelog.choose_when_your_financial_month_starts_with",
    items: [
      "t:changelog.reports_transactions_pockets_and_wallets_now",
      "t:changelog.settlement_balances_now_update_correctly_after",
      "t:changelog.connect_bank_now_appears_for_eligible_users",
      "t:changelog.wallet_balances_and_pocket_budgets_are_now",
      "t:changelog.logout_is_more_reliable_and_no_longer",
      "t:changelog.pending_android_payment_notifications_sync_when",
      "t:changelog.dashboards_and_shared_spaces_refresh_more",
    ],
  },
  {
    title: "t:changelog.custom_logos_budget_rollover_wallet_cleanup",
    date: "2026-07-08",
    version: "2.2.4",
    tags: ["t:changelog.feature", "t:changelog.wallet", "t:changelog.budget", "UI", "t:changelog.fix"],
    description:
      "t:changelog.make_moneko_feel_more_personal_with_custom",
    items: [
      "t:changelog.personalize_your_wallets_and_pockets_with_custom",
      "t:changelog.pocket_budgets_can_now_roll_over_unused",
      "t:changelog.permanently_delete_wallets_you_no_longer_need",
      "t:changelog.improved_bank_sync_reliability_for_smoother",
      "t:changelog.refined_wallet_and_pocket_cards_with_clearer",
      "t:changelog.general_bug_fixes_stability_improvements_and",
    ],
  },
  {
    title: "t:changelog.enhanced_bank_sync_authentication",
    date: "2026-06-28",
    version: "2.2.0",
    tags: ["t:changelog.feature", "t:changelog.bank", "t:changelog.authentication"],
    description:
      "t:changelog.north_america_bank_sync_through_plaid_plus",
    items: [
      "t:changelog.enable_premium_plaid_bank_sync_for_supported",
      "t:changelog.launch_applock_feature_with_secure_biometric_and",
      "t:changelog.add_multi_currency_display_support_for_viewing",
      "t:changelog.fix_wallet_transfer_display_issues_and_improve",
      "t:changelog.enhance_dark_theme_styling",
      "t:changelog.resolve_transaction_display_problems_after",
    ],
  },
  {
    title: "t:changelog.receipt_display_fix",
    date: "2026-06-06",
    version: "2.1.4",
    tags: ["t:changelog.receipts", "t:changelog.fix", "UI"],
    description:
      "t:changelog.saved_receipts_now_appear_correctly_immediately",
    items: [
      "t:changelog.fixed_an_issue_where_saved_receipts_were",
      "t:changelog.improved_receipt_syncing_and_display_reliability",
      "t:changelog.general_stability_and_performance_improvements",
    ],
  },
  {
    title: "t:changelog.wallet_transfer_fix_faster_charts",
    date: "2026-06-02",
    version: "2.1.3",
    tags: ["t:changelog.wallet", "t:changelog.fix", "t:changelog.performance", "UI"],
    description:
      "t:changelog.wallet_transfers_now_show_up_correctly_in",
    items: [
      "t:changelog.fixed_an_issue_where_wallet_transfers_werent",
      "t:changelog.charts_now_show_a_quick_loading_placeholder",
      "t:changelog.smoother_loading_across_your_home_dashboard",
      "t:changelog.stopped_android_from_saving_the_same_transaction",
      "t:changelog.general_stability_and_performance_improvements",
    ],
  },
  {
    title: "t:changelog.smoother_scrolling_smarter_ai_input",
    date: "2026-05-29",
    version: "2.1.1",
    tags: ["t:changelog.performance", "AI", "t:changelog.fix"],
    description:
      "t:changelog.this_release_fixes_transaction_scrolling_issues",
    items: [
      "t:changelog.fixed_transaction_page_scrolling_bug_for",
      "t:changelog.fixed_home_page_data_loading_issue",
      "t:changelog.ai_input_now_lets_you_choose_a",
      "t:changelog.camera_capture_page_redesigned_for_a_cleaner",
    ],
  },
  {
    title: "t:changelog.smarter_ai_bot_new_currency",
    date: "2026-05-28",
    version: "2.1.0",
    tags: ["t:changelog.feature", "t:changelog.currency", "AI", "t:changelog.automation"],
    description:
      "t:changelog.command_your_ai_bot_on_whatsapp_and",
    items: [
      "t:changelog.enhanced_ai_bot_for_whatsapp_and_telegram",
      "t:changelog.ask_the_bot_to_create_new_shared",
      "t:changelog.invite_household_members_through_the_ai_bot",
      "t:changelog.split_expenses_instantly_by_telling_the_bot",
      "t:changelog.one_click_data_reset_feature_to_start",
      "t:changelog.added_macau_pataca_mop_to_supported_currencies",
    ],
  },
  {
    title: "t:changelog.a_new_era_faster_smarter_works_offline",
    date: "2026-05-15",
    version: "2.0.0",
    tags: ["t:changelog.performance", "t:changelog.offline", "t:changelog.speed", "UI"],
    description:
      "t:changelog.our_biggest_update_yet_everything_saves",
    items: [
      "t:changelog.everything_saves_instantly_its_that_fast",
      "t:changelog.your_data_stays_available_offline_and_syncs",
      "t:changelog.app_loads_faster_and_feels_snappier_across",
      "t:changelog.new_number_pad_makes_entering_amounts_faster",
      "t:changelog.monthly_health_report_for_spending_pace_budget",
    ],
  },
  {
    title: "t:changelog.new_currencies_apple_family_sharing_help_center",
    date: "2026-05-06",
    version: "1.6.1",
    tags: ["t:changelog.feature", "t:changelog.currency", "t:changelog.family", "t:changelog.support"],
    description:
      "t:changelog.this_release_adds_multiple_new_currencies",
    items: [
      "t:changelog.added_costa_rican_colón_crc_and_cfa",
      "t:changelog.apple_family_sharing_support_for_shared_plan",
      "t:changelog.help_center_link_now_available_in_settings",
      "t:changelog.general_stability_and_performance_improvements",
    ],
  },
  {
    title: "t:changelog.new_currencies_csv_import_enhancements_calendar",
    date: "2026-04-30",
    version: "1.6.0",
    tags: ["t:changelog.feature", "t:changelog.currency", "t:changelog.import", "t:changelog.widget"],
    description:
      "t:changelog.this_release_adds_support_for_three_new",
    items: [
      "t:changelog.added_currency_support_for_cop_etb_and",
      "t:changelog.you_can_now_replace_receipt_photos_on",
      "t:changelog.csv_import_now_automatically_detects_and",
      "t:changelog.calendar_widget_now_shows_more_detailed",
      "t:changelog.fixed_home_screen_widget_calculation_issues_on",
      "t:changelog.fixed_pie_chart_display_issues",
      "t:changelog.minor_ui_refinements_and_stability_improvements",
    ],
  },
  {
    title: "t:changelog.algerian_dinar_support_apple_pay_offline",
    date: "2026-04-27",
    version: "1.5.9",
    tags: ["t:changelog.feature", "t:changelog.currency", "t:changelog.wallet"],
    description:
      "t:changelog.this_release_adds_new_currency_support_and",
    items: [
      "t:changelog.added_algerian_dinar_dzd_to_supported_currencies",
      "t:changelog.apple_pay_now_works_in_offline_mode",
      "t:changelog.improved_import_page_with_better_transaction",
      "t:changelog.merchant_information_is_now_captured_for_bank",
      "t:changelog.general_stability_and_performance_improvements",
    ],
  },
  {
    title: "t:changelog.email_capture_export_date_range_category",
    date: "2026-04-22",
    version: "1.5.8",
    tags: ["t:changelog.feature", "t:changelog.import", "t:changelog.export", "t:changelog.tag_analytics", "t:changelog.wallet"],
    description:
      "t:changelog.this_release_introduces_email_receipt_capture",
    items: [
      "t:changelog.email_capture_feature_to_import_transactions",
      "t:changelog.new_category_details_page_with_spending_metrics",
      "t:changelog.export_transactions_with_a_custom_date_range",
      "t:changelog.merchant_field_now_included_in_files_import",
      "t:changelog.custom_split_configuration_for_each_shared_space",
      "t:changelog.improved_wallet_synchronization_settings",
      "t:changelog.general_stability_and_performance_improvements",
    ],
  },
  {
    title: "t:changelog.merchant_field_csv_import_upgrades_performance",
    date: "2026-04-17",
    version: "1.5.7",
    tags: ["t:changelog.feature", "t:changelog.import", "t:changelog.settlement", "t:changelog.performance"],
    description:
      "t:changelog.this_release_introduces_merchant_transaction",
    items: [
      "t:changelog.track_merchant_details_on_your_transactions",
      "t:changelog.improved_csv_import_with_better_column_detection",
      "t:changelog.settlement_feature_rework_for_clearer_shared",
      "t:changelog.fixed_apple_wallet_synchronization_issues",
      "t:changelog.unified_component_styling_across_the_app",
      "t:changelog.general_stability_and_performance_improvements",
    ],
  },
  {
    title: "t:changelog.csv_import_fixes_settlement_updates",
    date: "2026-04-12",
    version: "1.5.6",
    tags: ["t:changelog.fix", "t:changelog.import", "t:changelog.settlement"],
    description:
      "t:changelog.this_release_fixes_csv_import_issues_improves",
    items: [
      "t:changelog.fixed_recurring_transactions_not_showing",
      "t:changelog.fixed_crashlytics_issue_reporting",
      "t:changelog.better_currency_synchronization_in_background",
    ],
  },
  {
    title: "t:changelog.settlement_rework_performance",
    date: "2026-04-10",
    version: "1.5.5",
    tags: ["t:changelog.feature", "t:changelog.settlement", "t:changelog.performance"],
    description:
      "t:changelog.this_release_reworks_the_settlement_feature_for",
    items: [
      "t:changelog.home_page_performance_optimizations",
      "t:changelog.pocket_page_loading_improvements",
      "t:changelog.wallet_page_performance_enhancements",
      "t:changelog.better_android_bottom_sheet_display",
    ],
  },
  {
    title: "t:changelog.wallets_feature_faster_transactions_better",
    date: "2026-04-07",
    version: "1.5.4",
    tags: ["t:changelog.feature", "t:changelog.wallet", "t:changelog.performance", "t:changelog.budget"],
    description:
      "t:changelog.this_release_introduces_the_new_wallets_feature",
    items: [
      "t:changelog.new_wallets_feature_to_manage_multiple_cards",
      "t:changelog.improved_spending_charts_with_clearer_and_easier",
      "t:changelog.faster_transaction_loading_for_smoother",
      "t:changelog.quicker_home_page_updates_so_your_data",
      "t:changelog.fixed_issue_with_recurring_expenses_not_showing",
      "t:changelog.more_reliable_csv_import_including_fixes_for",
      "t:changelog.new_time_filters_last_month_and_last",
      "t:changelog.better_visibility_in_dark_mode_for_status",
      "t:changelog.fixed_display_issues_with_household_member_names",
      "t:changelog.resolved_problems_with_invite_links",
      "t:changelog.faster_loading_on_the_pockets_page",
      "t:changelog.general_performance_and_stability_improvements",
    ],
  },
  {
    title: "t:changelog.wallet_apple_pay_integration_improvements",
    date: "2026-03-23",
    version: "1.5.0",
    tags: ["t:changelog.feature", "t:changelog.wallet", "Apple Pay"],
    description:
      "t:changelog.this_release_enhances_wallet_synchronization",
    items: [
      "t:changelog.added_apple_wallet_integration_for_seamless",
      "t:changelog.improved_wallet_synchronization_across_devices",
      "t:changelog.fixed_budget_calculations_to_properly",
      "t:changelog.resolved_payment_processing_issues_for_more",
      "t:changelog.enhanced_csv_import_functionality_with_better",
      "t:changelog.fixed_firebase_synchronization_issues",
      "t:changelog.various_ui_improvements_and_bug_fixes",
    ],
  },
  {
    title: "t:changelog.thai_language_support_recurring_improvements",
    date: "2026-03-11",
    version: "1.4.7",
    tags: ["t:changelog.feature", "t:changelog.currency", "t:changelog.recurring", "t:changelog.localization"],
    description:
      "t:changelog.this_release_introduces_thai_language_support",
    items: [
      "t:changelog.thai_language_is_now_supported",
      "t:changelog.add_nepalese_rupee_npr_to_supported_currencies",
      "t:changelog.enhanced_csv_import_with_better_column_mapping",
      "t:changelog.6_month_frequency_option_added_to_recurring",
      "t:changelog.improved_reliability_for_transaction_updates_and",
      "t:changelog.fixed_pie_chart_legend_display_issues",
    ],
  },
  {
    title: "t:changelog.custom_categories_regional_support_faster",
    date: "2026-03-03",
    version: "1.4.6",
    tags: ["t:changelog.feature", "t:changelog.customization", "t:changelog.currency", "t:changelog.fix"],
    description:
      "t:changelog.version_1_4_6_gives_you_more",
    items: [
      "t:changelog.create_custom_transaction_categories_with_your",
      "t:changelog.added_bangladesh_taka_bdt_belize_dollar_bzd",
      "t:changelog.moneko_ai_is_now_smarter_and_more",
      "t:changelog.send_feature_requests_and_bug_reports_directly",
      "t:changelog.currency_selector_and_totals_now_refresh_more",
    ],
  },
  {
    title: "t:changelog.telegram_sync_siri_shortcuts_quick_actions",
    date: "2026-02-23",
    version: "1.4.4",
    tags: ["t:changelog.feature", "t:changelog.integration", "iOS", "Android", "t:changelog.fix"],
    description:
      "t:changelog.this_release_brings_powerful_automation_with",
    items: [
      "t:changelog.connect_telegram_to_sync_your_moneko_data",
      "t:changelog.use_siri_shortcuts_to_log_expenses_and",
      "t:changelog.long_press_the_home_fab_button_for",
      "t:changelog.quick_add_menu_now_shows_your_most",
      "t:changelog.transaction_search_became_faster_and_more",
      "t:changelog.currency_conversion_rates_were_updated_for",
      "t:changelog.fixed_issues_with_recurring_transaction",
      "t:changelog.resolved_date_display_inconsistencies_across",
      "t:changelog.improved_import_handling_for_csv_files_with",
      "t:changelog.fixed_crash_when_opening_large_transaction",
      "t:changelog.settlement_calculations_now_handle_edge_cases",
      "t:changelog.dark_mode_contrast_was_improved_for_better",
      "t:changelog.performance_improvements_for_faster_app_startup",
      "t:changelog.released_production_mobile_build_1_4_4",
    ],
  },
  {
    title: "t:changelog.account_control_timezone_accuracy_reliability",
    date: "2026-02-11",
    version: "1.4.2",
    tags: ["t:changelog.feature", "t:changelog.fix", "t:changelog.timezone", "t:changelog.privacy", "t:changelog.stability"],
    description:
      "t:changelog.this_release_gives_you_stronger_account_control",
    items: [
      "t:changelog.you_can_now_delete_your_account_in",
      "t:changelog.a_clear_danger_zone_section_makes_sensitive",
      "t:changelog.account_removal_now_shows_clearer_progress_and",
      "t:changelog.personal_data_is_cleaned_up_more_thoroughly",
      "t:changelog.timezone_settings_are_easier_to_understand_and",
      "t:changelog.you_can_choose_to_always_follow_your",
      "t:changelog.dates_now_stay_more_consistent_across_expenses",
      "t:changelog.we_fixed_cases_where_items_could_appear",
      "t:changelog.date_filters_and_daily_monthly_totals_now",
      "t:changelog.recent_transaction_dates_and_labels_now_better",
      "t:changelog.adding_and_editing_transactions_now_handles",
      "t:changelog.ai_assisted_logging_now_understands_dates_more",
      "t:changelog.if_ai_cannot_confidently_detect_dates_the",
      "t:changelog.recurring_schedules_are_more_stable_and_less",
      "t:changelog.recurring_pages_and_cards_now_show_schedule",
      "t:changelog.notification_reliability_was_improved_in",
      "t:changelog.avatar_updates_now_handle_upload_failures_more",
      "t:changelog.language_coverage_was_expanded_for_these_updates",
      "t:changelog.released_production_mobile_build_1_4_2",
    ],
  },
  {
    title: "t:changelog.precision_group_settling_android_ui_polish",
    date: "2026-02-08",
    version: "1.4.1",
    tags: ["t:changelog.fix", "Android", "t:changelog.localization"],
    description:
      "t:changelog.version_1_4_1_improves_shared_settlement",
    items: [
      "t:changelog.shared_settlement_totals_are_now_more_precise",
      "t:changelog.settlement_previews_now_align_better_with_final",
      "t:changelog.settlement_breakdown_screens_are_clearer_and",
      "t:changelog.settlement_suggestions_feel_faster_and_more",
      "t:changelog.android_top_spacing_issues_were_fixed_for",
      "t:changelog.plan_price_labels_now_use_clearer_monthly",
      "t:changelog.dashboard_interactions_were_polished_for",
      "t:changelog.onboarding_was_simplified_to_reduce_friction",
      "t:changelog.text_input_behavior_and_focus_handling_were",
      "t:changelog.language_support_was_expanded_across_settlement",
      "t:changelog.new_shared_expense_wording_is_clearer_in",
      "t:changelog.released_production_mobile_build_1_4_1",
    ],
  },
  {
    title: "t:changelog.complete_aesthetic_overhaul_overview_dashboard",
    date: "2026-02-07",
    version: "1.4.0",
    tags: ["t:changelog.feature", "t:changelog.redesign", "UI"],
    description:
      "t:changelog.a_major_visual_redesign_with_a_new",
    items: [
      "t:changelog.a_new_overview_page_now_shows_your",
      "t:changelog.account_trends_and_category_breakdowns_are",
      "t:changelog.transactions_now_feel_easier_to_scan_with",
      "t:changelog.date_filters_were_expanded_for_faster_time",
      "t:changelog.recurring_planning_was_improved_for_more",
      "t:changelog.month_end_behavior_is_more_reliable_for",
      "t:changelog.budget_templates_were_expanded_for_different",
      "t:changelog.ai_quick_logging_now_handles_multiple_items",
      "t:changelog.insight_cards_now_provide_clearer",
      "t:changelog.import_flow_became_easier_with_better_preview",
      "t:changelog.plan_selection_and_subscription_screens_were",
      "t:changelog.onboarding_now_gives_clearer_guidance_for_first",
      "t:changelog.loading_and_processing_states_are_easier_to",
      "t:changelog.visual_consistency_improved_across_cards",
      "t:changelog.language_coverage_expanded_across_the_new",
      "t:changelog.released_production_mobile_build_1_4_0",
    ],
  },
  {
    title:
      "t:changelog.bank_connection_groundwork_apple_sign_in_iap",
    date: "2026-01-28",
    version: "1.3.9",
    tags: ["t:changelog.feature", "t:changelog.integration", "AI", "t:changelog.bank"],
    description:
      "t:changelog.a_major_release_focused_on_bank_connection",
    items: [
      "t:changelog.bank_connection_groundwork_was_expanded_for",
      "t:changelog.bank_setup_now_adapts_more_smoothly_based",
      "t:changelog.connection_status_and_outcomes_are_clearer",
      "t:changelog.apple_sign_in_was_added_for_faster",
      "t:changelog.subscription_purchase_and_restore_flows_were",
      "t:changelog.plan_selection_now_has_clearer_options_and",
      "t:changelog.ai_scenario_planning_lets_you_ask_what",
      "t:changelog.scenario_results_now_include_clearer_timelines",
      "t:changelog.voice_input_was_added_for_faster_transaction",
      "t:changelog.budget_templates_were_expanded_for_couples",
      "t:changelog.unequal_split_support_was_improved_for_shared",
      "t:changelog.shared_finance_fairness_and_contribution",
      "t:changelog.inviting_others_to_a_shared_space_became",
      "t:changelog.currency_support_expanded_to_include_more",
      "t:changelog.recurring_and_quick_log_experiences_were_refined",
      "t:changelog.real_time_updates_are_now_more_stable",
      "t:changelog.app_icons_and_visuals_were_refreshed_on",
      "t:changelog.onboarding_was_expanded_with_clearer_step_by",
      "t:changelog.language_coverage_increased_across_newly_added",
      "t:changelog.released_production_mobile_build_1_3_9",
    ],
  },
  {
    title: "t:changelog.spaces_feature_partial_expense_split",
    date: "2026-01-16",
    version: "1.3.4",
    tags: ["t:changelog.feature", "t:changelog.expense_management", "t:changelog.groups"],
    description:
      "t:changelog.spaces_help_you_separate_money_by_life",
    items: [
      "t:changelog.create_separate_spaces_for_personal_business_or",
      "t:changelog.move_money_between_spaces_more_easily",
      "t:changelog.use_independent_budgets_and_reports_for_each",
      "t:changelog.share_spaces_with_role_based_permissions",
      "t:changelog.split_group_expenses_by_exact_amount_or",
      "t:changelog.custom_split_controls_make_unequal_sharing_much",
      "t:changelog.pocket_and_category_flows_were_redesigned_for",
      "t:changelog.dashboard_and_home_screens_better_support_space",
      "t:changelog.regional_support_was_expanded",
    ],
  },
  {
    title: "t:changelog.ai_scenario_planning_audio_input_onboarding_tour",
    date: "2026-01-12",
    version: "1.3.3",
    tags: ["t:changelog.feature", "AI", "t:changelog.onboarding", "t:changelog.widgets"],
    description:
      "t:changelog.this_update_introduced_smarter_planning_tools",
    items: [
      "t:changelog.ask_ai_what_if_questions_to_explore",
      "t:changelog.save_and_revisit_your_planning_scenarios",
      "t:changelog.use_voice_input_to_log_transaction_notes",
      "t:changelog.a_guided_tour_helps_first_time_users",
      "t:changelog.home_widgets_were_expanded_and_easier_to",
      "t:changelog.widget_speed_and_reliability_were_improved_on",
      "t:changelog.navigation_and_header_experience_became_clearer",
      "t:changelog.language_updates_were_added_for_new_features",
    ],
  },
  {
    title: "t:changelog.dashboard_widgets_fab_redesign_ui_rework",
    date: "2025-12-09",
    version: "1.3.0",
    tags: ["t:changelog.feature", "UI", "t:changelog.dashboard"],
    description:
      "t:changelog.a_broad_dashboard_refresh_with_clearer_widgets",
    items: [
      "t:changelog.dashboard_widgets_were_redesigned_for_clearer",
      "t:changelog.net_worth_budget_progress_and_recent_activity",
      "t:changelog.quick_actions_were_redesigned_for_faster_common",
      "t:changelog.importing_from_common_file_formats_became_easier",
      "t:changelog.home_screen_loading_and_refresh_behavior_was",
      "t:changelog.category_and_color_customization_became_easier",
      "t:changelog.web_compatibility_and_overall_stability_improved",
    ],
  },
  {
    title: "t:changelog.remove_change_password_minor_bug_fixes",
    date: "2025-12-06",
    version: "1.3.1",
    tags: ["t:changelog.feature", "t:changelog.fix", "t:changelog.security"],
    description:
      "t:changelog.a_cleanup_release_focused_on_smoother_account",
    items: [
      "t:changelog.password_changes_were_moved_to_your_sign",
      "t:changelog.import_flow_became_easier_with_better_file",
      "t:changelog.mapping_and_duplicate_prevention_improved_import",
      "t:changelog.homepage_consistency_was_improved",
      "t:changelog.recurring_edit_issues_were_resolved",
      "t:changelog.dark_mode_visual_consistency_was_improved",
      "t:changelog.general_bug_fixes_across_the_app",
    ],
  },
  {
    title: "t:changelog.pockets_system_adaptive_platform_ui_migration",
    date: "2025-11-18",
    version: "1.2.0",
    tags: ["t:changelog.feature", "UI", "t:changelog.budget"],
    description:
      "t:changelog.a_major_budgeting_milestone_introducing_pockets",
    items: [
      "t:changelog.pockets_introduced_digital_envelope_budgeting",
      "t:changelog.create_multiple_budget_buckets_for_categories",
      "t:changelog.track_each_pocket_with_clearer_progress_and",
      "t:changelog.pocket_details_now_include_better_activity",
      "t:changelog.navigation_and_core_screens_were_redesigned_for",
      "t:changelog.the_app_now_adapts_better_across_phone",
      "t:changelog.theme_behavior_and_visual_polish_were_improved",
      "t:changelog.general_bug_fixes_and_web_quality_improvements",
    ],
  },
  {
    title: "t:changelog.recurring_transactions_savings_goals_wallet_auth",
    date: "2025-11-17",
    version: "1.2.0",
    tags: ["t:changelog.feature", "t:changelog.recurring", "t:changelog.goals", "t:changelog.auth"],
    description:
      "t:changelog.this_release_introduced_automation_for_recurring",
    items: [
      "t:changelog.set_recurring_expenses_and_income_with_flexible",
      "t:changelog.edit_skip_or_move_recurring_entries_when",
      "t:changelog.savings_goals_were_added_with_visual_progress",
      "t:changelog.track_contributions_and_goal_milestones_more",
      "t:changelog.wallet_based_sign_in_support_was_introduced",
      "t:changelog.reminders_were_added_for_bills_limits_and",
      "t:changelog.shared_expense_screens_and_calculations_were",
      "t:changelog.web_rollout_and_language_support_were_expanded",
      "t:changelog.brand_visuals_were_refreshed_across_the_app",
    ],
  },
  {
    title: "t:changelog.household_mode_reminders_critical_stability",
    date: "2025-11-04",
    version: "1.1.0",
    tags: ["t:changelog.feature", "t:changelog.stability", "t:changelog.household"],
    description:
      "t:changelog.a_major_stability_release_that_introduced_shared",
    items: [
      "t:changelog.household_mode_added_shared_finance_spaces_for",
      "t:changelog.invite_flows_and_member_roles_improved_group",
      "t:changelog.shared_expenses_and_reminders_became_easier_to",
      "t:changelog.critical_startup_and_crash_issues_were_fixed",
      "t:changelog.launch_reliability_improved_for_first_open_and",
      "t:changelog.subscription_and_premium_surfaces_were",
      "t:changelog.multi_currency_and_regional_support_continued_to",
      "t:changelog.security_and_translation_quality_fixes_were",
    ],
  },
  {
    title: "t:changelog.multi_currency_internationalization_beta_release",
    date: "2025-10-21",
    version: "1.0.5",
    tags: ["t:changelog.feature", "i18n", "t:changelog.beta"],
    description:
      "t:changelog.this_release_prepared_moneko_for_broader_global",
    items: [
      "t:changelog.multi_currency_support_was_expanded_for_global",
      "t:changelog.currency_display_and_conversion_became_clearer",
      "t:changelog.large_language_expansion_improved_accessibility",
      "t:changelog.regional_visuals_were_improved",
      "t:changelog.core_transaction_flow_received_stability",
      "t:changelog.early_household_groundwork_was_expanded",
      "t:changelog.navigation_and_key_screens_were_refined",
      "t:changelog.brand_identity_updates_were_applied",
    ],
  },
  {
    title: "t:changelog.first_public_beta_stable_release",
    date: "2025-10-18",
    version: "1.0.0",
    tags: ["t:changelog.release", "t:changelog.beta"],
    description:
      "t:changelog.the_first_public_release_of_moneko_delivering",
    items: [
      "t:changelog.launched_on_the_app_store_and_google",
      "t:changelog.core_expense_tracking_released_with_category_and",
      "t:changelog.create_edit_and_delete_transaction_management",
      "t:changelog.basic_budgeting_and_spending_limits_introduced",
      "t:changelog.profile_and_account_settings_became_available",
      "t:changelog.google_sign_in_and_cloud_sync_were",
      "t:changelog.offline_friendly_caching_support_was_added",
      "t:changelog.subscription_readiness_was_introduced",
    ],
  },
  {
    title: "t:changelog.initial_application_setup_flutter_foundation",
    date: "2025-05-12",
    version: "0.1.0",
    tags: ["t:changelog.alpha", "t:changelog.setup", "t:changelog.foundation"],
    description:
      "t:changelog.the_first_foundation_build_of_moneko_with",
    items: [
      "t:changelog.initial_app_structure_and_core_screens_were",
      "t:changelog.early_home_and_profile_experiences_were",
      "t:changelog.multi_screen_navigation_was_set_up",
      "t:changelog.light_and_dark_theme_support_was_added",
      "t:changelog.early_design_direction_and_user_flows_were",
      "t:changelog.authentication_groundwork_was_integrated",
      "t:changelog.data_and_state_foundations_were_set_up",
      "t:changelog.project_branding_moved_to_moneko",
    ],
  },
];

const desktopChangelogsMessages: ChangelogEntry[] = [
  {
    title: "t:changelog.v610_title",
    date: "2027-01-01",
    version: "6.1.0",
    tags: ["t:changelog.bank", "t:changelog.recurring", "t:changelog.notifications"],
    description: "t:changelog.v610_description",
    sections: {
      improvements: [
        "t:changelog.v610_recurring",
        "t:changelog.v610_bank",
        "t:changelog.v610_ai",
        "t:changelog.v610_year",
        "t:changelog.v610_notifications",
      ],
      fixes: ["t:changelog.v610_fixes"],
    },
  },
  {
    title: "t:changelog.v605_title",
    date: "2026-12-24",
    version: "6.0.5",
    tags: [
      "t:changelog.fix",
      "t:changelog.import",
      "t:changelog.pockets",
      "t:changelog.recurring",
    ],
    description: "t:changelog.v605_description",
    sections: {
      improvements: [
        "t:changelog.v605_onboarding",
        "t:changelog.v605_desktop_preview",
      ],
      fixes: [
        "t:changelog.v605_import",
        "t:changelog.v605_pockets",
        "t:changelog.v605_recurring",
        "t:changelog.v605_wallets",
        "t:changelog.v605_spaces",
      ],
    },
  },
  {
    title: "t:changelog.smarter_imports_more_reliable_saving",
    date: "2026-12-23",
    version: "6.0.3",
    tags: ["t:changelog.fix", "t:changelog.import", "t:changelog.pockets", "t:changelog.recurring", "t:changelog.household"],
    description:
      "t:changelog.moneko_desktop_6_0_3_brings_more",
    sections: {
      improvements: [
        "t:changelog.adjust_the_amount_a_pocket_carries_into",
        "t:changelog.see_settlement_suggestions_and_send_reminders_to",
        "t:changelog.file_imports_can_find_recurring_payments_which",
        "t:changelog.change_the_merchant_on_multiple_transactions_at",
        "t:changelog.entries_that_couldnt_be_saved_stay_available_2",
      ],
      fixes: [
        "t:changelog.file_imports_read_amounts_and_currencies_more",
        "t:changelog.pocket_plans_wallet_balances_and_offline_changes",
        "t:changelog.only_confirmed_recurring_payments_count_as",
        "t:changelog.editing_transactions_and_recurring_payments",
        "t:changelog.dates_and_times_follow_your_selected_time",
      ],
    },
  },
  {
    title: "t:changelog.desktop_beta_testing_begins",
    date: "2026-12-17",
    version: "6.0.2",
    tags: ["t:changelog.release", "t:changelog.beta"],
    description: "t:changelog.beta_testing_of_moneko_desktop_started_with",
    items: [
      "t:changelog.moneko_desktop_is_now_in_beta_testing",
    ],
  },
];

export function ChangelogRouteComponent() {
  const t = useT("changelog");
  const locale = useLocale();
  const inProgressItems = useLocalized(inProgressItemsMessages);
  const mobileChangelogs = useLocalized(mobileChangelogsMessages);
  const desktopChangelogs = useLocalized(desktopChangelogsMessages);
  const prefersReducedMotion = useReducedMotion();
  const { version: requestedVersion } = useSearch({ from: "/changelog" });
  const [platform, setPlatform] = React.useState("mobile");

  const sortedChangelogs = React.useMemo(
    () =>
      [...(platform === "desktop" ? desktopChangelogs : mobileChangelogs)].sort(
        (a, b) => {
          const dateA = new Date(a.date).getTime();
          const dateB = new Date(b.date).getTime();
          return dateB - dateA;
        },
      ),
    [platform, desktopChangelogs, mobileChangelogs],
  );

  const timelineData = React.useMemo(() => {
    return sortedChangelogs.map((changelog) => ({
      title: (
        <div className="flex flex-col gap-2">
          <time className="text-muted-foreground text-[10px] font-semibold tracking-[0.2em] uppercase sm:text-xs">
            {formatDate(new Date(changelog.date), getLocaleInfo(locale).intl)}
          </time>
          {changelog.version && (
            <span className="border-border bg-card text-foreground/90 inline-flex w-fit items-center rounded-full border px-2.5 py-1 text-[11px] font-semibold tracking-wide shadow-sm">
              {t.rich("v", [], { version: changelog.version })}
            </span>
          )}
        </div>
      ),
      content: (
        <div
          id={
            changelog.version
              ? `changelog-version-${changelog.version}`
              : undefined
          }
          className="scroll-mt-24"
        >
          <Card
            className={`border-border/70 bg-card/80 group-hover:border-primary/20 relative overflow-hidden p-6 shadow-[0_10px_30px_-20px_hsl(var(--foreground)/0.35)] backdrop-blur-xl transition-all duration-300 sm:p-8 ${
              changelog.version === requestedVersion
                ? "ring-primary/50 ring-2"
                : ""
            }`}
          >
            <div className="via-foreground/20 pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent to-transparent" />
            <div className="flex flex-col gap-6">
              <header className="space-y-4">
                <h2 className="text-foreground max-w-[26ch] text-2xl font-semibold tracking-tight sm:text-3xl">
                  {changelog.title}
                </h2>
                {changelog.tags && changelog.tags.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {changelog.tags.map((tag) => (
                      <Badge
                        key={tag}
                        variant="secondary"
                        className="border-border/70 bg-secondary/50 text-secondary-foreground rounded-full border px-2.5 py-1 text-[11px] font-medium tracking-[0.04em]"
                      >
                        {tag}
                      </Badge>
                    ))}
                  </div>
                )}
              </header>

              <p className="text-muted-foreground max-w-[75ch] text-[15px] leading-7 sm:text-base">
                {changelog.description}
              </p>

              <Separator className="bg-border/70" />

              {changelog.items ? (
                <ul className="text-foreground/90 list-none space-y-3.5 pl-0 text-sm sm:text-[15px]">
                  {changelog.items.map((item, i) => (
                    <li key={i} className="group/item flex items-start gap-3.5">
                      <span className="border-primary/35 bg-primary/70 group-hover/item:bg-primary mt-[7px] h-2 w-2 shrink-0 rounded-sm border transition-colors" />
                      <span className="text-foreground/85 leading-6">
                        {item}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="space-y-6">
                  {getChangelogGroups(changelog, t)
                    .filter((section) => section.items.length > 0)
                    .map((section) => (
                      <section key={section.title} className="space-y-3">
                        <h3 className="text-foreground text-base font-semibold tracking-tight sm:text-lg">
                          {section.title}
                        </h3>
                        <ul className="text-foreground/90 list-none space-y-3.5 pl-0 text-sm sm:text-[15px]">
                          {section.items.map((item, i) => (
                            <li
                              key={i}
                              className="group/item flex items-start gap-3.5"
                            >
                              <span className="border-primary/35 bg-primary/70 group-hover/item:bg-primary mt-[7px] h-2 w-2 shrink-0 rounded-sm border transition-colors" />
                              <span className="text-foreground/85 leading-6">
                                {item}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ))}
                </div>
              )}
            </div>
          </Card>
        </div>
      ),
    }));
  }, [requestedVersion, sortedChangelogs, locale, t]);

  React.useEffect(() => {
    if (!requestedVersion) return;

    const target = document.getElementById(
      `changelog-version-${requestedVersion}`,
    );
    target?.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "start",
    });
  }, [prefersReducedMotion, requestedVersion]);

  return (
    <>
      <Helmet>
        <title>{t("changelog_moneko")}</title>
        <meta
          name="description"
          content={t("track_updates_features_and_improvements")}
        />
        <link rel="canonical" href="https://moneko.io/changelog" />
      </Helmet>

      <HomeHeader />

      <div className="bg-background selection:bg-primary/20 relative min-h-screen overflow-x-hidden">
        <div className="pointer-events-none fixed inset-0 z-0">
          <div className="absolute top-[-220px] left-1/2 h-[520px] w-[980px] -translate-x-1/2 rounded-full bg-[radial-gradient(circle_at_center,hsl(var(--primary)/0.14),transparent_62%)]" />
          <div className="absolute right-[-180px] bottom-[-240px] h-[460px] w-[460px] rounded-full bg-[radial-gradient(circle_at_center,hsl(var(--foreground)/0.08),transparent_70%)] blur-2xl" />
        </div>

        <div className="relative z-10 mx-auto max-w-6xl pt-20 pb-20 md:pt-24 lg:pt-28">
          <Entrance
            y={20}
            duration={0.75}
            className="mb-12 space-y-6 px-5 sm:px-8 lg:px-10"
          >
            <div className="mb-2 flex items-center gap-2.5">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500/70" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
              </span>
              <span className="text-muted-foreground text-xs font-semibold tracking-[0.2em] uppercase">
                {t("live_updates")}
              </span>
            </div>
            <h1 className="text-foreground max-w-[20ch] text-4xl font-semibold tracking-tight sm:text-5xl md:text-6xl">
              {t("moneko_product_changelog")}
            </h1>
            <p className="text-muted-foreground max-w-2xl text-base leading-7 sm:text-lg">
              {t("were_constantly_improving_moneko_heres_a")}
            </p>
          </Entrance>

          {/* In Progress Section — temporarily hidden */}
          {inProgressItems.length > 0 && (
            <Entrance y={20} duration={0.8} delay={0.2} className="space-y-8">
              <div className="flex items-center justify-between px-5 sm:px-8 lg:px-10">
                <div className="flex items-center gap-3">
                  <div>
                    <h2 className="text-foreground text-xl font-semibold tracking-tight">
                      {t("in_the_works")}
                    </h2>
                    <p className="text-muted-foreground text-sm">
                      {t("what_were_building_right_now")}
                    </p>
                  </div>
                </div>
              </div>

              <div className="no-scrollbar flex w-full snap-x snap-mandatory gap-5 overflow-x-auto px-5 sm:px-8 lg:px-10">
                {inProgressItems.map((item, index) => (
                  <Entrance
                    key={item.title}
                    scale={0.95}
                    delay={0.3 + index * 0.1}
                    className="min-w-[280px] snap-start sm:min-w-[340px]"
                  >
                    <Card className="group border-border/40 bg-card/40 hover:border-primary/30 relative h-full overflow-hidden p-6 shadow-sm backdrop-blur-xl transition-all duration-300 hover:shadow-md">
                      <div
                        className={`absolute -top-8 -right-8 h-24 w-24 rounded-full bg-gradient-to-br ${item.color} blur-2xl transition-opacity group-hover:opacity-100`}
                      />

                      <div className="relative z-10 space-y-4">
                        <div className="flex items-center justify-between">
                          <div className="bg-background/80 border-border/50 flex h-12 w-12 items-center justify-center rounded-2xl border shadow-sm transition-transform group-hover:scale-110">
                            <item.icon className="text-foreground h-6 w-6" />
                          </div>
                          <Badge
                            variant="outline"
                            className="border-border/60 bg-background/50 text-[10px] font-medium tracking-wider uppercase backdrop-blur-md"
                          >
                            <Loader2 className="text-primary mr-1.5 h-3 w-3 animate-spin" />
                            {item.status}
                          </Badge>
                        </div>

                        <div className="space-y-2">
                          <h3 className="text-foreground/70 group-hover:text-foreground font-semibold tracking-tight transition-colors sm:text-lg">
                            {item.title}
                          </h3>
                          <p className="text-muted-foreground/70 group-hover:text-muted-foreground text-sm leading-relaxed transition-colors sm:text-[15px]">
                            {item.description}
                          </p>
                        </div>

                        {item.cta && (
                          <Button asChild size="sm">
                            <a
                              href={item.cta.href}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {item.cta.label}
                              <ExternalLink aria-hidden="true" />
                              <span className="sr-only">
                                {t("opens_in_a_new_tab")}
                              </span>
                            </a>
                          </Button>
                        )}
                      </div>
                    </Card>
                  </Entrance>
                ))}

                {/* Spacer for horizontal scroll padding on mobile */}
                <div className="min-w-[20px] sm:hidden" />
              </div>
            </Entrance>
          )}

          {/* New Clean Timeline Component */}
          <Tabs value={platform} onValueChange={setPlatform}>
            <TabsList aria-label={t("changelog_platform")} className="mx-auto mt-12">
              <TabsTrigger value="mobile">{t("mobile_updates")}</TabsTrigger>
              <TabsTrigger value="desktop">{t("desktop_updates")}</TabsTrigger>
            </TabsList>
            <TabsContent value="mobile">
              <Entrance y={8} duration={0.2}>
                <Timeline
                  data={timelineData}
                  className="[&>div>div:first-child]:pt-6 md:[&>div>div:first-child]:pt-10"
                />
              </Entrance>
            </TabsContent>
            <TabsContent value="desktop">
              <Entrance y={8} duration={0.2}>
                <Timeline
                  data={timelineData}
                  className="[&>div>div:first-child]:pt-6 md:[&>div>div:first-child]:pt-10"
                />
              </Entrance>
            </TabsContent>
          </Tabs>

          {/* Footer Callout */}
          <motion.div
            initial={{ opacity: 0 }}
            whileInView={{ opacity: 1 }}
            viewport={{ once: true }}
            className="mt-16 px-5 pb-8 text-center sm:px-8 md:mt-20 lg:px-10"
          >
            <p className="text-muted-foreground text-sm leading-6">
              {t.rich("have_a_feature_request_send_us_an", [<a
                href="mailto:hello@moneko.io"
                className="text-primary decoration-primary/30 hover:text-primary/80 font-medium underline underline-offset-4 transition-colors" />])}
            </p>
          </motion.div>
        </div>
      </div>
    </>
  );
}
