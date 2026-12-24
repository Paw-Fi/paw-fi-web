import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { useLocalized, useT } from "@/i18n/react";

type CancelReasonId =
  | "too_expensive"
  | "found_alternative"
  | "not_using_enough"
  | "app_issue"
  | "missing_specific_feature"
  | "other";

type CancelReason = {
  id: CancelReasonId;
  /** Saved with the cancellation, so it stays English. */
  label: string;
  /** What the visitor reads. */
  displayLabel: string;
  detailPlaceholder?: string;
};

const cancelReasons: readonly CancelReason[] = [
  {
    id: "too_expensive",
    label: "It's too expensive",
    displayLabel: "t:membership.cancel_reason_too_expensive",
  },
  {
    id: "found_alternative",
    label: "I found an alternative",
    displayLabel: "t:membership.cancel_reason_found_alternative",
  },
  {
    id: "not_using_enough",
    label: "I'm not using it enough",
    displayLabel: "t:membership.cancel_reason_not_using_enough",
  },
  {
    id: "app_issue",
    label: "I'm having an issue with the app",
    displayLabel: "t:membership.cancel_reason_app_issue",
    detailPlaceholder: "t:membership.cancel_reason_app_issue_placeholder",
  },
  {
    id: "missing_specific_feature",
    label: "A feature I need is missing",
    displayLabel: "t:membership.cancel_reason_missing_feature",
    detailPlaceholder: "t:membership.cancel_reason_missing_feature_placeholder",
  },
  {
    id: "other",
    label: "Other",
    displayLabel: "t:membership.cancel_reason_other",
    detailPlaceholder: "t:membership.tell_us_more",
  },
];

export type CancelReasonSubmission = {
  reasonId: CancelReasonId;
  reasonLabel: string;
  detailText: string | null;
};

interface CancelReasonDialogProps {
  open: boolean;
  isSubmitting: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (submission: CancelReasonSubmission | null) => void;
}

export function CancelReasonDialog({
  open,
  isSubmitting,
  onOpenChange,
  onSubmit,
}: CancelReasonDialogProps) {
  const t = useT("membership");
  const reasons = useLocalized(cancelReasons);
  const [selectedReasonId, setSelectedReasonId] = useState<
    CancelReason["id"] | null
  >(null);
  const [detailText, setDetailText] = useState("");

  useEffect(() => {
    if (!open) {
      setSelectedReasonId(null);
      setDetailText("");
    }
  }, [open]);

  const selectedReason = reasons.find(
    (reason) => reason.id === selectedReasonId,
  );
  const requiresDetail = Boolean(selectedReason?.detailPlaceholder);
  const canSubmitReason =
    selectedReason !== undefined &&
    (!requiresDetail || detailText.trim().length > 0);

  const submitReason = () => {
    if (!selectedReason || !canSubmitReason) return;

    onSubmit({
      reasonId: selectedReason.id,
      reasonLabel: selectedReason.label,
      detailText: requiresDetail ? detailText.trim() : null,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!isSubmitting) onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader className="sm:text-start">
          <DialogTitle>{t("before_you_go")}</DialogTitle>
          <DialogDescription>{t("cancel_reason_question")}</DialogDescription>
        </DialogHeader>

        <div
          className="space-y-2"
          role="radiogroup"
          aria-label={t("cancel_reason_group_label")}
        >
          {reasons.map((reason) => {
            const isSelected = selectedReasonId === reason.id;
            return (
              <button
                key={reason.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                disabled={isSubmitting}
                onClick={() => {
                  setSelectedReasonId(reason.id);
                  if (!reason.detailPlaceholder) setDetailText("");
                }}
                className={`focus-visible:ring-ring flex min-h-[44px] w-full items-center gap-3 rounded-lg border px-4 py-3 text-start text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 ${
                  isSelected
                    ? "border-primary bg-primary/5 text-foreground"
                    : "border-border bg-card text-foreground hover:border-primary/50"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`h-5 w-5 shrink-0 rounded-full border-2 ${
                    isSelected
                      ? "border-primary border-[6px]"
                      : "border-muted-foreground/50"
                  }`}
                />
                {reason.displayLabel}
              </button>
            );
          })}
        </div>

        {requiresDetail && (
          <div className="space-y-2">
            <label
              className="text-foreground text-sm font-medium"
              htmlFor="cancel-reason-detail"
            >
              {t("tell_us_more")}
            </label>
            <Textarea
              id="cancel-reason-detail"
              value={detailText}
              onChange={(event) => setDetailText(event.target.value)}
              placeholder={selectedReason?.detailPlaceholder}
              minLength={1}
              maxLength={500}
              rows={3}
              disabled={isSubmitting}
              required
            />
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onSubmit(null)}
            disabled={isSubmitting}
          >
            {isSubmitting && !selectedReason ? (
              <Loader2 className="me-2 h-4 w-4 animate-spin" />
            ) : null}
            {t("skip_and_cancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={submitReason}
            disabled={!canSubmitReason || isSubmitting}
          >
            {isSubmitting && selectedReason ? (
              <Loader2 className="me-2 h-4 w-4 animate-spin" />
            ) : null}
            {t("cancel_subscription_submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
