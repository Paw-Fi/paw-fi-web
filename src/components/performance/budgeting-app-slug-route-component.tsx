"use client";

import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  BellRing,
  CheckCircle2,
  ChevronDown,
  FileSpreadsheet,
  Mail,
  ShieldCheck,
  WalletCards,
} from "lucide-react";
import { TopicPage } from "@/components/marketing/topic-page";
import { SplitExpensesLandingPage } from "@/components/geo/split-expenses-landing-page";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { StructuredData } from "@/components/seo/structured-data";
import { Route } from "@/routes/budgeting-app/$slug";
import { useT } from "@/i18n/react";
import { LocalizedAnchor } from "@/i18n/anchor";

interface CompetitorArticleSectionProps {
  article?: {
    title: string;
    tags?: string[];
    body: string;
  };
}

export function BudgetingAppSlugRouteComponent() {
  const pageData = Route.useLoaderData() as any;
  if (pageData.slug === "split-expenses-app") {
    return <SplitExpensesLandingPage />;
  }
  return (
    <VariantPage data={pageData} path={`/budgeting-app/${pageData.slug}`} />
  );
}

/** One variant of the topic pages, answer first and without filler sections. */
export function VariantPage({ data, path }: { data: any; path: string }) {
  const t = useT("feature-page");
  const emailLanding = data.landing?.type === "email-receipt-capture";

  return (
    <TopicPage
      breadcrumbs={[
        { name: t("home"), path: "/" },
        { name: t("features"), path: "/features" },
        { name: data.hero.title, path },
      ]}
      title={data.hero.title}
      intro={data.hero.subtitle}
      checks={data.benefits}
      steps={data.howItWorks?.steps}
      items={data.features}
      related={data.related}
    >
      {emailLanding && (
        <>
          <EmailReceiptCaptureStructuredData pageData={data} />
          <EmailReceiptCaptureLanding pageData={data} />
        </>
      )}
      <CompetitorArticleSection article={data.article} />
    </TopicPage>
  );
}

