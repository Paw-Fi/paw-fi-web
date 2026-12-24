import { faFacebook, faInstagram } from "@fortawesome/free-brands-svg-icons";
import { faX } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { OptimizedImage } from "../seo/optimized-image";
import catCoin from "@/assets/images/icon.svg";
import { Link } from "@tanstack/react-router";
import { useLocalized, useT } from "@/i18n/react";
import {
  LanguageLinks,
  LanguageSwitcher,
} from "@/components/language-switcher";
import { LocalizedAnchor } from "@/i18n/anchor";

// Every feature page is one click from every page.
const featureLinksMessages = [
  { href: "/features", name: "t:feature-page.all_features" },
  { href: "/features/receipt-scanner", name: "t:feature-page.name_receipt_scanner" },
  { href: "/features/voice-expense-tracker", name: "t:feature-page.name_voice_expense_tracker" },
  { href: "/features/ai-expense-logging", name: "t:feature-page.name_ai_expense_logging" },
  { href: "/features/telegram-assistant", name: "t:feature-page.name_telegram_assistant" },
  { href: "/features/email-forwarding", name: "t:feature-page.name_email_forwarding" },
  { href: "/features/apple-pay-tracking", name: "t:feature-page.name_apple_pay_tracking" },
  { href: "/features/iphone-notification-capture", name: "t:feature-page.name_iphone_notification_capture" },
  { href: "/features/android-notification-capture", name: "t:feature-page.name_android_notification_capture" },
  { href: "/features/bank-sync", name: "t:feature-page.name_bank_sync" },
  { href: "/features/pockets-system", name: "t:common.pockets_system" },
  { href: "/features/wallets", name: "t:feature-page.name_wallets" },
  { href: "/features/recurring-bills", name: "t:feature-page.name_recurring_bills" },
  { href: "/features/financial-health", name: "t:feature-page.name_financial_health" },
  { href: "/features/ai-insights", name: "t:common.ai_insights" },
  { href: "/features/household-mode", name: "t:common.household_mode" },
  { href: "/features/multi-currency", name: "t:feature-page.name_multi_currency" },
  { href: "/features/whatsapp-assistant", name: "t:common.whatsapp_assistant" },
  { href: "/features/import-export", name: "t:feature-page.name_import_export" },
  { href: "/features/widgets-and-siri", name: "t:feature-page.name_widgets_and_siri" },
];

