"use client";

import { useState, ReactNode, useMemo } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useAuth } from "@/contexts/auth-context";
import { Link, useNavigate } from "@tanstack/react-router";
import { supabase } from "@/lib/supabase";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
} from "@/components/ui/input-otp";
import { REGEXP_ONLY_DIGITS } from "input-otp";
import { GoogleLoginButton } from "@/components/auth/google-login-button";
import { AppleLoginButton } from "@/components/auth/apple-login-button";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faEye,
  faEyeSlash,
  faEnvelope,
  faLock,
  faUser,
  faSpinner,
  faCircleCheck,
  faArrowLeft,
} from "@fortawesome/free-solid-svg-icons";
import { useT } from "@/i18n/react";
import type { Translator } from "@/i18n/store";
import { localizeClientPath } from "@/i18n/client";

const createSignUpSchema = (t: Translator) =>
  z.object({
    fullName: z
      .string()
      .min(1, t("full_name_is_required"))
      .min(2, t("full_name_must_be_at_least_2")),
    email: z
      .string()
      .min(1, t("email_is_required"))
      .email(t("please_enter_a_valid_email_address")),
    password: z
      .string()
      .min(1, t("password_is_required"))
      .min(8, t("password_must_be_at_least_8_characters"))
      .regex(
        /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/,
        t("password_must_contain_at_least_one_uppercase"),
      ),
  });

const createOtpSchema = (t: Translator) =>
  z.object({
    otp: z
      .string()
      .regex(/^\d{6}$/, t("please_enter_the_6_digit_verification_code")),
  });

type SignUpForm = z.infer<ReturnType<typeof createSignUpSchema>>;
type OTPForm = z.infer<ReturnType<typeof createOtpSchema>>;

interface ShadcnSignUpFormProps {
  redirectUrl?: string;
  hideBottomLink?: boolean;
  variant?: "card" | "plain";
  hideHeader?: boolean;
  submitLabel?: string;
  submitClassName?: string;
  children?: ReactNode;
  trial?: boolean;
}

// Helper function to parse redirect URLs with query parameters
const parseRedirectUrl = (url: string | undefined) => {
  if (!url) return { to: "/couple-budgeting" as const };

  // Split by ? to separate path and query string
  const [path, queryString] = url.split("?");

  // If no query string, return simple path navigation
  if (!queryString) return { to: path as any };

  // Parse query string into search params object
  const searchParams: Record<string, any> = {};
  queryString.split("&").forEach((param) => {
    const [key, value] = param.split("=");
    if (key && value) {
      searchParams[key] = decodeURIComponent(value);
    }
  });

  return { to: path as any, search: searchParams as any };
};

