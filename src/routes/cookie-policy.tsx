import { createFileRoute, Link } from "@tanstack/react-router";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { useT } from "@/i18n/react";
import { getT } from "@/i18n/store";

export const Route = createFileRoute("/cookie-policy")({
  component: CookiePolicy,
  head: ({ match }) => {
  const t = getT(match.context.locale, "cookie-policy");
    const pageUrl = getCanonicalUrl("/cookie-policy");
    const meta = seo({
      title: t("cookie_policy_moneko"),
      description:
        t("learn_about_how_moneko_uses_cookies_and"),
      keywords: t("cookie_policy_cookies_tracking_technologies"),
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    // Add structured data for cookie policy page
    const structuredData = {
      "@context": "https://schema.org",
      "@type": "WebPage",
      name: t("cookie_policy"),
      description:
        t("monekos_cookie_policy_explaining_how_we_use"),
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

function CookiePolicy() {
  const t = useT("cookie-policy");
  return (
    <div className="flex-1 bg-white px-6 py-12 md:px-12 lg:px-24">
      <div className="mx-auto max-w-4xl">
        <Link
          to="/"
          className="mb-8 inline-flex items-center text-purple-600 hover:text-purple-800"
        >
          {t("back_to_home")}
        </Link>

        <h1 className="mb-8 text-4xl font-bold">{t("cookie_policy")}</h1>

        <div className="prose max-w-none">
          <p className="text-lg text-gray-700">{t("last_updated_2026_04_14")}</p>

          <h2 className="mt-8 text-2xl font-semibold">{t("1_what_are_cookies")}</h2>
          <p>
            {t("cookies_are_small_text_files_that_are")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("2_how_we_use_cookies")}</h2>
          <p>{t("moneko_uses_cookies_for_several_purposes")}</p>
          <ul className="list-disc pl-8">
            <li>
              {t.rich("essential_cookies_these_are_necessary_for_the", [<strong />])}
            </li>
            <li>
              {t.rich("preference_cookies_these_remember_your", [<strong />])}
            </li>
            <li>
              {t.rich("analytics_cookies_these_help_us_understand_how", [<strong />])}
            </li>
            <li>
              {t.rich("functionality_cookies_these_enhance_the", [<strong />])}
            </li>
          </ul>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("3_types_of_cookies_we_use")}
          </h2>

          <h3 className="mt-6 text-xl font-semibold">{t("session_cookies")}</h3>
          <p>
            {t("these_are_temporary_cookies_that_are_erased")}
          </p>

          <h3 className="mt-6 text-xl font-semibold">{t("persistent_cookies")}</h3>
          <p>
            {t("these_remain_on_your_device_after_you")}
          </p>

          <h3 className="mt-6 text-xl font-semibold">{t("first_party_cookies")}</h3>
          <p>{t("these_are_set_by_our_website_directly")}</p>

          <h3 className="mt-6 text-xl font-semibold">{t("third_party_cookies")}</h3>
          <p>
            {t("these_are_set_by_third_party_services")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("4_managing_cookies")}</h2>
          <p>
            {t("most_web_browsers_allow_you_to_control")}
          </p>
          <ul className="list-disc pl-8">
            <li>{t("delete_all_cookies")}</li>
            <li>{t("block_all_cookies")}</li>
            <li>{t("allow_only_first_party_cookies")}</li>
            <li>{t("clear_cookies_when_you_close_your_browser")}</li>
          </ul>
          <p className="mt-4">
            {t("please_note_that_if_you_choose_to")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">
            {t("5_changes_to_our_cookie_policy")}
          </h2>
          <p>
            {t("we_may_update_our_cookie_policy_from")}
          </p>

          <h2 className="mt-8 text-2xl font-semibold">{t("6_contact_us")}</h2>
          <p>
            {t("if_you_have_any_questions_about_our")}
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
