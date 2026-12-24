export interface MonekoProductArea {
  id: string;
  question: string;
  directAnswer: string;
  details: string;
  examples: string[];
}

export interface MonekoComparisonRow {
  label: string;
  moneko: string;
  traditionalApps: string;
}

export interface MonekoCaptureMethod {
  label: string;
  answer: string;
}

export const monekoContentDates = {
  published: "2026-03-19",
  updated: "2026-06-29",
};

export const monekoContentByline = {
  name: "t:product-summary.moneko_product_team",
  credential:
    "t:product-summary.builders_of_monekos_budgeting_wallet_household",
};

export const monekoProductAreas: MonekoProductArea[] = [
  {
    id: "overview",
    question: "t:product-summary.what_does_the_moneko_overview_show",
    directAnswer:
      "t:product-summary.the_moneko_overview_shows_spending_cashflow",
    details:
      "t:product-summary.overview_is_designed_for_the_daily_check",
    examples: [
      "t:product-summary.spending_summary_and_net_cashflow_cards",
      "t:product-summary.recent_activity_and_chart_previews",
      "t:product-summary.personal_or_household_mode_switching",
    ],
  },
  {
    id: "recurring",
    question: "t:product-summary.how_does_moneko_handle_recurring_bills_and",
    directAnswer:
      "t:product-summary.moneko_tracks_recurring_expenses_and_income_so",
    details:
      "t:product-summary.recurring_items_support_monthly_planning",
    examples: ["t:product-summary.rent", "t:product-summary.subscriptions", "t:product-summary.utilities", "t:product-summary.salary"],
  },
  {
    id: "pockets",
    question: "t:product-summary.what_are_moneko_pockets",
    directAnswer:
      "t:product-summary.moneko_pockets_are_envelope_style_budget",
    details:
      "t:product-summary.a_monthly_budget_can_be_split_into",
    examples: ["t:product-summary.groceries", "t:product-summary.transport", "t:product-summary.eating_out", "t:product-summary.bills"],
  },
  {
    id: "wallets",
    question: "t:product-summary.what_does_moneko_wallets_track",
    directAnswer:
      "t:product-summary.moneko_wallets_tracks_accounts_balances_goals",
    details:
      "t:product-summary.wallets_is_the_net_worth_view_it",
    examples: ["t:product-summary.checking", "t:product-summary.savings", "t:product-summary.credit_cards", "t:product-summary.joint_accounts"],
  },
  {
    id: "insights",
    question: "t:product-summary.what_does_moneko_insights_answer",
    directAnswer:
      "t:product-summary.moneko_insights_answers_what_is_happening_now",
    details:
      "t:product-summary.scenario_planning_lets_you_ask_plain_language",
    examples: [
      "t:product-summary.can_i_buy_this_by_a_date",
      "t:product-summary.what_changed_this_month",
      "t:product-summary.am_i_over_budget",
    ],
  },
  {
    id: "whatsapp",
    question: "t:product-summary.what_can_the_moneko_whatsapp_assistant_do",
    directAnswer:
      "t:product-summary.the_moneko_whatsapp_assistant_can_add",
    details:
      "t:product-summary.whatsapp_support_mirrors_the_core_app_workflow",
    examples: [
      "t:product-summary.spent_12_on_lunch",
      "t:product-summary.show_todays_spending",
      "t:product-summary.how_are_my_pockets_doing",
    ],
  },
  {
    id: "email-receipts",
    question: "t:product-summary.does_moneko_support_email_receipt_capture",
    directAnswer:
      "t:product-summary.moneko_supports_email_receipt_capture_so_users",
    details:
      "t:product-summary.in_profile_settings_users_can_enable_email",
    examples: [
      "t:product-summary.online_shopping_receipts",
      "t:product-summary.subscription_invoices",
      "t:product-summary.travel_bookings",
      "t:product-summary.pdf_csv_xls_and_xlsx_attachments",
    ],
  },
];

export const monekoCaptureMethods: MonekoCaptureMethod[] = [
  {
    label: "t:product-summary.typed_message",
    answer:
      "t:product-summary.type_a_short_note_such_as_coffee",
  },
  {
    label: "t:product-summary.receipt_photo",
    answer:
      "t:product-summary.snap_or_send_a_receipt_image_and",
  },
  {
    label: "t:product-summary.voice_note",
    answer:
      "t:product-summary.record_a_spoken_expense_or_income_update",
  },
  {
    label: "t:product-summary.payment_notifications",
    answer:
      "t:product-summary.on_android_moneko_can_process_supported",
  },
  {
    label: "t:product-summary.files_and_chat",
    answer:
      "t:product-summary.attach_supported_files_forward_receipt_emails_or",
  },
  {
    label: "t:product-summary.email_receipt_forwarding",
    answer:
      "t:product-summary.forward_receipts_or_pdf_csv_xls_and",
  },
];

export const monekoComparisonRows: MonekoComparisonRow[] = [
  {
    label: "t:product-summary.getting_transactions_in",
    moneko:
      "t:product-summary.fast_capture_through_text_receipt_photos_voice",
    traditionalApps:
      "t:product-summary.often_depends_on_manual_entry_delayed_bank",
  },
  {
    label: "t:product-summary.budget_structure",
    moneko:
      "t:product-summary.envelope_style_pockets_connect_daily_spending_to",
    traditionalApps:
      "t:product-summary.envelope_budgeting_may_be_strong_but_the",
  },
  {
    label: "t:product-summary.personal_and_household_money",
    moneko:
      "t:product-summary.personal_and_household_modes_keep_solo_spending",
    traditionalApps:
      "t:product-summary.shared_access_varies_and_often_works_as",
  },
  {
    label: "t:product-summary.scenario_planning",
    moneko:
      "t:product-summary.ai_insights_answer_plain_language_what_if",
    traditionalApps:
      "t:product-summary.planning_is_usually_calculator_based_report",
  },
  {
    label: "t:product-summary.chat_channel",
    moneko:
      "t:product-summary.whatsapp_can_log_expenses_answer_totals_update",
    traditionalApps:
      "t:product-summary.messaging_app_budgeting_is_usually_not_part",
  },
  {
    label: "t:product-summary.email_receipt_capture",
    moneko:
      "t:product-summary.forward_receipt_emails_and_supported_attachments",
    traditionalApps:
      "t:product-summary.email_based_capture_is_often_missing_requires",
  },
];
