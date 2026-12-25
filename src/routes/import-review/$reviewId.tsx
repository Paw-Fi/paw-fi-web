import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { supabase } from "@/lib/supabase";
import { Button } from "@/components/ui/button";
import { formatReviewDate } from "@/lib/import-review-date";
import { cn } from "@/lib/utils";
import { AlertCircle, ArrowRight, Check, FileText, X } from "lucide-react";
import { getLocaleInfo } from "@/i18n/locales";
import { useLocale, useT } from "@/i18n/react";

export const Route = createFileRoute("/import-review/$reviewId")({
  component: ImportReviewPage,
});

interface ReviewChoice {
  id: string;
  label: string;
  evidence: string;
}
interface ReviewIssue {
  field: string;
  choices: ReviewChoice[];
}
interface ReviewItem {
  id: string;
  summary: string;
  issues: ReviewIssue[];
  transaction: ReviewTransaction;
  saveStatus?: string;
  transactionId?: string;
}
interface ReviewTransaction {
  type?: "expense" | "income";
  amount?: number;
  currency?: string;
  date?: string;
  merchant?: string;
  description?: string;
  category?: string;
}
interface ReviewSourceFile {
  name: string;
  status: "processed" | "failed" | "unknown";
  transactionCount: number;
}
interface ReviewSource {
  senderEmail?: string;
  subjectLine?: string;
  receivedAt?: string;
  files: ReviewSourceFile[];
}
interface ReviewDestination {
  id: string;
  kind: "personal" | "space";
  name: string | null;
}
interface Review {
  status: string;
  version: number;
  expiresAt?: string;
  source: ReviewSource;
  items: ReviewItem[];
  /** "choose_destination" while the import's Space is no longer available. */
  actionRequired?: string;
  destinations?: ReviewDestination[];
}

const REVIEW_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MOBILE_USER_AGENT_PATTERN = /Android|iPhone|iPad|iPod/i;
const attemptedAppLaunches = new Set<string>();

function attemptMobileAppLaunch(reviewId: string, secret: string) {
  const isMobile =
    MOBILE_USER_AGENT_PATTERN.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!isMobile) return;

  const launchKey = `moneko:import-review:app-launch:${reviewId}`;
  if (attemptedAppLaunches.has(launchKey)) return;
  try {
    if (window.sessionStorage.getItem(launchKey) === "1") return;
    window.sessionStorage.setItem(launchKey, "1");
  } catch {
    // The in-memory guard still prevents another attempt during this page load.
  }
  attemptedAppLaunches.add(launchKey);
  openMobileApp(reviewId, secret);
}

function openMobileApp(reviewId: string, secret: string) {
  window.location.href = `moneko://import-review/${reviewId}#${secret}`;
}

function openDesktopApp(reviewId: string, secret: string) {
  window.location.href = `moneko://import-review/${reviewId}#${secret}`;
}

/** The server answers 404 for a link that is wrong or has run out. Any other
 * failure (no connection, a server error) says nothing about the link. */
function isDeadLink(error: { context?: { status?: number } } | null) {
  return error?.context?.status === 404;
}