export function ShadcnSignUpForm({
  redirectUrl,
  hideBottomLink,
  variant = "card",
  hideHeader = false,
  submitLabel: submitLabelProp,
  submitClassName,
  children,
  trial = false,
}: ShadcnSignUpFormProps) {
  const t = useT("auth");
  const submitLabel = submitLabelProp ?? t("create_account_2");
  const signUpSchema = useMemo(() => createSignUpSchema(t), [t]);
  const otpSchema = useMemo(() => createOtpSchema(t), [t]);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verificationSent, setVerificationSent] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [registeredEmail, setRegisteredEmail] = useState("");
  const [resendCooldown, setResendCooldown] = useState(0);
  const [lastResendTime, setLastResendTime] = useState<number | null>(null);

  const { signUp, isLoading } = useAuth();
  const navigate = useNavigate();

  // Helper function to grant onboarding trial
  const grantOnboardingTrial = async (): Promise<boolean> => {
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      if (!sessionData.session) {
        console.error("[TrialGrant] No session available");
        return false;
      }

      const response = await supabase.functions.invoke("update-subscription", {
        body: { action: "grant_paywall_return_trial" },
      });

      if (response.error) {
        // Check if error is due to existing subscription (not a real error)
        const errorMsg = response.error.message?.toLowerCase() || "";
        if (
          errorMsg.includes("already has active subscription") ||
          errorMsg.includes("already granted")
        ) {
          console.log("[TrialGrant] User already has subscription or trial");
          return true; // Not a failure, just already has access
        }
        console.error("[TrialGrant] Failed to grant trial:", response.error);
        return false;
      }

      console.log("[TrialGrant] Trial granted successfully:", response.data);
      return true;
    } catch (error) {
      console.error("[TrialGrant] Error granting trial:", error);
      return false;
    }
  };

  // Helper function to handle post-registration navigation with trial support
  const handlePostRegistrationNavigation = async () => {
    if (trial) {
      // Grant trial and redirect to download app page
      await grantOnboardingTrial();
      window.location.href = localizeClientPath("/get-started");
      return;
    }

    const redirectParams = parseRedirectUrl(redirectUrl);
    navigate(redirectParams);
  };

  const signUpForm = useForm<SignUpForm>({
    resolver: zodResolver(signUpSchema),
    defaultValues: {
      fullName: "",
      email: "",
      password: "",
    },
  });

  const [otpValue, setOtpValue] = useState("");
  const otpForm = useForm<OTPForm>({
    resolver: zodResolver(otpSchema),
    defaultValues: {
      otp: "",
    },
  });

  const onSignUpSubmit = async (data: SignUpForm) => {
    setError(null);

    try {
      const result = await signUp(
        data.email,
        data.password,
        { full_name: data.fullName },
        redirectUrl,
      );

      if (result.success) {
        // Check if email confirmation is required
        if (result.data?.user?.confirmation_sent_at) {
          setRegisteredEmail(data.email);
          setVerificationSent(true);
        } else {
          // If no confirmation needed, handle post-registration flow
          await handlePostRegistrationNavigation();
        }
      }
    } catch (error: any) {
      console.error("Sign up error:", error);

      // Handle specific Supabase error messages
      let errorMessage = t("an_error_occurred_during_sign_up");

      if (error.message) {
        if (error.message.includes("User already registered")) {
          errorMessage =
            t("an_account_with_this_email_already_exists");
        } else if (error.message.includes("Invalid email")) {
          errorMessage = t("please_enter_a_valid_email_address_2");
        } else if (error.message.includes("Password")) {
          errorMessage = t("password_must_be_at_least_8_characters_2");
        } else if (error.message.includes("rate limit")) {
          errorMessage =
            t("too_many_attempts_please_wait_a_moment");
        } else {
          errorMessage = error.message;
        }
      }

      setError(errorMessage);
    }
  };

  const onOtpSubmit = async (data: OTPForm) => {
    setError(null);
    setIsVerifying(true);

    try {
      const { data: authData, error } = await supabase.auth.verifyOtp({
        email: registeredEmail,
        token: otpValue,
        type: "email",
      });

      if (error) {
        throw error;
      }

      if (authData.session) {
        // Successfully verified and logged in
        await handlePostRegistrationNavigation();
      }
    } catch (error: any) {
      console.error("OTP verification error:", error);

      let errorMessage = t("invalid_verification_code_please_try_again");

      if (error.message) {
        if (error.message.includes("expired")) {
          errorMessage =
            t("verification_code_has_expired_please_request_a");
        } else if (error.message.includes("invalid")) {
          errorMessage =
            t("invalid_verification_code_please_check_and_try");
        } else {
          errorMessage = error.message;
        }
      }

      setError(errorMessage);
    } finally {
      setIsVerifying(false);
    }
  };

  const handleResendVerification = async () => {
    // Check cooldown period (60 seconds between resends)
    const now = Date.now();
    if (lastResendTime && now - lastResendTime < 60000) {
      const remainingSeconds = Math.ceil(
        (60000 - (now - lastResendTime)) / 1000,
      );
      setError(
        t("please_wait_seconds_before_requesting_another", { remainingSeconds }),
      );
      return;
    }

    setError(null);

    try {
      const { error } = await supabase.auth.resend({
        type: "signup",
        email: registeredEmail,
      });

      if (error) {
        throw error;
      }

      // Success - clear the OTP field and update state
      setOtpValue("");
      otpForm.reset();
      setError(null);
      setLastResendTime(Date.now());

      // Start 60-second cooldown timer
      setResendCooldown(60);
      const interval = setInterval(() => {
        setResendCooldown((prev) => {
          if (prev <= 1) {
            clearInterval(interval);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    } catch (error: any) {
      console.error("Resend verification error:", error);

      let errorMessage = t("failed_to_resend_verification_email");

      if (error.message) {
        if (
          error.message.includes("rate limit") ||
          error.message.includes("email_send_rate_limit")
        ) {
          errorMessage =
            t("youve_reached_the_email_limit_please_wait");
        } else if (error.message.includes("Email rate limit exceeded")) {
          errorMessage =
            t("email_service_is_temporarily_rate_limited_please");
        } else {
          errorMessage = error.message;
        }
      }

      setError(errorMessage);
    }
  };

  const handleBackToSignUp = () => {
    setVerificationSent(false);
    setRegisteredEmail("");
    setError(null);
    setOtpValue("");
    otpForm.reset();
  };

  if (verificationSent) {
    // An email that already has an account gets no code, and Supabase answers as
    // if it had sent one. Every address sees this, so it gives nothing away.
    const signInHint = (
      <div className="text-muted-foreground">
        {t.rich("already_have_an_account_sign_in", [<Link
          to="/login"
          search={{ redirect: redirectUrl }}
          className="underline" />])}
      </div>
    );

    return (
      <div className="mx-auto w-full max-w-md">
        {variant === "card" ? (
          <Card className="w-full">
            <CardHeader className="space-y-1 text-center">
              <div className="mb-4 flex justify-center">
                <div className="bg-success-light dark:bg-success/20 rounded-full p-3">
                  <FontAwesomeIcon
                    icon={faCircleCheck}
                    className="text-success h-12 w-12"
                  />
                </div>
              </div>
              <CardTitle className="text-moneko-foreground text-2xl">
                {t("verify_your_email")}
              </CardTitle>
              <CardDescription>
                {t("weve_sent_a_6_digit_verification_code")}{" "}
                <Badge variant="secondary" className="text-xs">
                  {registeredEmail}
                </Badge>
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (otpValue.length === 6) {
                    onOtpSubmit({ otp: otpValue });
                  }
                }}
                className="space-y-4"
              >
                <div className="space-y-2">
                  <label className="text-moneko-foreground block text-center text-sm font-medium">
                    {t("verification_code")}
                  </label>
                  <div className="flex justify-center">
                    <InputOTP
                      maxLength={6}
                      value={otpValue}
                      onChange={(value) => setOtpValue(value)}
                      disabled={isVerifying}
                    >
                      <InputOTPGroup>
                        <InputOTPSlot index={0} />
                        <InputOTPSlot index={1} />
                        <InputOTPSlot index={2} />
                      </InputOTPGroup>
                      <InputOTPSeparator />
                      <InputOTPGroup>
                        <InputOTPSlot index={3} />
                        <InputOTPSlot index={4} />
                        <InputOTPSlot index={5} />
                      </InputOTPGroup>
                    </InputOTP>
                  </div>
                </div>

                {error && (
                  <Alert variant="destructive">
                    <AlertDescription>{error}</AlertDescription>
                  </Alert>
                )}

                <Button
                  type="submit"
                  className="w-full"
                  disabled={isVerifying || otpValue.length !== 6}
                >
                  {isVerifying ? (
                    <>
                      <FontAwesomeIcon
                        icon={faSpinner}
                        className="mr-2 h-4 w-4 animate-spin"
                      />
                      {t("verifying")}
                    </>
                  ) : (
                    t("verify_email")
                  )}
                </Button>
              </form>
              <div className="space-y-4 text-center text-sm">
                <div className="text-muted-foreground">
                  {t("didnt_receive_the_code_check_your_spam")}{" "}
                  <Button
                    variant="link"
                    className="h-auto p-0 font-normal"
                    onClick={handleResendVerification}
                    disabled={isLoading || resendCooldown > 0}
                  >
                    {resendCooldown > 0
                      ? t("resend_in_s_2", { resendCooldown })
                      : t("resend_verification_email")}
                  </Button>
                </div>
                {signInHint}
                <div>
                  <Button
                    type="button"
                    variant="ghost"
                    className="mx-auto"
                    onClick={handleBackToSignUp}
                    disabled={isVerifying}
                  >
                    <FontAwesomeIcon
                      icon={faArrowLeft}
                      className="mr-2 h-4 w-4"
                    />
                    {t("back_to_sign_up")}
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-4">
            {!hideHeader && (
              <div className="space-y-1 text-center">
                <div className="mb-4 flex justify-center">
                  <div className="bg-success-light dark:bg-success/20 rounded-full p-3">
                    <FontAwesomeIcon
                      icon={faCircleCheck}
                      className="text-success h-12 w-12"
                    />
                  </div>
                </div>
                <h2 className="text-moneko-foreground text-2xl font-semibold">
                  {t("verify_your_email")}
                </h2>
                <p className="text-muted-foreground text-sm">
                  {t("weve_sent_a_6_digit_verification_code")}{" "}
                  <Badge
                    variant="secondary"
                    className="ml-1 align-middle text-xs"
                  >
                    {registeredEmail}
                  </Badge>
                </p>
              </div>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (otpValue.length === 6) {
                  onOtpSubmit({ otp: otpValue });
                }
              }}
              className="space-y-4"
            >
              <div className="space-y-2">
                <label className="block text-center text-sm font-medium">
                  {t("verification_code")}
                </label>
                <div className="flex justify-center">
                  <InputOTP
                    maxLength={6}
                    value={otpValue}
                    onChange={(value) => setOtpValue(value)}
                    disabled={isVerifying}
                  >
                    <InputOTPGroup>
                      <InputOTPSlot index={0} />
                      <InputOTPSlot index={1} />
                      <InputOTPSlot index={2} />
                    </InputOTPGroup>
                    <InputOTPSeparator />
                    <InputOTPGroup>
                      <InputOTPSlot index={3} />
                      <InputOTPSlot index={4} />
                      <InputOTPSlot index={5} />
                    </InputOTPGroup>
                  </InputOTP>
                </div>
              </div>

              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              <Button
                type="submit"
                className="w-full"
                disabled={isVerifying || otpValue.length !== 6}
              >
                {isVerifying ? (
                  <>
                    <FontAwesomeIcon
                      icon={faSpinner}
                      className="mr-2 h-4 w-4 animate-spin"
                    />
                    {t("verifying")}
                  </>
                ) : (
                  t("verify_email")
                )}
              </Button>
            </form>
            <div className="space-y-4 text-center text-sm">
              <div className="text-muted-foreground">
                {t("didnt_receive_the_code_check_your_spam")}{" "}
                <Button
                  variant="link"
                  className="h-auto p-0 font-normal"
                  onClick={handleResendVerification}
                  disabled={isLoading || resendCooldown > 0}
                >
                  {resendCooldown > 0
                    ? t("resend_in_s_2", { resendCooldown })
                    : t("resend_verification_email")}
                </Button>
              </div>
              {signInHint}
              <div>
                <Button
                  type="button"
                  variant="ghost"
                  className="mx-auto"
                  onClick={handleBackToSignUp}
                  disabled={isVerifying}
                >
                  <FontAwesomeIcon
                    icon={faArrowLeft}
                    className="mr-2 h-4 w-4"
                  />
                  {t("back_to_sign_up")}
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-md">
      {variant === "card" ? (
        <Card className="w-full">
          {hideHeader ? null : (
            <CardHeader className="space-y-1">
              <CardTitle className="text-moneko-foreground text-center text-2xl">
                {t("create_account")}
              </CardTitle>
              <CardDescription className="text-center">
                {t("enter_your_details_to_create_your_account")}
              </CardDescription>
            </CardHeader>
          )}
          <CardContent className="space-y-4">
            {/* Social sign-in buttons */}
            <GoogleLoginButton redirectUrl={redirectUrl} disabled={isLoading} />
            <AppleLoginButton redirectUrl={redirectUrl} disabled={isLoading} />

            <div className="relative">
              <div className="absolute inset-0 flex items-center">
                <Separator />
              </div>
              <div className="relative flex justify-center text-xs uppercase">
                <span className="bg-moneko-background text-muted-foreground px-2">
                  {t("or_continue_with")}
                </span>
              </div>
            </div>

            <Form {...signUpForm}>
              <form
                onSubmit={signUpForm.handleSubmit(onSignUpSubmit)}
                className="space-y-4"
              >
                <FormField
                  control={signUpForm.control}
                  name="fullName"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t("full_name")}</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <FontAwesomeIcon
                            icon={faUser}
                            className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
                          />
                          <Input
                            placeholder={t("your_full_name")}
                            className="pl-10"
                            type="text"
                            disabled={isLoading}
                            {...field}
                          />
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={signUpForm.control}
                  name="email"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t("email")}</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <FontAwesomeIcon
                            icon={faEnvelope}
                            className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
                          />
                          <Input
                            placeholder="name@example.com"
                            className="pl-10"
                            type="email"
                            autoCapitalize="none"
                            autoComplete="email"
                            autoCorrect="off"
                            disabled={isLoading}
                            {...field}
                          />
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={signUpForm.control}
                  name="password"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t("password")}</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <FontAwesomeIcon
                            icon={faLock}
                            className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
                          />
                          <Input
                            type={showPassword ? "text" : "password"}
                            placeholder={t("create_a_strong_password")}
                            className="pr-10 pl-10"
                            autoComplete="new-password"
                            disabled={isLoading}
                            {...field}
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="absolute top-1/2 right-1 h-8 w-8 -translate-y-1/2 transform"
                            onClick={() => setShowPassword(!showPassword)}
                            disabled={isLoading}
                          >
                            {showPassword ? (
                              <FontAwesomeIcon
                                icon={faEyeSlash}
                                className="h-4 w-4"
                              />
                            ) : (
                              <FontAwesomeIcon
                                icon={faEye}
                                className="h-4 w-4"
                              />
                            )}
                          </Button>
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {children}

                {error && (
                  <Alert variant="destructive">
                    <AlertDescription>{error}</AlertDescription>
                  </Alert>
                )}

                <Button
                  type="submit"
                  className={`w-full ${submitClassName ? submitClassName : ""}`}
                  disabled={isLoading}
                >
                  {isLoading ? (
                    <>
                      <FontAwesomeIcon
                        icon={faSpinner}
                        className="mr-2 h-4 w-4 animate-spin"
                      />
                      {t("creating_account")}
                    </>
                  ) : (
                    submitLabel
                  )}
                </Button>
              </form>
            </Form>

            {!hideBottomLink && (
              <div className="text-muted-foreground text-center text-sm">
                {t.rich("already_have_an_account_sign_in", [<Link
                  to="/login"
                  search={{ redirect: redirectUrl }}
                  className="underline" />])}
              </div>
            )}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {!hideHeader && (
            <div className="space-y-1 text-center">
              <h2 className="text-moneko-foreground text-2xl font-semibold">
                {t("create_account")}
              </h2>
              <p className="text-muted-foreground text-sm">
                {t("enter_your_details_to_create_your_account")}
              </p>
            </div>
          )}

          {/* Social sign-in buttons */}
          <GoogleLoginButton redirectUrl={redirectUrl} disabled={isLoading} />
          <AppleLoginButton redirectUrl={redirectUrl} disabled={isLoading} />

          <div className="relative">
            <div className="absolute inset-0 flex items-center">
              <Separator />
            </div>
            <div className="relative flex justify-center text-xs uppercase">
              <span className="bg-moneko-background text-muted-foreground px-2">
                {t("or_continue_with")}
              </span>
            </div>
          </div>

          <Form {...signUpForm}>
            <form
              onSubmit={signUpForm.handleSubmit(onSignUpSubmit)}
              className="space-y-4"
            >
              <FormField
                control={signUpForm.control}
                name="fullName"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t("full_name")}</FormLabel>
                    <FormControl>
                      <div className="relative">
                        <FontAwesomeIcon
                          icon={faUser}
                          className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
                        />
                        <Input
                          placeholder={t("your_full_name")}
                          className="pl-10"
                          type="text"
                          disabled={isLoading}
                          {...field}
                        />
                      </div>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={signUpForm.control}
                name="email"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t("email")}</FormLabel>
                    <FormControl>
                      <div className="relative">
                        <FontAwesomeIcon
                          icon={faEnvelope}
                          className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
                        />
                        <Input
                          placeholder="name@example.com"
                          className="pl-10"
                          type="email"
                          autoCapitalize="none"
                          autoComplete="email"
                          autoCorrect="off"
                          disabled={isLoading}
                          {...field}
                        />
                      </div>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={signUpForm.control}
                name="password"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t("password")}</FormLabel>
                    <FormControl>
                      <div className="relative">
                        <FontAwesomeIcon
                          icon={faLock}
                          className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
                        />
                        <Input
                          type={showPassword ? "text" : "password"}
                          placeholder={t("create_a_strong_password")}
                          className="pr-10 pl-10"
                          autoComplete="new-password"
                          disabled={isLoading}
                          {...field}
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="absolute top-1/2 right-1 h-8 w-8 -translate-y-1/2 transform"
                          onClick={() => setShowPassword(!showPassword)}
                          disabled={isLoading}
                        >
                          {showPassword ? (
                            <FontAwesomeIcon
                              icon={faEyeSlash}
                              className="h-4 w-4"
                            />
                          ) : (
                            <FontAwesomeIcon icon={faEye} className="h-4 w-4" />
                          )}
                        </Button>
                      </div>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              {children}

              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              <Button
                type="submit"
                className={`w-full ${submitClassName ? submitClassName : ""}`}
                disabled={isLoading}
              >
                {isLoading ? (
                  <>
                    <FontAwesomeIcon
                      icon={faSpinner}
                      className="mr-2 h-4 w-4 animate-spin"
                    />
                    {t("creating_account")}
                  </>
                ) : (
                  submitLabel
                )}
              </Button>
            </form>
          </Form>
          {!hideBottomLink && (
            <div className="text-muted-foreground text-center text-sm">
              {t.rich("already_have_an_account_sign_in", [<Link
                to="/login"
                search={{ redirect: redirectUrl }}
                className="underline" />])}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
