import { useRouterState } from "@tanstack/react-router";
import { Globe } from "lucide-react";

import { useLocale, useT } from "@/i18n/react";
import {
  isUnlocalizedPath,
  LOCALE_COOKIE,
  LOCALES,
  localizePath,
  type Locale,
} from "@/i18n/locales";
import { publishedLocales } from "@/i18n/store";

function rememberLocale(locale: Locale) {
  document.cookie = `${LOCALE_COOKIE}=${locale}; path=/; max-age=31536000; SameSite=Lax`;
}

function useCurrentPath() {
  return useRouterState({
    select: (state) => {
      const { pathname, searchStr, hash } = state.location;
      // A "//host" address would turn the language links into external ones.
      const local = pathname.startsWith("//") ? "/" : pathname;
      return `${local}${searchStr}${hash ? `#${hash}` : ""}`;
    },
  });
}

/**
 * Changing language reloads the page in that language. `iconOnly` is for the
 * desktop header, which has no room for the language name.
 */
export function LanguageSwitcher({
  className = "",
  iconOnly = false,
}: {
  className?: string;
  iconOnly?: boolean;
}) {
  const locale = useLocale();
  const path = useCurrentPath();
  const t = useT("common");
  // English-only screens have nothing to switch to.
  if (isUnlocalizedPath(path.split(/[?#]/)[0])) return null;

  return (
    <label
      className={`text-muted-foreground hover:text-foreground relative inline-flex items-center gap-1.5 text-sm ${
        iconOnly
          ? "hover:bg-accent focus-within:ring-ring h-9 w-9 justify-center rounded-md focus-within:ring-2"
          : ""
      } ${className}`}
    >
      <Globe aria-hidden="true" className="h-4 w-4 shrink-0" />
      <select
        aria-label={t("language")}
        className={
          iconOnly
            ? "absolute inset-0 cursor-pointer opacity-0"
            : "cursor-pointer bg-transparent py-1 pr-1 outline-none focus-visible:underline"
        }
        value={locale}
        onChange={(event) => {
          const next = event.target.value as Locale;
          rememberLocale(next);
          window.location.assign(localizePath(path, next));
        }}
      >
        {LOCALES.map((option) => (
          <option
            key={option.code}
            value={option.code}
            lang={option.htmlLang}
            className="bg-background text-foreground"
          >
            {option.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Plain links so search engines can reach every translated version. */
export function LanguageLinks({ className = "" }: { className?: string }) {
  const locale = useLocale();
  const path = useCurrentPath();
  const published = publishedLocales();
  const unlocalized = isUnlocalizedPath(path.split(/[?#]/)[0]);
  if (unlocalized || published.length < 2) return null;

  return (
    <ul className={`flex flex-wrap gap-x-4 gap-y-2 text-sm ${className}`}>
      {LOCALES.filter((option) => published.includes(option.code)).map(
        (option) => (
          <li key={option.code}>
            <a
              href={localizePath(path, option.code)}
              hrefLang={option.hreflang}
              lang={option.htmlLang}
              aria-current={option.code === locale ? "true" : undefined}
              className={
                option.code === locale
                  ? "text-foreground font-medium"
                  : "text-muted-foreground hover:text-primary"
              }
              onClick={() => rememberLocale(option.code)}
            >
              {option.name}
            </a>
          </li>
        ),
      )}
    </ul>
  );
}
