import { createFileRoute, Link } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { BACKUP_DAYS, LEGAL_TEXTS_DATE } from "@/data/legal";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/terms-of-service")({
  component: TermsOfService,
  head: ({ match }) => {
  const t = getT(match.context.locale, "terms-of-service");
    const pageUrl = getCanonicalUrl("/terms-of-service");
    const meta = seo({
      title: t("terms_of_service_moneko"),
      description:
        t("read_monekos_terms_of_service_for_the_app"),
      keywords: t("terms_of_service_user_agreement_legal_terms"),
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    // Add structured data for terms of service page
    const structuredData = {
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: t("terms_of_service"),
      description:
        t("monekos_terms_of_service_agreement_outlining_the"),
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

function TermsOfService() {
  const t = useT("terms-of-service");
  return (
    <div className="flex-1 bg-white px-6 py-12 md:px-12 lg:px-24">
      <div className="mx-auto max-w-4xl">
        <Link
          to="/"
          className="mb-8 inline-flex items-center text-purple-600 hover:text-purple-800"
        >
          {t("back_to_home")}
        </Link>

        <h1 className="mb-8 text-4xl font-bold">{t("terms_of_service")}</h1>

        <div className="prose max-w-none">
          <p className="text-lg text-gray-700">
            {t("last_updated", { date: LEGAL_TEXTS_DATE })}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("1_acceptance_of_terms")}
          </h2>
          <p>
            {t("by_accessing_or_using_monekos_services_you")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("2_description_of_service")}
          </h2>
          <p>
            {t("moneko_provides_an_ai_budgeting_app")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("3_user_accounts")}</h2>
          <p>
            {t("when_you_create_an_account_with_us")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("4_acceptable_use")}</h2>
          <p>{t("you_agree_not_to")}</p>
          <ul className="list-disc pl-8">
            <li>{t("use_our_services_for_any_illegal_purpose")}</li>
            <li>
              {t("attempt_to_gain_unauthorized_access_to_any")}
            </li>
            <li>
              {t("interfere_with_or_disrupt_the_integrity_or")}
            </li>
            <li>{t("harass_abuse_or_harm_other_users")}</li>
            <li>{t("infringe_the_intellectual_property_rights_of")}</li>
          </ul>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("5_data_ownership_and_control")}
          </h2>
          <p>
            {t("at_moneko_we_believe_your_data_belongs")}
          </p>

          <h3 className="mt-6 text-xl font-semibold">{t("your_data_rights")}</h3>
          <ul className="list-disc pl-8">
            <li>
              {t("you_can_export_all_your_data_at")}
            </li>
            <li>
              {t("you_can_delete_your_account_and_all")}
            </li>
            <li>
              {t("we_do_not_keep_backup_copies_of", { days: BACKUP_DAYS })}
            </li>
            <li>
              {t("we_never_sell_your_personal_or_financial")}
            </li>
            <li>{t("you_maintain_full_ownership_of_your_financial")}</li>
          </ul>

          <h3 className="mt-6 text-xl font-semibold">{t("no_lock_in_policy")}</h3>
          <p>
            {t("we_are_committed_to_ensuring_you_can")}
          </p>
          <ul className="list-disc pl-8">
            <li>{t("no_restrictions_on_using_exported_data_with")}</li>
            <li>{t("no_barriers_to_migrating_away_from_moneko")}</li>
            <li>{t("complete_data_portability_and_portability_rights")}</li>
            <li>
              {t("true_deletion_not_just_deactivation_when_you")}
            </li>
          </ul>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("6_plans_and_lifetime_purchases")}
          </h2>
          <p>
            {t("a_lifetime_purchase_is_a_one_time")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("7_intellectual_property")}
          </h2>
          <p>
            {t("all_content_on_moneko_including_text_graphics")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("8_disclaimer_of_warranties")}
          </h2>
          <p>
            {t("our_services_are_provided_as_is_without")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("9_limitation_of_liability")}
          </h2>
          <p>
            {t("moneko_shall_not_be_liable_for_any")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("10_informational_content_disclaimer")}
          </h2>
          <p>
            {t("the_information_provided_by_moneko_is")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("11_modification_of_terms")}
          </h2>
          <p>
            {t("we_reserve_the_right_to_modify_these")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("12_governing_law")}</h2>
          <p>
            {t("these_terms_of_service_shall_be_governed")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("13_contact_information")}
          </h2>
          <p>
            {t("if_you_have_any_questions_about_these")}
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
