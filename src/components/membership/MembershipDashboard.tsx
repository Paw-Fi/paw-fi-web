import React, { useState } from "react";
import { useAuth } from "@/contexts/auth-context";
import { motion, AnimatePresence } from "framer-motion";
import {
  SubscriptionManagedInStoreError,
  useSubscription,
} from "@/hooks/use-subscription";
import { InvoiceHistory } from "./InvoiceHistory";
import { PaymentMethodManager } from "./PaymentMethodManager";
import { PlanSelector } from "./PlanSelector";
import {
  getPlanLabel,
  getStatusLabel,
  SubscriptionDetails,
} from "./SubscriptionDetails";
import { getLocaleInfo, lowerInSentence } from "@/i18n/locales";
import { useLocale, useT } from "@/i18n/react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Card, CardContent } from "@/components/ui/card";
import { toast } from "react-toastify";
import { supabase } from "@/lib/supabase";
import {
  CancelReasonDialog,
  type CancelReasonSubmission,
} from "./CancelReasonDialog";
import {
  Loader2,
  Crown,
  Calendar,
  RefreshCw,
  ArrowRight,
  AlertCircle,
  CheckCircle2,
  User,
  CreditCard,
} from "lucide-react";

export function MembershipDashboard() {
  const { user } = useAuth();
  const t = useT("membership");
  const locale = useLocale();
  const { intl, dir } = getLocaleInfo(locale);
  const [activeTab, setActiveTab] = useState<
    "overview" | "billing" | "plans" | "history"
  >("overview");
  const [isCancelReasonDialogOpen, setIsCancelReasonDialogOpen] =
    useState(false);
  const {
    subscription,
    features,
    paymentMethod,
    invoices,
    planPrices,
    isLoading,
    error,
    cancelSubscription,
    resumeSubscription,
    changePlan,
    previewPlanChange,
    isPreviewLoading,
    previewData,
    previewError,
    mutationError,
    resetPreview,
    isMutating,
    isActive,
  } = useSubscription(user?.id);

  if (isLoading) {
    return (
      <div className="flex h-[60vh] w-full items-center justify-center px-3">
        <motion.div
          className="text-center"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
        >
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-[var(--question-text-secondary)]" />
          <p className="text-mobile-sm mt-4 font-medium text-[var(--question-text-secondary)] sm:text-sm">
            {t("loading_details")}
          </p>
        </motion.div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-[60vh] w-full items-center justify-center px-4 py-6">
        <motion.div
          className="max-w-md text-center"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
        >
          <AlertCircle className="mx-auto h-8 w-8 text-destructive" />
          <h3 className="text-mobile-base mt-4 font-semibold text-[var(--question-text)] sm:text-lg">
            {t("load_error_title")}
          </h3>
          <p className="text-mobile-sm mt-2 text-[var(--question-text-secondary)] sm:text-sm">
            {t("load_error_description")}
          </p>
        </motion.div>
      </div>
    );
  }

  const getStatusColor = (status: string) => {
    switch (status) {
      case "active":
        return "bg-green-500";
      case "trialing":
        return "bg-blue-500";
      case "canceled":
      case "none":
        return "bg-slate-400";
      default:
        return "bg-amber-500";
    }
  };

  const getStatusBadgeVariant = (status: string) => {
    switch (status) {
      case "active":
        return "default";
      case "trialing":
        return "secondary";
      case "canceled":
      case "none":
        return "outline";
      default:
        return "secondary";
    }
  };
  const isSharedHouseholdAccess = Boolean(subscription?.bound_to_user_id);

  const submitCancelReason = (submission: CancelReasonSubmission) => {
    if (!user?.id) return;

    void supabase
      .from("subscription_cancel_reasons")
      .insert({
        user_id: user.id,
        reason_id: submission.reasonId,
        reason_label: submission.reasonLabel,
        detail_text: submission.detailText,
        provider: "stripe",
      })
      .then(({ error }) => {
        if (error) {
          console.warn(
            "Unable to save subscription cancellation reason:",
            error,
          );
        }
      })
      .catch((error) => {
        console.warn("Unable to save subscription cancellation reason:", error);
      });
  };

  /**
   * A store purchase cannot be managed here; the person is told where. The
   * plan cards report the same failure when they are open: the sentence is
   * the toast's id, so it is on screen once.
   */
  const showManagedInStore = (error: unknown) => {
    if (!(error instanceof SubscriptionManagedInStoreError)) return false;
    toast.error(error.message, { toastId: error.message });
    return true;
  };

  const handleCancelSubscription = async (
    submission: CancelReasonSubmission | null,
  ) => {
    if (submission) submitCancelReason(submission);

    try {
      await cancelSubscription();
      setIsCancelReasonDialogOpen(false);
      const effectiveDate = subscription?.current_period_end
        ? new Date(subscription.current_period_end).toLocaleDateString(intl, {
            year: "numeric",
            month: "long",
            day: "numeric",
          })
        : null;
      toast.success(
        effectiveDate
          ? t("cancel_scheduled_on", {
              plan: subscription?.plan
                ? lowerInSentence(getPlanLabel(subscription.plan, t), locale)
                : t("your_current_plan"),
              date: effectiveDate,
            })
          : t("cancel_scheduled"),
      );
    } catch (error) {
      if (!showManagedInStore(error)) toast.error(t("cancel_failed"));
    }
  };

  const handleResumeSubscription = async () => {
    try {
      await resumeSubscription();
    } catch (error) {
      if (!showManagedInStore(error)) throw error;
    }
  };

  return (
    <motion.div
      className="mx-auto max-w-6xl px-3 py-4 sm:px-6 sm:py-6 md:py-8 lg:px-8"
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5 }}
    >
      {/* Header - Compact Mobile */}
      <div className="mb-6 sm:mb-8">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.1 }}
        >
          <h1 className="text-mobile-lg font-bold tracking-tight text-[var(--lesson-title-text)] sm:text-2xl md:text-3xl lg:text-4xl">
            {t("title")}
          </h1>
          <p className="text-mobile-sm mt-1 leading-6 text-[var(--lesson-content-text)] sm:mt-2 sm:text-base md:text-lg">
            {t("subtitle")}
          </p>
        </motion.div>
      </div>

      {/* Current Plan Overview - Compact Mobile */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.2 }}
        className="mb-6 sm:mb-8"
      >
        <Card className="rounded-xl border-1 border-[var(--question-border)] bg-[var(--section-bg)] shadow-sm sm:rounded-2xl">
          <CardContent className="p-4 sm:p-6 md:p-8">
            <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center sm:gap-4">
              <div className="flex flex-1 items-center gap-3 sm:gap-4">
                <div className="from-primary/80 to-primary flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-gradient-to-br sm:h-12 sm:w-12">
                  {subscription?.plan && subscription.plan !== "free" ? (
                    <Crown className="text-primary-foreground h-5 w-5 sm:h-6 sm:w-6" />
                  ) : (
                    <User className="text-primary-foreground h-5 w-5 sm:h-6 sm:w-6" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                    <h2 className="text-mobile-base text-foreground font-semibold sm:text-lg md:text-xl">
                      {t("plan_title", {
                        plan: getPlanLabel(subscription?.plan || "free", t),
                      })}
                    </h2>
                    <Badge
                      variant={getStatusBadgeVariant(
                        subscription?.status || "none",
                      )}
                      className="flex-shrink-0"
                    >
                      <span
                        className={`me-1.5 h-2 w-2 rounded-full ${getStatusColor(subscription?.status || "none")}`}
                      />
                      {getStatusLabel(subscription?.status || "none", t)}
                    </Badge>
                  </div>
                  <p className="text-mobile-xs text-muted-foreground mt-0.5 sm:mt-1 sm:text-sm">
                    {/* Lifetime Plan: Permanent access, no renewal */}
                    {subscription?.plan === "lifetime" &&
                      subscription?.status === "active" && (
                        <>{t("lifetime_never_expires")}</>
                      )}
                    {/* Recurring Plans: Show renewal info */}
                    {subscription?.plan !== "lifetime" &&
                      subscription?.status === "active" &&
                      !subscription?.cancel_at_period_end &&
                      subscription?.days_until_next_payment !== null && (
                        <>
                          {t("days_until_renewal", {
                            count: subscription.days_until_next_payment,
                          })}
                        </>
                      )}
                    {subscription?.plan !== "lifetime" &&
                      subscription?.status === "active" &&
                      subscription?.cancel_at_period_end &&
                      subscription?.current_period_end && (
                        <>
                          {t("expires_on", {
                            date: new Date(
                              subscription.current_period_end,
                            ).toLocaleDateString(intl),
                          })}
                        </>
                      )}
                    {/* Free/Canceled Plans */}
                    {(!subscription?.status ||
                      subscription?.status === "none" ||
                      subscription?.status === "canceled") &&
                      t("upgrade_for_premium")}
                  </p>
                </div>
              </div>

              <div className="flex w-full flex-wrap gap-2 sm:w-auto">
                {/* Resume button: Only for recurring plans that are canceled at period end */}
                {subscription?.plan !== "lifetime" &&
                  subscription?.status === "active" &&
                  subscription?.cancel_at_period_end && (
                    <Button
                      onClick={handleResumeSubscription}
                      disabled={isMutating}
                      variant="outline"
                      size="sm"
                      className="text-mobile-sm min-h-[44px] flex-1 sm:flex-initial sm:text-sm"
                    >
                      {isMutating ? (
                        <Loader2 className="me-2 h-4 w-4 animate-spin" />
                      ) : (
                        <RefreshCw className="me-2 h-4 w-4" />
                      )}
                      {t("resume")}
                    </Button>
                  )}

                {/* Upgrade button: Only for free/canceled/none status */}
                {(!subscription?.status ||
                  subscription?.status === "none" ||
                  subscription?.status === "canceled") && (
                  <Button
                    onClick={() => setActiveTab("plans")}
                    className="from-primary/90 to-primary hover:from-primary hover:to-primary/90 text-mobile-sm min-h-[44px] flex-1 bg-gradient-to-r !text-white sm:flex-initial sm:text-sm"
                    size="sm"
                  >
                    {t("upgrade_now")}
                    <ArrowRight className="ms-2 h-4 w-4 rtl:-scale-x-100" />
                  </Button>
                )}

                {/* Lifetime badge: Show special badge for Lifetime users */}
                {subscription?.plan === "lifetime" &&
                  subscription?.status === "active" && (
                    <Badge
                      variant="outline"
                      className="flex min-h-[44px] items-center gap-2 border-amber-200 bg-amber-50 px-4 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
                    >
                      <Crown className="h-4 w-4" />
                      {t("lifetime_member")}
                    </Badge>
                  )}
              </div>
            </div>
          </CardContent>
        </Card>
      </motion.div>

      {/* Tabs - Mobile Optimized */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.3 }}
      >
        <Tabs
          dir={dir}
          value={activeTab}
          onValueChange={(value: any) => setActiveTab(value)}
          className="w-full"
        >
          <TabsList className="bg-muted/50 grid h-auto w-full grid-cols-4 rounded-xl p-1">
            <TabsTrigger
              value="overview"
              className="text-mobile-xs min-h-[44px] rounded-lg transition-all sm:text-sm"
            >
              {t("tab_overview")}
            </TabsTrigger>
            <TabsTrigger
              value="billing"
              className="text-mobile-xs min-h-[44px] rounded-lg transition-all sm:text-sm"
            >
              {t("tab_billing")}
            </TabsTrigger>
            <TabsTrigger
              value="plans"
              className="text-mobile-xs min-h-[44px] rounded-lg transition-all sm:text-sm"
            >
              {t("tab_plans")}
            </TabsTrigger>
            <TabsTrigger
              value="history"
              className="text-mobile-xs min-h-[44px] rounded-lg transition-all sm:text-sm"
            >
              {t("tab_history")}
            </TabsTrigger>
          </TabsList>

          <div className="mt-6 sm:mt-8">
            <AnimatePresence mode="wait">
              <TabsContent value="overview" className="space-y-6">
                <motion.div
                  initial={{ opacity: 0, x: -20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 20 }}
                  transition={{ duration: 0.2 }}
                >
                  <SubscriptionDetails
                    subscription={subscription}
                    features={features}
                    onRequestCancellation={() =>
                      setIsCancelReasonDialogOpen(true)
                    }
                    isCanceling={isMutating}
                    isActive={isActive}
                  />
                </motion.div>
              </TabsContent>

              <TabsContent value="billing" className="space-y-6">
                <motion.div
                  initial={{ opacity: 0, x: -20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 20 }}
                  transition={{ duration: 0.2 }}
                >
                  {/* Lifetime Plan: No payment method management (one-time payment) */}
                  {subscription?.plan === "lifetime" &&
                  subscription?.status === "active" ? (
                    <Card className="border-0 shadow-sm">
                      <CardContent className="flex flex-col items-center justify-center py-12">
                        <CheckCircle2 className="mb-4 h-12 w-12 text-green-500 dark:text-green-400" />
                        <p className="text-foreground text-sm font-medium">
                          {t("lifetime_no_billing_title")}
                        </p>
                        <p className="text-muted-foreground/70 mt-1 max-w-md text-center text-sm">
                          {t("lifetime_no_billing_description")}
                        </p>
                      </CardContent>
                    </Card>
                  ) : subscription &&
                    !subscription.bound_to_user_id &&
                    subscription.stripe_customer_id &&
                    user?.id &&
                    subscription.plan !== "lifetime" ? (
                    /* Recurring Plans: Show payment method manager */
                    <PaymentMethodManager
                      paymentMethod={paymentMethod}
                      customerId={subscription.stripe_customer_id}
                      userId={user.id}
                    />
                  ) : (
                    /* Free/No Subscription: Upgrade prompt */
                    <Card className="border-0 shadow-sm">
                      <CardContent className="flex flex-col items-center justify-center py-12">
                        <CreditCard className="text-muted-foreground/50 mb-4 h-12 w-12" />
                        <p className="text-muted-foreground text-sm font-medium">
                          {t("no_active_subscription")}
                        </p>
                        <p className="text-muted-foreground/70 mt-1 text-sm">
                          {t("subscribe_to_manage_payment")}
                        </p>
                      </CardContent>
                    </Card>
                  )}
                </motion.div>
              </TabsContent>

              <TabsContent value="plans" className="space-y-6">
                <motion.div
                  initial={{ opacity: 0, x: -20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 20 }}
                  transition={{ duration: 0.2 }}
                >
                  <PlanSelector
                    currentPlan={subscription?.plan || "free"}
                    currentStatus={subscription?.status || "none"}
                    currentBillingInterval={
                      subscription?.billing_interval || "monthly"
                    }
                    onChangePlan={changePlan}
                    onPreviewPlanChange={previewPlanChange}
                    isLoading={isMutating}
                    isPreviewLoading={isPreviewLoading}
                    previewData={previewData}
                    previewError={previewError}
                    mutationError={mutationError}
                    resetPreview={resetPreview}
                    isSharedHouseholdAccess={isSharedHouseholdAccess}
                    planPrices={planPrices}
                  />
                </motion.div>
              </TabsContent>

              <TabsContent value="history" className="space-y-6">
                <motion.div
                  initial={{ opacity: 0, x: -20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 20 }}
                  transition={{ duration: 0.2 }}
                >
                  {subscription ? (
                    <InvoiceHistory invoices={invoices || []} />
                  ) : (
                    <Card className="border-0 shadow-sm">
                      <CardContent className="flex flex-col items-center justify-center py-12">
                        <Calendar className="text-muted-foreground/50 mb-4 h-12 w-12" />
                        <p className="text-muted-foreground text-sm font-medium">
                          {t("no_billing_history")}
                        </p>
                        <p className="text-muted-foreground/70 mt-1 text-sm">
                          {t("subscribe_to_view_invoices")}
                        </p>
                      </CardContent>
                    </Card>
                  )}
                </motion.div>
              </TabsContent>
            </AnimatePresence>
          </div>
        </Tabs>
      </motion.div>
      <CancelReasonDialog
        open={isCancelReasonDialogOpen}
        onOpenChange={setIsCancelReasonDialogOpen}
        onSubmit={handleCancelSubscription}
        isSubmitting={isMutating}
      />
    </motion.div>
  );
}