export const Footer = () => {
  const t = useT("common");
  const tFeatures = useT("feature-page");
  const featureLinks = useLocalized(featureLinksMessages);
  return (
    <footer className="border-border bg-card relative z-10 border-t px-4 py-12 sm:px-6 sm:py-14 md:py-16 lg:px-8">
      <div className="mx-auto max-w-7xl">
        <div className="grid grid-cols-1 gap-8 sm:grid-cols-2 sm:gap-10 md:gap-12 lg:grid-cols-6">
          {/* Brand */}
          <div className="space-y-3 sm:space-y-4">
            <div className="flex items-center">
              <div className="dark:bg-primary/90 flex items-center justify-center rounded-xl dark:size-10">
                <OptimizedImage
                  src={catCoin}
                  alt={t("moneko_logo")}
                  className="h-6 w-6 sm:h-8 sm:w-8"
                  width={32}
                  height={32}
                  loading="lazy"
                  decoding="async"
                />
              </div>
              <span className="text-card-foreground ml-2 text-lg font-bold sm:text-xl">
                Moneko
              </span>
            </div>
            <p className="text-muted-foreground max-w-xs text-sm leading-relaxed sm:text-base">
              {t.rich("moneko_helps_you_budget_track_goals_and", [<strong />])}
            </p>
            <p className="text-muted-foreground text-sm leading-relaxed">
              {t("moneko_is_operated_by_twilight_ai_inc")}
            </p>
          </div>

          {/* Quick Links */}
          <div>
            <h3 className="text-card-foreground mb-4 text-xs font-semibold tracking-wider uppercase sm:mb-6 sm:text-sm">
              {t("quick_links")}
            </h3>
            <ul className="space-y-2 sm:space-y-3">
              <li>
                <LocalizedAnchor
                  href="/budgeting-app-2026"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("best_budgeting_apps_2026")}
                </LocalizedAnchor>
              </li>
              <li>
                <LocalizedAnchor
                  href="/free-budgeting-app"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("best_free_budgeting_apps")}
                </LocalizedAnchor>
              </li>
              <li>
                <LocalizedAnchor
                  href="/splitwise-alternative"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("moneko_vs_splitwise")}
                </LocalizedAnchor>
              </li>
              <li>
                <Link
                  to="/help"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("help_center")}
                </Link>
              </li>
              <li>
                <Link
                  to="/questions"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("questions_hub")}
                </Link>
              </li>
              <li>
                <Link
                  to="/calculators"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("calculators")}
                </Link>
              </li>
              <li>
                <Link
                  to="/guides/how-to-calculate-net-worth"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("guides")}
                </Link>
              </li>
              <li>
                <Link
                  to="/resources"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("resources")}
                </Link>
              </li>
              <li>
                <Link
                  to="/blogs"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("blog")}
                </Link>
              </li>
              <li>
                <Link
                  to="/about"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("about")}
                </Link>
              </li>
              <li>
                <Link
                  to="/about"
                  hash="team"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("meet_the_team")}
                </Link>
              </li>
            </ul>
          </div>

          {/* Features */}
          <div className="sm:col-span-2">
            <h3 className="text-card-foreground mb-4 text-xs font-semibold tracking-wider uppercase sm:mb-6 sm:text-sm">
              {tFeatures("features")}
            </h3>
            <ul className="grid gap-x-6 gap-y-2 sm:grid-cols-2 sm:gap-y-3">
              {featureLinks.map((link) => (
                <li key={link.href}>
                  <LocalizedAnchor
                    href={link.href}
                    className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                  >
                    {link.name}
                  </LocalizedAnchor>
                </li>
              ))}
            </ul>
          </div>

          {/* Legal */}
          <div>
            <h3 className="text-card-foreground mb-4 text-xs font-semibold tracking-wider uppercase sm:mb-6 sm:text-sm">
              {t("legal")}
            </h3>
            <ul className="space-y-2 sm:space-y-3">
              <li>
                <Link
                  to="/privacy-policy"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("privacy_policy")}
                </Link>
              </li>
              <li>
                <Link
                  to="/terms-of-service"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("terms_of_service")}
                </Link>
              </li>
              <li>
                <Link
                  to="/cookie-policy"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("cookie_policy")}
                </Link>
              </li>
              <li>
                <Link
                  to="/eula"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("eula")}
                </Link>
              </li>
            </ul>
          </div>

          {/* Connect */}
          <div>
            <h3 className="text-card-foreground mb-4 text-xs font-semibold tracking-wider uppercase sm:mb-6 sm:text-sm">
              {t("connect")}
            </h3>
            <ul className="space-y-2 sm:space-y-3">
              <li>
                <a
                  href="https://www.facebook.com/monekoai/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  Facebook
                </a>
              </li>
              <li>
                <a
                  href="https://www.instagram.com/moneko_ai"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  Instagram
                </a>
              </li>
              <li>
                <a
                  href="https://x.com/moneko_ai"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  X
                </a>
              </li>
              <li>
                <Link
                  to="/support"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("support")}
                </Link>
              </li>
              <li>
                <a
                  href="mailto:hello@moneko.io"
                  className="text-muted-foreground hover:text-primary touch-manipulation text-sm transition-colors active:scale-95 sm:text-base"
                >
                  {t("email")}
                </a>
              </li>
            </ul>
          </div>
        </div>

        {/* Bottom Section */}
        <div className="border-border mt-12 flex flex-col border-t pt-6 sm:mt-14 sm:pt-8 md:mt-16 md:flex-row md:items-center md:justify-between">
          <div className="mb-3 flex flex-col gap-1 sm:mb-4 md:mb-0">
            <p className="text-muted-foreground text-xs sm:text-sm">
              {t("2026_moneko_all_rights_reserved")}
            </p>
            <a
              href="https://logo.dev"
              target="_blank"
              rel="noopener"
              className="text-muted-foreground hover:text-primary touch-manipulation text-xs transition-colors sm:text-sm"
            >
              {t("logos_provided_by_logo_dev")}
            </a>
            <a
              href="https://launchbuff.com/products/moneko-t4wtq7"
              target="_blank"
              rel="noopener noreferrer"
              title={t("featured_on_launchbuff")}
              className="mt-3 inline-block touch-manipulation"
            >
              <img
                src="https://launchbuff.com/badge-featured-light.svg"
                alt={t("featured_on_launchbuff")}
                width="256"
                height="80"
                loading="lazy"
                className="h-10 w-auto dark:hidden"
              />
              <img
                src="https://launchbuff.com/badge-featured-dark.svg"
                alt={t("featured_on_launchbuff")}
                width="256"
                height="80"
                loading="lazy"
                className="hidden h-10 w-auto dark:block"
              />
            </a>
          </div>

          <LanguageSwitcher />

          {/* Social Icons */}
          <div className="flex space-x-4 sm:space-x-6">
            <a
              href="https://www.facebook.com/monekoai/"
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t("moneko_on_facebook")}
              className="text-muted-foreground hover:text-primary touch-manipulation transition-colors active:scale-95"
            >
              <FontAwesomeIcon
                icon={faFacebook}
                className="h-4 w-4 sm:h-5 sm:w-5"
              />
            </a>
            <a
              href="https://x.com/moneko_ai"
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t("moneko_on_x")}
              className="text-muted-foreground hover:text-primary touch-manipulation transition-colors active:scale-95"
            >
              <FontAwesomeIcon icon={faX} className="h-4 w-4 sm:h-5 sm:w-5" />
            </a>
            <a
              href="https://www.instagram.com/moneko_ai"
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t("moneko_on_instagram")}
              className="text-muted-foreground hover:text-primary touch-manipulation transition-colors active:scale-95"
            >
              <FontAwesomeIcon
                icon={faInstagram}
                className="h-4 w-4 sm:h-5 sm:w-5"
              />
            </a>
          </div>
        </div>
        <LanguageLinks className="mt-6 justify-center" />
      </div>
    </footer>
  );
};
