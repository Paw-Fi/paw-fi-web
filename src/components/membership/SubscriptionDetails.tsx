import React, { useState } from "react";
import { motion } from "framer-motion";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import {
  CheckCircle2,
  XCircle,
  Calendar,
  Clock,
  CreditCard,
  AlertCircle,
  Crown,
  Shield,
  User,
  Loader2,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { planData } from "@/data/pricing-plans";
import { isSystemGrantedFreeTrialUser } from "@/utils/subscription";
import { getLocaleInfo } from "@/i18n/locales";
import { useLocale, useLocalized, useT } from "@/i18n/react";
import type { Translator } from "@/i18n/store";

interface SubscriptionDetailsProps {
  subscription: {
    id: string;
    plan: string;
    status: string;
    current_period_end: string | null; // Null for lifetime plans
    next_payment_date: string | null;
    cancel_at_period_end: boolean;
    stripe_subscription_id: string | null; // Null for lifetime plans (one-time payment)
    stripe_customer_id: string | null;
    bound_to_user_id?: string | null;
    bound_to_household_id?: string | null;
    created_at: string;
    updated_at: string;
    days_until_next_payment: number | null;
    billing_interval?: string | null; // Null for lifetime plans
  } | null;
  features: Array<{
    feature: string;
    included: boolean;
    limit_value: number | null;
  }>;
  onRequestCancellation?: () => void;
  isCanceling?: boolean;
  isActive?: boolean;
}

export function SubscriptionDetails({
  subscription,
  features,
  onRequestCancellation,
  isCanceling = false,
  isActive = false,
}: SubscriptionDetailsProps) {
  const t = useT("membership");
  const { intl } = getLocaleInfo(useLocale());
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  const isSharedHouseholdAccess = Boolean(subscription?.bound_to_user_id);
  const isSystemGrantedTrial = isSystemGrantedFreeTrialUser(subscription);
  const sharedPlanFeatures = useLocalized(
    planData[subscription?.plan as keyof typeof planData]?.features,
  );
  const displayedFeatures = sharedPlanFeatures
    ? sharedPlanFeatures.map((feature) => ({
        feature,
        included: true,
        limit_value: null,
      }))
    : [];

  const getStatusColor = (status: string) => {
    switch (status) {
      case "active":
        return "text-green-600 dark:text-green-400";
      case "trialing":
        return "text-blue-600 dark:text-blue-400";
      case "canceled":
      case "none":
        return "text-muted-foreground";
      default:
        return "text-amber-600 dark:text-amber-400";
    }
  };

  const getStatusIcon = (status: string) => {
    switch (status) {
      case "active":
        return (
          <CheckCircle2 className="h-4 w-4 text-green-500 dark:text-green-400" />
        );
      case "trialing":
        return <Clock className="h-4 w-4 text-blue-500 dark:text-blue-400" />;
      case "canceled":
      case "none":
        return <XCircle className="text-muted-foreground h-4 w-4" />;
      default:
        return (
          <AlertCircle className="h-4 w-4 text-amber-500 dark:text-amber-400" />
        );
    }
  };

  return (
    <div className="space-y-6">
      {/* Subscription Information */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.1 }}
      >
        <Card className="border-0 shadow-sm">
          <CardHeader className="pb-4">
            <CardTitle className="text-foreground flex items-center text-xl">
              <CreditCard className="text-muted-foreground me-3 h-5 w-5" />
              {t("subscription_overview")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {/* Current Plan */}
              <div className="space-y-2">
                <p className="text-muted-foreground text-sm font-medium">
                  {t("current_plan")}
                </p>
                <div className="flex items-center space-x-2">
                  {subscription?.plan &&
                  subscription.plan !== "free" &&
                  !isSystemGrantedTrial ? (
                    <Crown className="text-primary h-4 w-4" />
                  ) : (
                    <User className="text-muted-foreground h-4 w-4" />
                  )}
                  <span className="text-foreground text-lg font-semibold">
                    {getPlanLabel(subscription?.plan || "free", t)}
                  </span>
                </div>
              </div>

              {/* Status */}
              <div className="space-y-2">
                <p className="text-muted-foreground text-sm font-medium">
                  {t("status")}
                </p>
                <div className="flex items-center space-x-2">
                  {getStatusIcon(subscription?.status || "none")}
                  <span
                    className={`font-medium ${getStatusColor(subscription?.status || "none")}`}
                  >
                    {getStatusLabel(subscription?.status || "none", t)}
                  </span>
                </div>
              </div>

              {/* Auto Renewal - Only for recurring plans (not lifetime) */}
              {subscription?.status !== "none" &&
                subscription?.status &&
                subscription?.plan !== "lifetime" && (
                  <div className="space-y-2">
                    <p className="text-muted-foreground text-sm font-medium">
                      {t("auto_renew")}
                    </p>
                    <div className="flex items-center space-x-2">
                      {subscription?.cancel_at_period_end ||
                      isSystemGrantedTrial ? (
                        <>
                          <XCircle className="h-4 w-4 text-red-500 dark:text-red-400" />
                          <span className="text-sm text-red-600 dark:text-red-400">
                            {t("disabled")}
                          </span>
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="h-4 w-4 text-green-500 dark:text-green-400" />
                          <span className="text-sm text-green-600 dark:text-green-400">
                            {t("enabled")}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                )}
            </div>

            {subscription?.status !== "none" && subscription?.status && (
              <>
                <Separator className="my-6" />

                {/* Lifetime Plan: Show special message */}
                {subscription?.plan === "lifetime" ? (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 p-6 dark:border-amber-800 dark:bg-amber-950/20">
                    <div className="flex items-start space-x-3">
                      <Crown className="mt-0.5 h-5 w-5 text-amber-600 dark:text-amber-400" />
                      <div>
                        <h4 className="text-sm font-semibold text-amber-900 dark:text-amber-400">
                          {t("lifetime_access")}
                        </h4>
                        <p className="mt-1 text-sm text-amber-700 dark:text-amber-500">
                          {t("lifetime_access_description", {
                            date: subscription?.created_at
                              ? new Date(
                                  subscription.created_at,
                                ).toLocaleDateString(intl, {
                                  year: "numeric",
                                  month: "long",
                                  day: "numeric",
                                })
                              : t("not_available"),
                          })}
                        </p>
                      </div>
                    </div>
                  </div>
                ) : (
                  /* Recurring Plans: Show billing period details */
                  <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
                    {/* Current Period End */}
                    <div className="space-y-2">
                      <p className="text-muted-foreground text-sm font-medium">
                        {t("current_period_ends")}
                      </p>
                      <div className="flex items-center space-x-2">
                        <Calendar className="text-muted-foreground h-4 w-4" />
                        <span className="text-foreground text-sm">
                          {subscription?.current_period_end
                            ? new Date(
                                subscription.current_period_end,
                              ).toLocaleDateString(intl, {
                                year: "numeric",
                                month: "long",
                                day: "numeric",
                              })
                            : t("not_available")}
                        </span>
                      </div>
                    </div>

                    {/* Next Payment */}
                    {(isSystemGrantedTrial ||
                      subscription?.days_until_next_payment !== null) && (
                      <div className="space-y-2">
                        <p className="text-muted-foreground text-sm font-medium">
                          {t("next_payment")}
                        </p>
                        <div className="flex items-center space-x-2">
                          <Clock className="text-muted-foreground h-4 w-4" />
                          <span className="text-foreground text-sm">
                            {isSystemGrantedTrial
                              ? "-"
                              : subscription.days_until_next_payment === 0
                                ? t("today")
                                : subscription.days_until_next_payment === 1
                                  ? t("tomorrow")
                                  : t("days_left", {
                                      count:
                                        subscription.days_until_next_payment,
                                    })}
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Next Payment Date */}
                    {(isSystemGrantedTrial ||
                      subscription?.next_payment_date) && (
                      <div className="space-y-2">
                        <p className="text-muted-foreground text-sm font-medium">
                          {t("next_payment_date")}
                        </p>
                        <div className="flex items-center space-x-2">
                          <Calendar className="text-muted-foreground h-4 w-4" />
                          <span className="text-foreground text-sm">
                            {isSystemGrantedTrial
                              ? "-"
                              : new Date(
                                  subscription.next_payment_date!,
                                ).toLocaleDateString(intl, {
                                  year: "numeric",
                                  month: "long",
                                  day: "numeric",
                                })}
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Subscription Created */}
                    <div className="space-y-2">
                      <p className="text-muted-foreground text-sm font-medium">
                        {t("subscription_created")}
                      </p>
                      <div className="flex items-center space-x-2">
                        <Calendar className="text-muted-foreground h-4 w-4" />
                        <span className="text-foreground text-sm">
                          {subscription?.created_at
                            ? new Date(
                                subscription.created_at,
                              ).toLocaleDateString(intl, {
                                year: "numeric",
                                month: "long",
                                day: "numeric",
                              })
                            : t("not_available")}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Cancel Subscription Button - Only for direct recurring plans */}
                {isActive &&
                  !isSharedHouseholdAccess &&
                  !isSystemGrantedTrial &&
                  subscription?.plan !== "lifetime" &&
                  !subscription?.cancel_at_period_end && (
                    <>
                      <Separator className="my-6" />
                      <div className="flex items-center justify-between rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-900/20 dark:bg-red-950/10">
                        <div className="flex-1">
                          <h4 className="text-sm font-semibold text-red-900 dark:text-red-400">
                            {t("cancel_subscription")}
                          </h4>
                          <p className="mt-1 text-xs text-red-700 dark:text-red-500">
                            {t("active_until_period_end")}
                          </p>
                        </div>
                        <Button
                          variant="destructive"
                          size="sm"
                          onClick={() => setShowCancelDialog(true)}
                          disabled={isCanceling}
                          className="ms-4"
                        >
                          {isCanceling ? (
                            <>
                              <Loader2 className="me-2 h-4 w-4 animate-spin" />
                              {t("canceling")}
                            </>
                          ) : (
                            t("cancel_plan")
                          )}
                        </Button>
                      </div>
                    </>
                  )}
              </>
            )}
          </CardContent>
        </Card>
      </motion.div>

      {/* Cancel Confirmation Dialog */}
      <AlertDialog open={showCancelDialog} onOpenChange={setShowCancelDialog}>
        <AlertDialogContent>
          <AlertDialogHeader className="sm:text-start">
            <AlertDialogTitle>
              {t("cancel_subscription_question")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {subscription?.current_period_end
                ? t.rich("cancel_confirm_until_date", [<strong />], {
                    date: new Date(
                      subscription.current_period_end,
                    ).toLocaleDateString(intl, {
                      year: "numeric",
                      month: "long",
                      day: "numeric",
                    }),
                  })
                : t.rich("cancel_confirm_until_period_end", [<strong />])}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("keep_subscription")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setShowCancelDialog(false);
                onRequestCancellation?.();
              }}
              disabled={isCanceling || !onRequestCancellation}
              className="bg-red-600 hover:bg-red-700"
            >
              {isCanceling ? t("canceling") : t("confirm_cancel_yes")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Features */}
      {displayedFeatures && displayedFeatures.length > 0 && (
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2 }}
        >
          <Card className="border-0 shadow-sm">
            <CardHeader className="pb-4">
              <CardTitle className="text-foreground flex items-center text-xl">
                <Shield className="text-muted-foreground me-3 h-5 w-5" />
                {t("plan_features")}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {displayedFeatures.map((feature, index) => (
                  <motion.div
                    key={index}
                    initial={{ opacity: 0, x: -10 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: 0.3 + index * 0.05 }}
                    className="bg-muted/30 flex items-center space-x-3 rounded-lg p-3"
                  >
                    {feature.included ? (
                      <CheckCircle2 className="h-4 w-4 text-green-500 dark:text-green-400" />
                    ) : (
                      <XCircle className="text-muted-foreground h-4 w-4" />
                    )}
                    <span
                      className={`text-sm ${
                        feature.included
                          ? "text-foreground"
                          : "text-muted-foreground"
                      }`}
                    >
                      {feature.feature}
                      {feature.limit_value !== null && feature.included && (
                        <span className="text-muted-foreground ms-1 text-xs">
                          {t("up_to_limit", { limit: feature.limit_value })}
                        </span>
                      )}
                    </span>
                  </motion.div>
                ))}
              </div>
            </CardContent>
          </Card>
        </motion.div>
      )}
    </div>
  );
}

/** Display labels only: plan and status ids stay untranslated in logic. */
export function getPlanLabel(plan: string, t: Translator) {
  switch (plan) {
    case "free":
      return t("plan_free");
    case "plus":
      return t("plan_plus");
    case "premium":
      return t("plan_premium");
    case "lifetime":
      return t("plan_lifetime");
    default:
      return capitalizeFirst(plan);
  }
}

export function getStatusLabel(status: string, t: Translator) {
  switch (status) {
    case "active":
      return t("status_active");
    case "trialing":
      return t("status_trialing");
    case "canceled":
      return t("status_canceled");
    case "none":
      return t("status_none");
    case "past_due":
      return t("status_past_due");
    case "incomplete":
      return t("status_incomplete");
    case "incomplete_expired":
      return t("status_incomplete_expired");
    case "unpaid":
      return t("status_unpaid");
    case "paused":
      return t("status_paused");
    default:
      return capitalizeFirst(status);
  }
}

function capitalizeFirst(value: string) {
  return value && value.charAt(0).toUpperCase() + value.slice(1);
}
