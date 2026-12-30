import { createFileRoute, Link } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { BACKUP_DAYS, LEGAL_TEXTS_DATE } from "@/data/legal";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/privacy-policy")({
  component: PrivacyPolicy,
  head: ({ match }) => {
  const t = getT(match.context.locale, "privacy-policy");
    const pageUrl = getCanonicalUrl("/privacy-policy");
    const meta = seo({
      title: t("privacy_policy_moneko"),
      description:
        t("learn_how_moneko_handles_your_personal_information"),
      keywords:
        t("privacy_policy_data_protection_personal"),
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    // Add structured data for privacy policy page
    const structuredData = {
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: t("privacy_policy"),
      description:
        t("monekos_privacy_policy_explaining_how_we_collect"),
      url: pageUrl,
      publisher: {
        "@type": "Organization",
        name: "Moneko",
        url: "https://moneko.io/",
      },
    };

    return {
      meta,
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify(structuredData),
        },
      ],
    };
  },
});

function PrivacyPolicy() {
  const t = useT("privacy-policy");
  return (
    <div className="flex-1 bg-white px-6 py-12 md:px-12 lg:px-24">
      <div className="mx-auto max-w-4xl">
        <Link
          to="/"
          className="mb-8 inline-flex items-center text-purple-600 hover:text-purple-800"
        >
          {t("back_to_home")}
        </Link>

        <h1 className="mb-8 text-4xl font-bold">{t("privacy_policy")}</h1>

        <div className="prose max-w-none">
          <p className="text-lg text-gray-700">
            {t("last_updated", { date: LEGAL_TEXTS_DATE })}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("1_introduction")}</h2>
          <p>
            {t("welcome_to_monekos_privacy_policy_this_policy")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("2_information_we_collect")}
          </h2>
          <p>{t("we_may_collect_the_following_types_of")}</p>
          <ul className="list-disc pl-8">
            <li>{t("contact_information_such_as_name_and_email")}</li>
            <li>{t("usage_data_how_you_interact_with_our")}</li>
            <li>{t("device_information_browser_type_ip_address")}</li>
            <li>
              {t("financial_data_you_add_or_import_such")}
            </li>
            <li>
              {t.rich("bank_transaction_and_balance_data_that_plaid", [
                <a
                  href="https://plaid.com/legal/#end-user-privacy-policy"
                  className="text-purple-600 underline hover:text-purple-800"
                />,
              ])}
            </li>
          </ul>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("3_how_we_use_your_information")}
          </h2>
          <p>{t("we_use_your_information_to")}</p>
          <ul className="list-disc pl-8">
            <li>{t("provide_and_improve_our_services")}</li>
            <li>{t("communicate_with_you_about_updates_or_changes")}</li>
            <li>{t("personalize_your_experience")}</li>
            <li>{t("create_your_year_in_review_once_a_year")}</li>
            <li>{t("analyze_usage_patterns_to_improve_functionality")}</li>
          </ul>

          <h2 className="mt-8 text-2xl font-semibold">{t("4_data_security")}</h2>
          <p>
            {t("we_use_aes_256_encryption_at_rest")}
          </p>

          <h3 className="mt-6 text-xl font-semibold">{t("data_location")}</h3>
          <p>
            {t("our_production_application_data_is_hosted_by")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("5_ai_processing")}</h2>
          <p>
            {t("moneko_uses_google_gemini_for_selected_ai")}
          </p>
          <p>{t("what_ai_receives_depends_on_the_feature")}</p>
          <ul className="list-disc pl-8">
            <li>{t("when_you_add_or_import_something_the")}</li>
            <li>{t("when_you_ask_a_question_plan_a")}</li>
            <li>{t("when_your_bank_gives_a_payment_no")}</li>
          </ul>
          <p>
            {t("we_use_gemini_through_its_paid_api")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("6_data_export_and_deletion")}
          </h2>
          <p>
            {t("we_believe_your_financial_data_is_yours")}
          </p>

          <h3 className="mt-6 text-xl font-semibold">{t("data_export")}</h3>
          <p>
            {t("you_can_export_all_your_data_from")}
          </p>
          <ul className="list-disc pl-8">
            <li>
              {t("excel_xlsx_format_downloads_of_your_complete")}
            </li>
            <li>
              {t("csv_format_exports_for_compatibility_with_other")}
            </li>
            <li>{t("instant_download_access_from_your_account")}</li>
            <li>{t("no_restrictions_on_how_you_use_your")}</li>
          </ul>
          <p className="mt-3">
            {t("this_allows_you_to_maintain_your_own")}
          </p>

          <h3 className="mt-6 text-xl font-semibold">{t("complete_data_deletion")}</h3>
          <p>
            {t("if_you_decide_to_stop_using_moneko")}
          </p>
          <ul className="list-disc pl-8">
            <li>{t("one_click_account_deletion_from_your_settings")}</li>
            <li>
              {t("immediate_removal_of_all_personal_information")}
            </li>
            <li>
              {t("no_backup_copies_retained_by_moneko", { days: BACKUP_DAYS })}
            </li>
            <li>
              {t("irreversible_deletion_once_deleted_data_cannot")}
            </li>
          </ul>
          <p className="mt-3">
            {t("we_implement_true_deletion_not_just_deactivation", {
              days: BACKUP_DAYS,
            })}
          </p>

          <h3 className="mt-6 text-xl font-semibold">{t("our_commitment")}</h3>
          <p>
            {t("these_features_reflect_our_commitment_to_data")}
          </p>
          <ul className="list-disc pl-8">
            <li>
              {t("we_never_sell_your_personal_or_financial")}
            </li>
            <li>{t("we_make_it_easy_for_you_to")}</li>
            <li>{t("we_respect_your_right_to_complete_data")}</li>
            <li>
              {t("we_believe_in_zero_lock_in_you")}
            </li>
          </ul>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("7_third_party_services")}
          </h2>
          <p>
            {t("our_service_may_contain_links_to_third")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("8_your_rights")}</h2>
          <p>
            {t("depending_on_your_location_you_may_have")}
          </p>
          <ul className="list-disc pl-8">
            <li>{t("the_right_to_access_your_data")}</li>
            <li>{t("the_right_to_correct_inaccurate_data")}</li>
            <li>{t("the_right_to_delete_your_data")}</li>
            <li>{t("the_right_to_restrict_processing")}</li>
          </ul>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("9_changes_to_this_policy")}
          </h2>
          <p>
            {t("we_may_update_this_privacy_policy_from")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("10_contact_us")}</h2>
          <p>
            {t("if_you_have_questions_about_this_privacy")}
          </p>
          <p className="mt-2">
            {t.rich("email_hello_moneko_io", [<strong />])}
          </p>
        </div>

        <div className="mt-12 border-t border-gray-200 pt-8">
          <div className="flex gap-4">
            <Link
              to="/terms-of-service"
              className="text-purple-600 hover:text-purple-800"
            >
              {t("terms_of_service")}
            </Link>
            <Link
              to="/cookie-policy"
              className="text-purple-600 hover:text-purple-800"
            >
              {t("cookie_policy")}
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
