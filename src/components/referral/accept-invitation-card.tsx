import { Gift } from "lucide-react";
import { motion } from "framer-motion";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/react";

interface AcceptInvitationCardProps {
  code: string;
  referrerEmail: string;
  onAccept: () => void;
  isLoading: boolean;
}

export function AcceptInvitationCard({
  code,
  referrerEmail,
  onAccept,
  isLoading,
}: AcceptInvitationCardProps) {
  const t = useT("referral");
  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.6, ease: [0.25, 0.46, 0.45, 0.94] }}
    >
      <Card className="border-subtle-border rounded-3xl">
        <CardContent className="p-8">
          <div className="mb-6 text-center">
            <div className="bg-subtle-background mx-auto mb-4 w-fit rounded-2xl p-3">
              <Gift className="text-foreground h-8 w-8" />
            </div>
            <h3 className="text-foreground mb-2 text-2xl font-medium">
              {t("youre_invited")}
            </h3>
            <p className="text-muted-foreground mb-3">
              {t.rich("invited_you_to_join_moneko_and_claim", [<strong />], { referrerEmail })}
            </p>
            <p className="text-muted-foreground mb-4 text-sm">
              {t("your_50_discount_will_be_applied_automatically")}
            </p>
            <div className="bg-subtle-background mb-6 inline-block rounded-2xl p-4">
              <p className="text-muted-foreground mb-1 text-sm">
                {t("referral_code")}
              </p>
              <p className="text-foreground font-mono text-2xl font-semibold">
                {code}
              </p>
            </div>
          </div>

          <Button
            onClick={onAccept}
            disabled={isLoading}
            size="lg"
            className="w-full rounded-full"
          >
            {isLoading ? t("preparing_checkout") : t("continue_to_checkout")}
          </Button>
        </CardContent>
      </Card>
    </motion.div>
  );
}
