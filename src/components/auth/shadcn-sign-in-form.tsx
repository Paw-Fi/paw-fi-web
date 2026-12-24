"use client";

import { useState, ReactNode, useMemo } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useAuth } from "@/contexts/auth-context";
import { useAvatar } from "@/hooks/use-avatar";
import { useNavigate } from "@tanstack/react-router";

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
import { Separator } from "@/components/ui/separator";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { GoogleLoginButton } from "@/components/auth/google-login-button";
import { AppleLoginButton } from "@/components/auth/apple-login-button";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faEye,
  faEyeSlash,
  faEnvelope,
  faLock,
  faSpinner,
} from "@fortawesome/free-solid-svg-icons";
import { useT } from "@/i18n/react";
import type { Translator } from "@/i18n/store";

const createSignInSchema = (t: Translator) =>
  z.object({
    email: z
      .string()
      .min(1, t("email_is_required"))
      .email(t("please_enter_a_valid_email_address")),
    password: z
      .string()
      .min(1, t("password_is_required"))
      .min(6, t("password_must_be_at_least_6_characters")),
  });

type SignInForm = z.infer<ReturnType<typeof createSignInSchema>>;

interface ShadcnSignInFormProps {
  redirectUrl?: string;
  variant?: "card" | "plain";
  hideHeader?: boolean;
  submitLabel?: string;
  submitClassName?: string;
  children?: ReactNode;
}

// Helper function to parse redirect URLs with query parameters
const parseRedirectUrl = (url: string | undefined) => {
  if (!url) return { to: "/dashboard" as const };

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

export function ShadcnSignInForm({
  redirectUrl,
  variant = "card",
  hideHeader = false,
  submitLabel: submitLabelProp,
  submitClassName,
  children,
}: ShadcnSignInFormProps) {
  const t = useT("auth");
  const submitLabel = submitLabelProp ?? t("sign_in_2");
  const signInSchema = useMemo(() => createSignInSchema(t), [t]);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { signIn, isLoading } = useAuth();
  const { shouldPromptForAvatar } = useAvatar();
  const navigate = useNavigate();

  const form = useForm<SignInForm>({
    resolver: zodResolver(signInSchema),
    defaultValues: {
      email: "",
      password: "",
    },
  });

  const onSubmit = async (data: SignInForm) => {
    setError(null);

    try {
      const result = await signIn(data.email, data.password);
      if (result.success) {
        const redirectParams = parseRedirectUrl(redirectUrl);
        navigate(redirectParams);
      }
    } catch (error: any) {
      setError(error.message || t("invalid_email_or_password"));
    }
  };

  return (
    <div className="mx-auto w-full max-w-md">
      {variant === "card" ? (
        <Card className="w-full">
          {hideHeader ? null : (
            <CardHeader className="space-y-1">
              <CardTitle className="text-moneko-foreground text-center text-2xl">
                {t("sign_in")}
              </CardTitle>
              <CardDescription className="text-center">
                {t("enter_your_email_and_password_to_access")}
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

            <Form {...form}>
              <form
                onSubmit={form.handleSubmit(onSubmit)}
                className="space-y-4"
              >
                <FormField
                  control={form.control}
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
                  control={form.control}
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
                            placeholder={t("enter_your_password")}
                            className="pr-10 pl-10"
                            autoComplete="current-password"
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
                      {t("signing_in")}
                    </>
                  ) : (
                    submitLabel
                  )}
                </Button>
              </form>
            </Form>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {!hideHeader && (
            <div className="space-y-1 text-center">
              <h2 className="text-moneko-foreground text-2xl font-semibold">
                {t("sign_in")}
              </h2>
              <p className="text-muted-foreground text-sm">
                {t("enter_your_email_and_password_to_access")}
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

          <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
              <FormField
                control={form.control}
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
                control={form.control}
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
                          placeholder={t("enter_your_password")}
                          className="pr-10 pl-10"
                          autoComplete="current-password"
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
                    {t("signing_in")}
                  </>
                ) : (
                  submitLabel
                )}
              </Button>
            </form>
          </Form>
        </div>
      )}
    </div>
  );
}
