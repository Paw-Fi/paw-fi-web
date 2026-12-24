import { Link } from '@tanstack/react-router'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { useT } from "@/i18n/react";

export interface ReferralAuthPromptProps {
  redirectTo?: string
  code?: string
  title?: string
  description?: string
  className?: string
}

export function ReferralAuthPrompt({
  redirectTo = '/referral',
  code,
  title: titleProp,
  description: descriptionProp,
  className,
}: ReferralAuthPromptProps) {
  const t = useT("auth");
  const title = titleProp ?? t("sign_in_or_create_an_account");
  const description = descriptionProp ?? t("to_accept_the_invite_and_start_your");
  const search = code ? ({ redirect: redirectTo, code } as any) : ({ redirect: redirectTo } as any)

  return (
    <Card className={['rounded-3xl border-subtle-border', className].filter(Boolean).join(' ')}>
      <CardContent className="p-8">
        <div className="text-center max-w-xl mx-auto">
          <h3 className="text-2xl font-medium text-foreground mb-2">{title}</h3>
          <p className="text-muted-foreground mb-6">{description}</p>
          <div className="flex items-center justify-center gap-3">
            <Button asChild size="lg" className="rounded-full">
              <Link to="/register" search={search}>
                {t("create_account")}
              </Link>
            </Button>
            <Button asChild size="lg" variant="outline" className="rounded-full">
              <Link to="/login" search={search}>
                {t("sign_in")}
              </Link>
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

