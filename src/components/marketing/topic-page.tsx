"use client";

import type { ReactNode } from "react";
import { ArrowRight, Check, ChevronDown } from "lucide-react";

import { HomeHeader } from "@/components/index/header";
import { Footer } from "@/components/homepage/footer";
import { AndroidDownloadButton } from "@/components/ui/android-download-button";
import { AppleDownloadButton } from "@/components/ui/apple-download-button";
import { AppPhone } from "@/components/shared/app-phone";
import { CAPTURE_LINKS } from "@/data/features/links";
import { LocalizedAnchor } from "@/i18n/anchor";
import { useLocalized, useT } from "@/i18n/react";

export interface TopicBlock {
  title: string;
  description: string;
  route?: string;
}

export interface TopicLink {
  name: string;
  summary?: string;
  path: string;
}

export interface TopicFaq {
  question: string;
  answer: string;
}

/** Set for a feature that works on one phone platform only. */
type Store = "ios" | "android";

interface TopicPageProps {
  breadcrumbs: { name: string; path: string }[];
  title: string;
  intro: string;
  /** Short line under the download buttons, such as plan and platforms. */
  note?: string;
  store?: Store;
  /** Replaces the screenshot beside the heading. */
  visual?: ReactNode;
  checks?: string[];
  steps?: TopicBlock[];
  items?: TopicBlock[];
  faq?: TopicFaq[];
  related?: TopicLink[];
  children?: ReactNode;
}

const sectionHeading = "text-foreground text-2xl font-bold sm:text-3xl";

function StoreButtons({
  store,
  className,
}: {
  store?: Store;
  className: string;
}) {
  return (
    <div className={`flex flex-wrap gap-3 ${className}`}>
      {store !== "android" && <AppleDownloadButton />}
      {store !== "ios" && <AndroidDownloadButton className="rounded-xl" />}
    </div>
  );
}

function LinkChips({ links }: { links: TopicLink[] }) {
  return (
    <ul className="mt-6 flex flex-wrap gap-2.5">
      {links.map((link) => (
        <li key={link.path}>
          <LocalizedAnchor
            href={link.path}
            className="border-border bg-card text-foreground hover:border-primary hover:text-primary inline-flex min-h-11 items-center rounded-full border px-4 py-2 text-sm font-medium transition-colors"
          >
            {link.name}
          </LocalizedAnchor>
        </li>
      ))}
    </ul>
  );
}

export function TopicCards({ links }: { links: TopicLink[] }) {
  return (
    <ul className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {links.map((link) => (
        <li key={link.path}>
          <LocalizedAnchor
            href={link.path}
            className="border-border bg-card hover:border-primary group block h-full rounded-2xl border p-5 transition-colors"
          >
            <span className="text-foreground flex items-center justify-between gap-3 font-semibold">
              {link.name}
              <ArrowRight
                className="text-primary h-4 w-4 shrink-0 transition-transform group-hover:translate-x-1 rtl:-scale-x-100"
                aria-hidden="true"
              />
            </span>
            {link.summary && (
              <span className="text-muted-foreground mt-2 block text-sm leading-relaxed">
                {link.summary}
              </span>
            )}
          </LocalizedAnchor>
        </li>
      ))}
    </ul>
  );
}

/** Links every capture method, so each topic page mentions all of them. */
export function CaptureMethods({ current }: { current?: string }) {
  const t = useT("feature-page");
  const links = useLocalized(CAPTURE_LINKS);

  return (
    <section>
      <h2 className={sectionHeading}>{t("capture_heading")}</h2>
      <LinkChips links={links.filter((link) => link.path !== current)} />
    </section>
  );
}