function ImportReviewPage() {
  const t = useT("import-review_reviewId");
  const tCommon = useT("common");
  const { reviewId } = Route.useParams();
  const [review, setReview] = useState<Review | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [destinationId, setDestinationId] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [hasLoadedToken, setHasLoadedToken] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [isLinkDead, setIsLinkDead] = useState(false);
  const isActiveRef = useRef(true);
  const activeReviewIdRef = useRef(reviewId);
  const pollTimeoutRef = useRef<number | null>(null);

  const isCurrentReview = () =>
    isActiveRef.current && activeReviewIdRef.current === reviewId;

  useEffect(() => {
    isActiveRef.current = true;
    activeReviewIdRef.current = reviewId;
    setReview(null);
    setToken(null);
    setSelections({});
    setDestinationId(null);
    setIsSubmitting(false);
    setRequestError(null);
    setIsLinkDead(false);
    const cleanup = () => {
      isActiveRef.current = false;
      if (pollTimeoutRef.current != null) {
        window.clearTimeout(pollTimeoutRef.current);
      }
    };
    const storageKey = `moneko:import-review:${reviewId}`;
    const fragmentSecret = window.location.hash.slice(1);
    window.history.replaceState(null, "", window.location.pathname);
    let storedSecret: string | null = null;
    try {
      storedSecret = window.sessionStorage.getItem(storageKey);
    } catch {
      storedSecret = null;
    }
    const secret = REVIEW_TOKEN_PATTERN.test(fragmentSecret)
      ? fragmentSecret
      : storedSecret;
    setHasLoadedToken(true);
    if (!secret || !REVIEW_TOKEN_PATTERN.test(secret)) return cleanup;
    try {
      window.sessionStorage.setItem(storageKey, secret);
    } catch {
      // The active page keeps the bearer only in memory when storage is blocked.
    }
    setToken(secret);
    attemptMobileAppLaunch(reviewId, secret);
    void inspect(secret);
    return cleanup;
  }, [reviewId]);

  async function inspect(secret: string) {
    if (!isCurrentReview()) return;
    setRequestError(null);
    const { data, error } = await supabase.functions.invoke(
      "email-import-review-inspect",
      {
        body: { reviewId, token: secret },
      },
    );
    if (!isCurrentReview()) return;
    if (error || !data) {
      setIsSubmitting(false);
      setIsLinkDead(isDeadLink(error));
      setRequestError(
        isDeadLink(error)
          ? t("this_review_link_is_unavailable_or_has")
          : t("check_your_connection_and_try_again"),
      );
      return;
    }
    if (data.status === "processing") {
      setIsSubmitting(true);
      pollTimeoutRef.current = window.setTimeout(
        () => void inspect(secret),
        1500,
      );
      return;
    }
    setIsSubmitting(false);
    if (data.status !== "pending") {
      try {
        window.sessionStorage.removeItem(`moneko:import-review:${reviewId}`);
      } catch {
        // The bearer may only exist in memory when storage is blocked.
      }
    }
    setReview(data as Review);
  }

  async function submit() {
    if (!token || !review || isSubmitting) return;
    setIsSubmitting(true);
    setRequestError(null);
    let shouldKeepSubmitting = false;
    try {
      const { data, error } = await supabase.functions.invoke(
        "email-import-review-submit",
        {
          body: {
            reviewId,
            token,
            version: review.version,
            ...(destinationId ? { destinationId } : {}),
            decisions: review.items.map((item) => ({
              itemId: item.id,
              ...(selections[`${item.id}:decline`] === "decline"
                ? { decline: true }
                : {
                    optionIds: item.issues
                      .map((issue) => selections[`${item.id}:${issue.field}`])
                      .filter(Boolean),
                  }),
            })),
          },
        },
      );
      if (!isCurrentReview()) return;
      if (error || !data) {
        setRequestError(
          isDeadLink(error)
            ? t("this_review_link_is_unavailable_or_has")
            : t("we_could_not_confirm_this_import_your"),
        );
        return;
      }
      if (data.status === "processing") {
        shouldKeepSubmitting = true;
        await inspect(token);
      } else {
        if (data.status !== "pending") {
          try {
            window.sessionStorage.removeItem(
              `moneko:import-review:${reviewId}`,
            );
          } catch {
            // The bearer may only exist in memory when storage is blocked.
          }
        }
        setReview(data as Review);
      }
    } finally {
      if (isCurrentReview() && !shouldKeepSubmitting) setIsSubmitting(false);
    }
  }

  if (!hasLoadedToken || (token && !review && !requestError)) {
    return (
      <ReviewShell>
        <div className="animate-pulse">
          <div className="mt-8 mb-16 md:mb-24">
            <div className="mb-6 h-12 w-64 rounded-xl bg-slate-100 dark:bg-slate-900" />
            <div className="h-6 w-96 max-w-full rounded-lg bg-slate-50 dark:bg-slate-900/50" />
          </div>

          <div className="mb-20 grid grid-cols-1 gap-8 border-y border-slate-100 py-8 md:grid-cols-3 dark:border-slate-800/60">
            <div className="h-12 w-full rounded-lg bg-slate-50 dark:bg-slate-900" />
            <div className="h-12 w-full rounded-lg bg-slate-50 dark:bg-slate-900" />
            <div className="h-12 w-full rounded-lg bg-slate-50 dark:bg-slate-900" />
          </div>

          <div className="space-y-24">
            {[1, 2].map((i) => (
              <div
                key={i}
                className="grid grid-cols-1 gap-12 border-b border-slate-100 pb-24 lg:grid-cols-12 lg:gap-8 dark:border-slate-800/60"
              >
                <div className="lg:col-span-5">
                  <div className="mb-6 h-8 w-48 rounded-lg bg-slate-100 dark:bg-slate-900" />
                  <div className="h-4 w-32 rounded-lg bg-slate-50 dark:bg-slate-900/50" />
                </div>
                <div className="lg:col-span-7">
                  <div className="mb-4 h-24 w-full rounded-[2rem] bg-slate-50 dark:bg-slate-900" />
                  <div className="h-24 w-full rounded-[2rem] bg-slate-50 dark:bg-slate-900" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </ReviewShell>
    );
  }

  // Once the review is shown it stays, with the choices made in it; a later
  // failure is shown below them.
  if (!token || (requestError && !review)) {
    return (
      <ReviewShell>
        <div className="flex min-h-[60vh] flex-col items-center justify-center text-center">
          <div className="mb-8 flex h-24 w-24 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-900">
            <AlertCircle className="h-10 w-10 text-slate-500" strokeWidth={2} />
          </div>
          <h1 className="mb-4 text-4xl font-medium tracking-tight text-slate-900 dark:text-slate-50">
            {!requestError
              ? t("invalid_link")
              : isLinkDead
                ? t("link_unavailable")
                : t("could_not_load_this_import")}
          </h1>
          <p className="max-w-md text-lg leading-relaxed text-slate-500 dark:text-slate-400">
            {requestError ??
              t("this_secure_link_is_invalid_or_has")}
          </p>
          {token && !isLinkDead && (
            <Button
              size="lg"
              className="mt-8 rounded-full px-8 py-6 text-base font-medium"
              onClick={() => void inspect(token)}
            >
              {tCommon("try_again")}
            </Button>
          )}
        </div>
      </ReviewShell>
    );
  }

  if (!review) return null;

  if (review.status !== "pending") {
    return (
      <ReviewResult
        review={review}
        onOpenApp={() => openMobileApp(reviewId, token)}
        onOpenDesktop={() => openDesktopApp(reviewId, token)}
      />
    );
  }

  const destinations =
    review.actionRequired === "choose_destination"
      ? (review.destinations ?? [])
      : [];
  // A review whose Space is no longer available saves only after the user
  // picks another destination, unless every transaction is discarded.
  const needsDestination =
    destinations.length > 0 &&
    review.items.some(
      (item) =>
        !isFinalItem(item) &&
        selections[`${item.id}:decline`] !== "decline",
    );
  const complete =
    review.items.every(
      (item) =>
        isFinalItem(item) ||
        selections[`${item.id}:decline`] === "decline" ||
        item.issues.every((issue) => selections[`${item.id}:${issue.field}`]),
    ) &&
    (!needsDestination ||
      destinations.some((destination) => destination.id === destinationId));

  return (
    <ReviewShell>
      <div className="mt-8 mb-16 md:mb-24">
        <h1 className="text-4xl font-medium tracking-tight text-slate-900 md:text-5xl dark:text-slate-50">
          {t("review_required")}
        </h1>
        <p className="mt-4 max-w-xl text-lg leading-relaxed text-slate-500 dark:text-slate-400">
          {t("we_need_a_few_clarifications_before_we")}
        </p>
      </div>

      <ReviewSourceCard source={review.source} />

      {destinations.length > 0 && (
        <fieldset className="mb-16 rounded-2xl bg-amber-50/60 p-6 dark:bg-amber-500/10">
          <legend className="sr-only">{t("choose_where_to_save")}</legend>
          <h2 className="text-lg font-medium text-slate-900 dark:text-white">
            {t("choose_where_to_save")}
          </h2>
          <p className="mt-2 mb-6 text-base leading-relaxed text-slate-600 dark:text-slate-300">
            {t("the_space_this_import_was_for_is")}
          </p>
          <div className="flex flex-col gap-3">
            {destinations.map((destination) => {
              const isSelected = destinationId === destination.id;
              return (
                <label
                  key={destination.id}
                  className={cn(
                    "flex cursor-pointer items-center justify-between rounded-2xl p-5 transition-all duration-200",
                    isSelected
                      ? "bg-slate-900 dark:bg-slate-100"
                      : "bg-white hover:bg-slate-100 dark:bg-slate-900 dark:hover:bg-slate-800",
                  )}
                >
                  <input
                    type="radio"
                    className="peer sr-only"
                    name="destination"
                    checked={isSelected}
                    onChange={() => setDestinationId(destination.id)}
                  />
                  <span
                    className={cn(
                      "text-base font-medium",
                      isSelected
                        ? "text-white dark:text-slate-900"
                        : "text-slate-900 dark:text-slate-100",
                    )}
                  >
                    {destination.kind === "personal"
                      ? t("personal")
                      : (destination.name ?? t("space"))}
                  </span>
                  {isSelected ? (
                    <Check
                      className="h-5 w-5 text-white dark:text-slate-900"
                      strokeWidth={3}
                    />
                  ) : (
                    <div className="h-5 w-5 rounded-full border border-slate-300 dark:border-slate-700" />
                  )}
                </label>
              );
            })}
          </div>
        </fieldset>
      )}

      <div className="flex flex-col gap-24">
        {review.items.map((item, index) => {
          const isDeclined = selections[`${item.id}:decline`] === "decline";

          return (
            <section
              key={item.id}
              className={cn(
                "relative transition-all duration-500",
                index !== review.items.length - 1 &&
                  "border-b border-slate-100 pb-24 dark:border-slate-800/60",
              )}
            >
              <div className="grid grid-cols-1 gap-12 lg:grid-cols-12 lg:gap-8">
                <div
                  className={cn(
                    "transition-opacity duration-300 lg:col-span-5",
                    isDeclined && "opacity-40 grayscale",
                  )}
                >
                  <h2 className="mb-6 text-lg font-medium text-slate-900 dark:text-white">
                    {item.summary}
                  </h2>
                  <TransactionContextCard transaction={item.transaction} />
                </div>

                <div className="lg:col-span-7">
                  {isFinalItem(item) ? (
                    <p className="flex items-center gap-3 text-base font-medium text-slate-700 dark:text-slate-200">
                      {isSavedItem(item) ? (
                        <Check className="h-5 w-5" strokeWidth={3} />
                      ) : (
                        <AlertCircle className="h-5 w-5" />
                      )}
                      {t(finalItemLabel(item.saveStatus))}
                    </p>
                  ) : (
                  <div className="flex flex-col gap-10">
                    {item.issues.map((issue) => (
                      <div key={issue.field}>
                        <h4 className="mb-4 text-xs font-semibold tracking-widest text-slate-400 uppercase dark:text-slate-500">
                          {{
                            amount: t("confirm_amount"),
                            currency: t("confirm_currency"),
                            type: t("confirm_type"),
                            date: t("confirm_date"),
                          }[issue.field] ??
                            t("confirm", { field: issue.field })}
                        </h4>
                        <div className="flex flex-col gap-3">
                          {issue.choices.map((choice) => {
                            const isSelected =
                              selections[`${item.id}:${issue.field}`] ===
                              choice.id;

                            return (
                              <label
                                key={choice.id}
                                className={cn(
                                  "group relative flex cursor-pointer items-start justify-between rounded-2xl p-5 transition-all duration-200",
                                  isSelected && !isDeclined
                                    ? "bg-slate-900 dark:bg-slate-100"
                                    : "bg-slate-50 hover:bg-slate-100 dark:bg-slate-900 dark:hover:bg-slate-800",
                                  isDeclined && "opacity-40 grayscale",
                                )}
                              >
                                <input
                                  type="radio"
                                  className="peer sr-only"
                                  name={`${item.id}:${issue.field}`}
                                  checked={isSelected && !isDeclined}
                                  onChange={() =>
                                    setSelections((current) => ({
                                      ...current,
                                      [`${item.id}:decline`]: "",
                                      [`${item.id}:${issue.field}`]: choice.id,
                                    }))
                                  }
                                />
                                <div className="flex-1 pr-6">
                                  <div
                                    className={cn(
                                      "text-base font-medium transition-colors",
                                      isSelected && !isDeclined
                                        ? "text-white dark:text-slate-900"
                                        : "text-slate-900 dark:text-slate-100",
                                    )}
                                  >
                                    {choice.label}
                                  </div>
                                  {choice.evidence && (
                                    <div
                                      className={cn(
                                        "mt-1.5 text-sm leading-relaxed transition-colors",
                                        isSelected && !isDeclined
                                          ? "text-slate-300 dark:text-slate-600"
                                          : "text-slate-500 dark:text-slate-400",
                                      )}
                                    >
                                      {choice.evidence}
                                    </div>
                                  )}
                                </div>
                                <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center">
                                  {isSelected && !isDeclined ? (
                                    <Check
                                      className="h-5 w-5 text-white dark:text-slate-900"
                                      strokeWidth={3}
                                    />
                                  ) : (
                                    <div className="h-5 w-5 rounded-full border border-slate-300 transition-colors group-hover:border-slate-400 dark:border-slate-700 dark:group-hover:border-slate-500" />
                                  )}
                                </div>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    ))}

                    <div className="pt-2">
                      <label
                        className={cn(
                          "group inline-flex cursor-pointer items-center gap-3 transition-colors",
                          isDeclined
                            ? "text-rose-600 dark:text-rose-400"
                            : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200",
                        )}
                      >
                        <input
                          type="radio"
                          className="peer sr-only"
                          name={`${item.id}:decline`}
                          checked={isDeclined}
                          onChange={() =>
                            setSelections((current) => ({
                              ...current,
                              [`${item.id}:decline`]: "decline",
                            }))
                          }
                        />
                        <div
                          className={cn(
                            "flex h-8 w-8 items-center justify-center rounded-full transition-colors",
                            isDeclined
                              ? "bg-rose-100 dark:bg-rose-900/30"
                              : "bg-slate-100 group-hover:bg-slate-200 dark:bg-slate-800 dark:group-hover:bg-slate-700",
                          )}
                        >
                          <X className="h-4 w-4" strokeWidth={2.5} />
                        </div>
                        <span className="text-sm font-medium">
                          {t("discard_this_transaction")}
                        </span>
                      </label>
                    </div>
                  </div>
                  )}
                </div>
              </div>
            </section>
          );
        })}
      </div>

      {requestError && (
        <div className="mt-12 flex items-start gap-4 rounded-2xl bg-rose-50/50 p-6 dark:bg-rose-500/10">
          <AlertCircle className="mt-0.5 h-6 w-6 shrink-0 text-rose-600 dark:text-rose-400" />
          <p
            className="text-base leading-relaxed font-medium text-rose-800 dark:text-rose-300"
            role="alert"
          >
            {requestError}
          </p>
        </div>
      )}

      <div className="pointer-events-none sticky bottom-8 z-10 mt-16 flex justify-end">
        <div className="pointer-events-auto">
          <Button
            size="lg"
            className={cn(
              "rounded-full px-8 py-6 text-base font-medium shadow-xl shadow-slate-200/50 transition-all duration-300 dark:shadow-none",
              isSubmitting && "cursor-wait opacity-80",
              !complete && "opacity-50",
            )}
            disabled={!complete || isSubmitting}
            onClick={submit}
          >
            {isSubmitting ? t("importing") : t("complete_import")}
            {!isSubmitting && <ArrowRight className="ml-2 h-5 w-5" />}
          </Button>
          {!MOBILE_USER_AGENT_PATTERN.test(navigator.userAgent) && (
            <Button
              type="button"
              variant="outline"
              className="rounded-full px-8"
              disabled={isSubmitting}
              onClick={() => openDesktopApp(reviewId, token)}
            >
              {t("open_in_moneko_desktop")}
            </Button>
          )}
        </div>
      </div>
    </ReviewShell>
  );
}

/** Already saved, skipped or refused: the reviewer can no longer change it. */
function isFinalItem(item: ReviewItem) {
  return ["saved", "duplicate", "declined", "failed"].includes(
    item.saveStatus ?? "pending",
  );
}

function isSavedItem(item: ReviewItem) {
  return item.saveStatus === "saved" || item.saveStatus === "duplicate";
}

function finalItemLabel(status: string | undefined) {
  if (status === "saved" || status === "duplicate") return "already_saved";
  if (status === "declined") return "discarded";
  return "could_not_be_saved";
}

function ReviewResult({
  review,
  onOpenApp,
  onOpenDesktop,
}: {
  review: Review;
  onOpenApp: () => void;
  onOpenDesktop: () => void;
}) {
  const t = useT("import-review_reviewId");
  const isCompleted = review.status === "completed";
  const isExpired = review.status === "expired";
  const title = isCompleted
    ? t("import_completed")
    : review.status === "declined"
      ? t("import_declined")
      : isExpired
        ? t("link_expired")
        : t("import_failed");

  return (
    <ReviewShell>
      <div className="flex flex-col items-center py-4 text-center md:py-8">
        <div
          className={cn(
            "mb-6 flex size-12 items-center justify-center rounded-full",
            isCompleted
              ? "bg-slate-900 dark:bg-slate-100"
              : "bg-slate-100 dark:bg-slate-900",
          )}
        >
          {isCompleted ? (
            <Check
              className="size-5 text-white dark:text-slate-900"
              strokeWidth={3}
            />
          ) : (
            <AlertCircle className="size-5 text-slate-500" strokeWidth={2} />
          )}
        </div>
        <h1 className="mb-6 text-4xl font-medium tracking-tight text-slate-900 md:text-5xl dark:text-slate-50">
          {title}
        </h1>
        <p className="mx-auto max-w-md text-lg leading-relaxed text-slate-500">
          {t(resultCopy(review.status))}
        </p>

        {isCompleted && (
          <div className="mt-12 flex flex-wrap justify-center gap-3">
            <Button
              size="lg"
              className="rounded-full px-8 py-6 text-base font-medium"
              onClick={onOpenApp}
            >
              {t("open_moneko")}
              <ArrowRight className="ml-2 h-5 w-5" />
            </Button>
            {!MOBILE_USER_AGENT_PATTERN.test(navigator.userAgent) && (
              <Button
                size="lg"
                variant="outline"
                className="rounded-full px-8 py-6 text-base font-medium"
                onClick={onOpenDesktop}
              >
                {t("open_in_moneko_desktop")}
                <ArrowRight className="ml-2 h-5 w-5" />
              </Button>
            )}
          </div>
        )}
      </div>

      <ReviewSourceCard source={review.source} />

      {review.items.length > 0 && (
        <div className="mt-20">
          <h2 className="mb-8 text-xl font-medium tracking-tight text-slate-900 dark:text-white">
            {t("import_summary")}
          </h2>
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            {review.items.map((item) => (
              <div
                key={item.id}
                className="flex flex-col justify-between rounded-[2rem] bg-slate-50 p-8 dark:bg-slate-900/50"
              >
                <TransactionContextCard transaction={item.transaction} />
                <div className="mt-10 flex items-center gap-3 text-sm font-medium">
                  {item.saveStatus === "saved" ? (
                    <>
                      <div className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
                      <span className="text-slate-900 dark:text-slate-100">
                        {t("logged_successfully")}
                      </span>
                    </>
                  ) : (
                    <>
                      <div className="h-2.5 w-2.5 rounded-full bg-slate-400" />
                      <span className="text-slate-500 dark:text-slate-400">
                        {t(resultItemLabel(item.saveStatus))}
                      </span>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </ReviewShell>
  );
}

function ReviewSourceCard({ source }: { source: ReviewSource }) {
  const t = useT("import-review_reviewId");
  const intl = getLocaleInfo(useLocale()).intl;
  const hasDetails =
    source?.senderEmail ||
    source?.subjectLine ||
    source?.receivedAt ||
    source?.files?.length;
  if (!hasDetails) return null;

  return (
    <div className="mb-20 grid grid-cols-1 gap-8 border-y border-slate-100 py-8 md:grid-cols-3 dark:border-slate-800/60">
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-semibold tracking-widest text-slate-400 uppercase">
          {t("source")}
        </span>
        <span className="text-base text-slate-900 dark:text-slate-100">
          {source.senderEmail || t("unknown_sender")}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-semibold tracking-widest text-slate-400 uppercase">
          {t("date")}
        </span>
        <span className="text-base text-slate-900 dark:text-slate-100">
          {source.receivedAt ? formatReviewDate(source.receivedAt, intl) : t("unknown")}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-semibold tracking-widest text-slate-400 uppercase">
          {t("documents")}
        </span>
        <div className="mt-1 flex flex-col gap-2">
          {source.files?.map((file) => (
            <div key={file.name} className="flex items-center gap-2">
              <FileText className="h-4 w-4 shrink-0 text-slate-400" />
              <span className="truncate text-sm text-slate-700 dark:text-slate-300">
                {file.name}
                {file.status === "failed" && ` (${t("not_imported")})`}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function TransactionContextCard({
  transaction,
}: {
  transaction: ReviewTransaction;
}) {
  const t = useT("import-review_reviewId");
  const intl = getLocaleInfo(useLocale()).intl;
  if (!transaction || Object.keys(transaction).length === 0) return null;
  const title =
    transaction.merchant ||
    transaction.description ||
    t("transaction_awaiting_review");
  const details = [
    transaction.type && titleCase(transaction.type),
    transaction.category && titleCase(transaction.category),
    transaction.date && formatReviewDate(transaction.date, intl),
  ].filter(Boolean) as string[];

  return (
    <div className="flex flex-col">
      <div className="flex items-baseline justify-between gap-4">
        <h3 className="text-2xl font-medium tracking-tight text-slate-900 dark:text-slate-50">
          {title}
        </h3>
        {typeof transaction.amount === "number" && (
          <div className="shrink-0 text-xl font-medium text-slate-900 dark:text-slate-50">
            {formatReviewAmount(transaction.amount, transaction.currency)}
          </div>
        )}
      </div>

      {transaction.description && transaction.description !== title && (
        <p className="mt-3 text-base leading-relaxed text-slate-600 dark:text-slate-400">
          {transaction.description}
        </p>
      )}

      {details.length > 0 && (
        <div className="mt-6 flex flex-wrap gap-x-4 gap-y-2 text-sm text-slate-500 dark:text-slate-500">
          {details.map((detail, i) => (
            <span key={`${detail}-${i}`} className="flex items-center gap-4">
              <span>{detail}</span>
              {i < details.length - 1 && (
                <span className="h-1.5 w-1.5 rounded-full bg-slate-200 dark:bg-slate-700" />
              )}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function ReviewShell({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-white font-sans selection:bg-slate-100 dark:bg-slate-950 dark:selection:bg-slate-800">
      <main className="mx-auto max-w-4xl px-6">{children}</main>
    </div>
  );
}

function resultCopy(status: string) {
  if (status === "completed") {
    return "the_transactions_below_were_securely_added_to";
  }
  if (status === "declined") {
    return "this_transaction_was_discarded_and_will_not";
  }
  if (status === "expired") {
    return "for_your_security_this_review_link_has";
  }
  if (status === "failed") return "this_transaction_could_not_be_imported";
  return "this_review_link_is_currently_unavailable";
}

function resultItemLabel(status?: string) {
  if (status === "duplicate") return "already_logged";
  if (status === "declined") return "not_imported";
  if (status === "failed") return "could_not_log";
  return "processed";
}

function formatReviewAmount(amount: number, currency?: string) {
  return `${currency ?? ""} ${amount.toFixed(2)}`.trim();
}

function titleCase(value: string) {
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}
