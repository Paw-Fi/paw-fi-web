import { createFileRoute, Link } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { BACKUP_DAYS, LEGAL_TEXTS_DATE } from "@/data/legal";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/eula")({
  component: EULA,
  head: ({ match }) => {
  const t = getT(match.context.locale, "eula");
    const pageUrl = getCanonicalUrl("/eula");
    const meta = seo({
      title: t("end_user_license_agreement_eula_moneko"),
      description:
        t("monekos_end_user_license_agreement_for_mobile"),
      keywords:
        t("eula_end_user_license_agreement_app_license"),
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    // Add structured data for EULA page
    const structuredData = {
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: t("end_user_license_agreement"),
      description: t("monekos_end_user_license_agreement_for_mobile_2"),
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

function EULA() {
  const t = useT("eula");
  return (
    <div className="flex-1 bg-white px-6 py-12 md:px-12 lg:px-24">
      <div className="mx-auto max-w-4xl">
        <Link
          to="/"
          className="mb-8 inline-flex items-center text-purple-600 hover:text-purple-800"
        >
          {t("back_to_home")}
        </Link>

        <h1 className="mb-8 text-4xl font-bold">
          {t("end_user_license_agreement_eula")}
        </h1>

        <div className="prose max-w-none">
          <p className="text-lg text-gray-700">
            {t("last_updated", { date: LEGAL_TEXTS_DATE })}
          </p>

          <div className="my-8 rounded-lg border border-purple-200 bg-purple-50 p-6">
            <h2 className="mb-3 text-lg font-semibold text-purple-900">
              {t("apple_standard_eula")}
            </h2>
            <p className="mb-4 text-gray-700">
              {t("monekos_mobile_application_uses_the_apple")}
            </p>
            <a
              href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center font-semibold text-purple-600 hover:text-purple-800"
            >
              {t("view_apples_standard_eula")}
            </a>
          </div>

          <h2 className="mt-8 text-2xl font-semibold">{t("1_license_grant")}</h2>
          <p>
            {t("subject_to_your_compliance_with_these_terms")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("2_subscription_terms")}</h2>
          <p>{t("moneko_offers_auto_renewing_subscription_plans")}</p>
          <ul className="list-disc pl-8">
            <li>
              {t.rich("monthly_subscription_renews_automatically_every", [<strong />])}
            </li>
            <li>
              {t.rich("yearly_subscription_renews_automatically_every", [<strong />])}
            </li>
            <li>
              {t.rich("lifetime_purchase_one_time_payment_for_permanent", [<strong />])}
            </li>
          </ul>

          <h3 className="mt-6 text-xl font-semibold">
            {t("auto_renewal_and_cancellation")}
          </h3>
          <p>
            {t("payment_will_be_charged_to_your_itunes")}
          </p>
          <p className="mt-4">
            {t("you_can_manage_and_cancel_your_subscriptions")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("3_acceptable_use")}</h2>
          <p>{t("you_agree_not_to")}</p>
          <ul className="list-disc pl-8">
            <li>{t("reverse_engineer_decompile_or_disassemble_the")}</li>
            <li>
              {t("remove_any_copyright_trademark_or_other")}
            </li>
            <li>{t("use_the_application_for_any_unlawful_purpose")}</li>
            <li>
              {t("attempt_to_gain_unauthorized_access_to_any")}
            </li>
            <li>{t("share_your_account_credentials_with_others")}</li>
          </ul>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("4_intellectual_property_rights")}
          </h2>
          <p>
            {t("the_moneko_application_and_all_content_features")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("5_privacy")}</h2>
          <p>
            {t.rich("your_use_of_the_moneko_application_is", [<Link
              to="/privacy-policy"
              className="text-purple-600 hover:text-purple-800" />])}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("6_disclaimer_of_warranties")}
          </h2>
          <p>
            {t("the_application_is_provided_as_is_and")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("7_limitation_of_liability")}
          </h2>
          <p>
            {t("to_the_maximum_extent_permitted_by_law")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("8_refund_policy")}</h2>
          <p>
            {t.rich("all_purchases_made_through_the_apple_app", [<a
              href="https://support.apple.com/billing"
              target="_blank"
              rel="noopener noreferrer"
              className="ml-1 text-purple-600 hover:text-purple-800" />])}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("9_termination_and_data_rights")}
          </h2>
          <p>
            {t("we_may_terminate_or_suspend_your_access")}
          </p>
          <p className="mt-4">
            {t("you_retain_the_right_to_export_all", { days: BACKUP_DAYS })}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("10_changes_to_this_eula")}
          </h2>
          <p>
            {t("we_reserve_the_right_to_modify_this")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("11_governing_law")}</h2>
          <p>
            {t("this_eula_shall_be_governed_by_and")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("12_contact_information")}
          </h2>
          <p>
            {t("if_you_have_any_questions_about_this")}
          </p>
          <p className="mt-2">
            {t.rich("email_hello_moneko_io", [<strong />])}
          </p>
        </div>

        <div className="mt-12 border-t border-gray-200 pt-8">
          <div className="flex gap-4">
            <Link
              to="/privacy-policy"
              className="text-purple-600 hover:text-purple-800"
            >
              {t("privacy_policy")}
            </Link>
            <Link
              to="/terms-of-service"
              className="text-purple-600 hover:text-purple-800"
            >
              {t("terms_of_service")}
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