function EmailReceiptCaptureLanding({ pageData }: { pageData: any }) {
  const t = useT("budgeting-app-slug");
  const { landing } = pageData;
  const steps = landing.steps as Array<{ title: string; description: string }>;
  const useCases = landing.useCases as Array<{
    title: string;
    description: string;
  }>;
  const supportedFiles = landing.supportedFiles as string[];
  const securityPoints = landing.securityPoints as string[];

  return (
    <section className="bg-section-bg-light relative px-4 py-16 sm:px-6 lg:px-8">
      <div className="mx-auto max-w-6xl space-y-16">
        <div className="grid items-center gap-8 lg:grid-cols-[1.05fr_0.95fr]">
          <div className="space-y-6">
            <Badge variant="secondary" className="w-fit">
              {t("email_based_budgeting")}
            </Badge>
            <div className="space-y-4">
              <h2 className="text-foreground text-3xl leading-tight font-bold sm:text-4xl">
                {t("forward_a_receipt_moneko_logs_the_expense")}
              </h2>
              <p className="text-muted-foreground max-w-2xl text-lg leading-relaxed">
                {t("email_receipt_capture_turns_online_receipts")}
              </p>
            </div>
            <div className="flex flex-col gap-3 sm:flex-row">
              <Button asChild size="lg">
                <Link to="/download">
                  {t("download_moneko")}
                  <ArrowRight aria-hidden="true" />
                </Link>
              </Button>
              <Button asChild variant="outline" size="lg">
                <LocalizedAnchor href="/budgeting-app-2026">
                  {t("compare_budgeting_features")}
                </LocalizedAnchor>
              </Button>
            </div>
          </div>

          <Card className="overflow-hidden">
            <CardHeader>
              <CardTitle className="flex items-center gap-3 text-2xl">
                <Mail className="text-primary h-6 w-6" aria-hidden="true" />
                {t("files_inbound_moneko_io")}
              </CardTitle>
              <CardDescription>
                {t("save_this_as_moneko_receipts_in_gmail")}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="grid gap-3 sm:grid-cols-2">
                {supportedFiles.map((fileType) => (
                  <div
                    key={fileType}
                    className="border-subtle-border bg-muted/30 flex items-center gap-3 rounded-lg border p-3"
                  >
                    <FileSpreadsheet
                      className="text-primary h-5 w-5"
                      aria-hidden="true"
                    />
                    <span className="font-medium">{fileType}</span>
                  </div>
                ))}
              </div>
              <Separator />
              <div className="grid gap-4 sm:grid-cols-3">
                <Metric
                  icon={BellRing}
                  label={t("setup_time")}
                  value={t("metric_minutes")}
                />
                <Metric
                  icon={ShieldCheck}
                  label={t("sender_control")}
                  value={t("metric_approved_only")}
                />
                <Metric
                  icon={WalletCards}
                  label={t("default_routing")}
                  value={t("metric_space_and_wallet")}
                />
              </div>
            </CardContent>
          </Card>
        </div>

        <div className="grid gap-6 md:grid-cols-3">
          {steps.map((step, index) => (
            <Card key={step.title}>
              <CardHeader>
                <Badge variant="outline" className="mb-3 w-fit">
                  {t.rich("step", [], { value: index + 1 })}
                </Badge>
                <CardTitle>{step.title}</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-muted-foreground leading-relaxed">
                  {step.description}
                </p>
              </CardContent>
            </Card>
          ))}
        </div>

        <div className="grid gap-8 lg:grid-cols-[0.9fr_1.1fr]">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-3">
                <ShieldCheck
                  className="text-primary h-6 w-6"
                  aria-hidden="true"
                />
                {t("built_for_controlled_capture")}
              </CardTitle>
              <CardDescription>
                {t("email_forwarding_only_works_from_sender")}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {securityPoints.map((point) => (
                <div key={point} className="flex gap-3">
                  <CheckCircle2
                    className="text-primary mt-0.5 h-5 w-5 shrink-0"
                    aria-hidden="true"
                  />
                  <p className="text-muted-foreground">{point}</p>
                </div>
              ))}
            </CardContent>
          </Card>

          <div className="grid gap-4 sm:grid-cols-2">
            {useCases.map((useCase) => (
              <Card key={useCase.title}>
                <CardHeader>
                  <CardTitle className="text-lg">{useCase.title}</CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-muted-foreground leading-relaxed">
                    {useCase.description}
                  </p>
                </CardContent>
              </Card>
            ))}
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>{t("what_happens_after_forwarding")}</CardTitle>
            <CardDescription>
              {t("moneko_processes_the_receipt_saves_the_expense")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Accordion type="single" collapsible defaultValue="routing">
              <AccordionItem value="routing">
                <AccordionTrigger>
                  {t("where_does_the_captured_expense_go")}
                </AccordionTrigger>
                <AccordionContent>
                  {t("it_is_saved_to_the_default_space")}
                </AccordionContent>
              </AccordionItem>
              <AccordionItem value="notification">
                <AccordionTrigger>{t("how_do_i_know_it_worked")}</AccordionTrigger>
                <AccordionContent>
                  {t("moneko_sends_a_confirmation_email_and_a")}
                </AccordionContent>
              </AccordionItem>
              <AccordionItem value="best-results">
                <AccordionTrigger>
                  {t("what_gives_the_best_results")}
                </AccordionTrigger>
                <AccordionContent>
                  {t("forward_receipts_from_an_approved_sender_and")}
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}

function Metric({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof BellRing;
  label: string;
  value: string;
}) {
  return (
    <div className="space-y-2">
      <Icon className="text-primary h-5 w-5" aria-hidden="true" />
      <div className="text-muted-foreground text-xs font-medium uppercase">
        {label}
      </div>
      <div className="text-foreground font-semibold">{value}</div>
    </div>
  );
}

function EmailReceiptCaptureStructuredData({ pageData }: { pageData: any }) {
  const t = useT("budgeting-app-slug");
  const pageUrl = `https://moneko.io/budgeting-app/${pageData.slug}`;
  const faq = pageData.landing.faq as Array<{
    question: string;
    answer: string;
  }>;

  return (
    <>
      <StructuredData
        type="breadcrumb"
        data={[
          { name: "Moneko", url: "https://moneko.io" },
          { name: t("budgeting_app"), url: "https://moneko.io/budgeting-app/" },
          { name: t("email_based_budgeting_2"), url: pageUrl },
        ]}
      />
      <StructuredData
        type="software"
        data={{
          name: t("moneko_email_receipt_capture"),
          description: pageData.meta.description,
          url: pageUrl,
          applicationCategory: "FinanceApplication",
          operatingSystem: "iOS, Android, Web",
          dateModified: "2026-04-23",
          publisher: {
            name: "Moneko",
            url: "https://moneko.io",
            logo: "https://moneko.io/logo192.png",
          },
        }}
      />
      <StructuredData
        type="howto"
        data={{
          name: t("how_to_set_up_email_receipt_capture"),
          description:
            t("enable_email_receipt_capture_choose_a_default"),
          totalTime: "PT5M",
          estimatedCost: { currency: "USD", value: "0" },
          steps: pageData.landing.steps.map(
            (step: { title: string; description: string }) => ({
              name: step.title,
              text: step.description,
              url: pageUrl,
            }),
          ),
        }}
      />
      <StructuredData type="faq" data={faq} />
    </>
  );
}

function CompetitorArticleSection({ article }: CompetitorArticleSectionProps) {
  const t = useT("feature-page");
  if (!article) {
    return null;
  }

  const paragraphs = article.body.split("\n\n");

  return (
    // Collapsed to keep the page short; the text stays in the server HTML.
    <details className="group border-border border-y py-5">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-3">
        <h2 className="text-foreground text-xl font-bold">{article.title}</h2>
        <span className="text-primary inline-flex items-center gap-1 text-sm font-medium">
          {t("read_more")}
          <ChevronDown
            className="h-4 w-4 transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </span>
      </summary>
      {article.tags && article.tags.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-2">
          {article.tags.map((tag) => (
            <span
              key={tag}
              className="bg-moneko-soft text-moneko-dark rounded-full px-3 py-1 text-xs font-medium"
            >
              {tag}
            </span>
          ))}
        </div>
      )}
      <div className="text-muted-foreground mt-4 space-y-4 leading-relaxed">
        {paragraphs.map((paragraph, index) => (
          <p key={index}>{paragraph}</p>
        ))}
      </div>
    </details>
  );
}
