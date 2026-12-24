import { useEffect, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/contexts/auth-context";
import { CheckCircle2 } from "lucide-react";
import { useT } from "@/i18n/react";

interface ForgotPasswordFormProps {
  initialEmail?: string;
}

export function ForgotPasswordForm({ initialEmail }: ForgotPasswordFormProps) {
  const t = useT("auth");
  const { user } = useAuth();
  const [resetEmail, setResetEmail] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [countdown, setCountdown] = useState(0);

  const resolvedEmail = initialEmail || user?.email || "";

  useEffect(() => {
    if (resolvedEmail && resolvedEmail !== resetEmail) {
      setResetEmail(resolvedEmail);
    }
  }, [resolvedEmail, resetEmail]);

  useEffect(() => {
    if (countdown > 0) {
      const timer = setTimeout(() => setCountdown(countdown - 1), 1000);
      return () => clearTimeout(timer);
    }
  }, [countdown]);

  async function handleSendReset() {
    setResetError(null);
    setResetSent(false);
    setCountdown(0);
    if (!resetEmail) {
      setResetError(t("please_enter_your_email_address"));
      return;
    }
    setIsSending(true);
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(resetEmail, {
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (error) throw error;
      setResetSent(true);
      setCountdown(60);
    } catch (err: any) {
      setResetError(err.message || t("failed_to_send_reset_email"));
    } finally {
      setIsSending(false);
    }
  }

  const canResend = countdown === 0;
  const isDisabled = isSending || resetSent;

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <h2 className="text-moneko-foreground text-lg font-semibold">
          {t("reset_your_password")}
        </h2>
        <p className="text-muted-foreground text-sm">
          {resetSent
            ? t("weve_sent_a_password_reset_link_to")
            : t("enter_your_email_and_we_will_send")}
        </p>
      </div>

      {resetError && (
        <Alert variant="destructive">
          <AlertDescription>{resetError}</AlertDescription>
        </Alert>
      )}

      {resetSent && (
        <div className="flex items-start gap-3 rounded-lg border border-green-200 bg-green-50 p-4 dark:border-green-800 dark:bg-green-950/30">
          <CheckCircle2 className="mt-0.5 h-5 w-5 flex-shrink-0 text-green-600 dark:text-green-400" />
          <div className="flex-1">
            <p className="text-sm font-medium text-green-900 dark:text-green-100">
              {t("reset_link_sent")}
            </p>
            <p className="text-sm text-green-700 dark:text-green-300">
              {t("check_your_inbox_for_the_password_reset")}
            </p>
          </div>
        </div>
      )}

      <div className="space-y-3">
        <label
          htmlFor="resetEmail"
          className="text-moneko-foreground text-sm font-medium"
        >
          {t("email")}
        </label>
        <Input
          id="resetEmail"
          type="email"
          placeholder="you@example.com"
          value={resetEmail}
          onChange={(e) => setResetEmail(e.target.value)}
          autoCapitalize="none"
          autoComplete="email"
          autoCorrect="off"
          disabled={isDisabled}
        />
      </div>

      <div className="flex flex-col items-stretch pt-2">
        {resetSent && (
          <div className="mb-4 flex flex-col items-center gap-2">
            <div className="text-muted-foreground flex items-center gap-2">
              <p className="text-xs">{t("check_your_spam_or_junk_folder")}</p>
            </div>
            {countdown > 0 && (
              <p className="text-muted-foreground text-xs">
                {t.rich("resend_available_in_s", [<span className="font-mono font-semibold" />], { countdown })}
              </p>
            )}
          </div>
        )}
        <Button
          onClick={handleSendReset}
          disabled={isSending || !resetEmail || !canResend}
        >
          {isSending
            ? t("sending")
            : resetSent && !canResend
              ? t("resend_in_s", { countdown })
              : resetSent
                ? t("send_new_link")
                : t("send_reset_link")}
        </Button>
      </div>
    </div>
  );
}