/** One short layout shared by the feature pages and the topic pages. */
export function TopicPage({
  breadcrumbs,
  title,
  intro,
  note,
  store,
  visual,
  checks,
  steps,
  items,
  faq,
  related,
  children,
}: TopicPageProps) {
  const t = useT("feature-page");
  const tc = useT("common");
  const current = breadcrumbs.at(-1)?.path;

  return (
    <div className="bg-background relative min-h-screen">
      <HomeHeader />
      {/* Urdu's Nastaliq script overlaps itself at Latin line heights. */}
      <main className="mx-auto max-w-5xl px-4 pt-24 pb-20 sm:px-6 sm:pt-28 [&:lang(ur)_:is(h1,h2,h3,p,summary)]:leading-[2]">
        <nav aria-label={tc("breadcrumb")} className="mb-8">
          <ol className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm">
            {breadcrumbs.map((crumb, index) => (
              <li key={crumb.path} className="flex items-center gap-2">
                {index > 0 && <span aria-hidden="true">/</span>}
                {index === breadcrumbs.length - 1 ? (
                  <span aria-current="page">{crumb.name}</span>
                ) : (
                  <LocalizedAnchor
                    href={crumb.path}
                    className="hover:text-primary"
                  >
                    {crumb.name}
                  </LocalizedAnchor>
                )}
              </li>
            ))}
          </ol>
        </nav>

        <header className="grid items-center gap-10 lg:grid-cols-[1fr_20rem] lg:gap-16">
          <div>
            <h1 className="text-foreground text-4xl leading-tight font-bold tracking-tight text-balance sm:text-5xl">
              {title}
            </h1>
            <p className="text-muted-foreground mt-5 max-w-xl text-lg leading-relaxed sm:text-xl">
              {intro}
            </p>
            <StoreButtons store={store} className="mt-8" />
            <p className="text-muted-foreground mt-4 text-sm">
              {note ?? t("platforms_all")}
              <span aria-hidden="true"> · </span>
              <LocalizedAnchor
                href="/pricing"
                className="text-primary font-medium whitespace-nowrap hover:underline"
              >
                {t("pricing")}
              </LocalizedAnchor>
            </p>
            {checks && checks.length > 0 && (
              <ul className="mt-8 space-y-2">
                {checks.map((entry) => (
                  <li key={entry} className="text-foreground flex gap-3">
                    <Check
                      className="text-primary mt-1 h-4 w-4 shrink-0"
                      aria-hidden="true"
                    />
                    {entry}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {visual ?? (
            <div className="bg-primary/10 mx-auto flex h-80 w-full max-w-sm justify-center overflow-hidden rounded-3xl pt-8 lg:h-[30rem]">
              <AppPhone
                alt={t("screenshot_alt")}
                className="w-56 shrink-0 self-start lg:w-64"
              />
            </div>
          )}
        </header>

        <div className="mt-20 space-y-20">
          {steps && steps.length > 0 && (
            <section>
              <h2 className={sectionHeading}>{t("how_it_works")}</h2>
              <ol className="mt-8 grid gap-8 sm:grid-cols-3">
                {steps.map((step, index) => (
                  <li key={step.title}>
                    <span className="bg-primary text-primary-foreground flex h-9 w-9 items-center justify-center rounded-full text-sm font-bold">
                      {index + 1}
                    </span>
                    <h3 className="text-foreground mt-4 text-lg font-semibold">
                      {step.title}
                    </h3>
                    <p className="text-muted-foreground mt-1 leading-relaxed">
                      {step.description}
                    </p>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {items && items.length > 0 && (
            <section className="border-border bg-card rounded-3xl border p-6 sm:p-10">
              <h2 className={sectionHeading}>{t("why")}</h2>
              <ul
                className={`mt-8 grid gap-8 ${items.length % 2 === 0 ? "sm:grid-cols-2" : "sm:grid-cols-3"}`}
              >
                {items.map((item) => (
                  <li key={item.title}>
                    <Check
                      className="text-primary h-6 w-6"
                      aria-hidden="true"
                    />
                    <h3 className="text-foreground mt-3 text-lg font-semibold">
                      {item.title}
                    </h3>
                    <p className="text-muted-foreground mt-1 leading-relaxed">
                      {item.description}
                    </p>
                    {item.route && (
                      <LocalizedAnchor
                        href={item.route}
                        className="text-primary mt-2 inline-block text-sm font-medium hover:underline"
                        aria-label={`${t("learn_more")}: ${item.title}`}
                      >
                        {t("learn_more")}
                      </LocalizedAnchor>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {children}

          {/* The hub already lists every feature. */}
          {current !== "/features" && <CaptureMethods current={current} />}

          {faq && faq.length > 0 && (
            <section>
              <h2 className={sectionHeading}>{t("questions")}</h2>
              <div className="border-border divide-border mt-6 divide-y border-y">
                {faq.map((entry) => (
                  // Native disclosure keeps every answer in the server HTML.
                  <details key={entry.question} className="group py-4">
                    <summary className="text-foreground flex cursor-pointer list-none items-center justify-between gap-3 font-semibold">
                      {entry.question}
                      <ChevronDown
                        className="text-muted-foreground h-4 w-4 shrink-0 transition-transform group-open:rotate-180"
                        aria-hidden="true"
                      />
                    </summary>
                    <p className="text-muted-foreground mt-3 leading-relaxed">
                      {entry.answer}
                    </p>
                  </details>
                ))}
              </div>
            </section>
          )}

          {related && related.length > 0 && (
            <section>
              <h2 className={sectionHeading}>{t("related")}</h2>
              <LinkChips links={related} />
            </section>
          )}

          <section className="bg-primary/10 rounded-3xl px-6 py-12 text-center">
            <h2 className={sectionHeading}>{t("cta_heading")}</h2>
            <StoreButtons store={store} className="mt-6 justify-center" />
          </section>
        </div>
      </main>
      <Footer />
    </div>
  );
}
