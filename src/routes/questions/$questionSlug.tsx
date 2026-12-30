import React from "react";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { FinancialQuestionPage } from "@/components/financial-questions/financial-question-page";
import { SavingsAccountComparison } from "@/components/financial-questions/savings-account-comparison";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { useT } from "@/i18n/react";

// Type definitions
interface FinancialQuestionData {
  question: string;
  keywords: string;
  title: string;
  description: string;
  urgency: "high" | "medium" | "low";
  content: {
    problem: string;
    solution: string;
    call_to_action: string;
    benefits: string[];
  };
}

interface CategoryData {
  category: string;
  description: string;
  questions: Record<string, FinancialQuestionData>;
}

// Helper function to find question data
async function findQuestionData(
  questionSlug: string,
): Promise<{
  questionData: FinancialQuestionData;
  categoryName: string;
} | null> {
  const { default: financialQuestionsData } =
    await import("@/data/financial-questions.json");
  for (const [categoryKey, categoryData] of Object.entries(
    financialQuestionsData as Record<string, CategoryData>,
  )) {
    const questionData = categoryData.questions[questionSlug];
    if (questionData) {
      return {
        questionData,
        categoryName: categoryData.category,
      };
    }
  }
  return null;
}

export const Route = createFileRoute("/questions/$questionSlug")({
  component: QuestionPageComponent,
  beforeLoad: async ({ params }) => {
    // Returning the data would also serialize its message keys into the page.
    if (!(await findQuestionData(params.questionSlug))) {
      throw notFound();
    }
  },
  loader: async ({ params, context }) => {
    const found = await findQuestionData(params.questionSlug);
    if (!found) return null;
    // Related guides are matched on the English wording, so every language
    // links to the same ones.
    const matchText = await context.i18n.localize("en", {
      keywords: found.questionData.keywords,
      category: found.categoryName,
    });
    return context.i18n.localize(context.locale, { ...found, matchText });
  },
  head: ({ params, loaderData: result }) => {
    if (!result) return {};

    const { questionData, categoryName } = result;
    const canonicalUrl = getCanonicalUrl(`/questions/${params.questionSlug}`);

    const meta = seo({
      title: questionData.title,
      description: questionData.description,
      keywords: questionData.keywords,
      image: "https://moneko.io/og-img.png",
      url: canonicalUrl,
    });

    return {
      meta,
      links: [
        {
          rel: "canonical",
          href: canonicalUrl,
        },
      ],
    };
  },
});

function QuestionPageComponent() {
  const t = useT("questions_questionSlug");
  const { questionSlug } = Route.useParams();
  const result = Route.useLoaderData();

  if (!result) {
    return (
      <div className="bg-moneko-background flex min-h-screen items-center justify-center">
        <div className="text-center">
          <h1 className="text-foreground mb-4 text-2xl font-bold">
            {t("question_not_found")}
          </h1>
          <p className="text-muted-foreground">
            {t("the_financial_question_youre_looking_for_doesnt")}
          </p>
        </div>
      </div>
    );
  }

  const { questionData, categoryName, matchText } = result;
  const canonicalUrl = getCanonicalUrl(`/questions/${questionSlug}`);

  if (questionSlug === "high-yield-savings-vs-cd") {
    return <SavingsAccountComparison title={questionData.question} />;
  }

  return (
    <FinancialQuestionPage
      questionData={questionData}
      category={categoryName}
      canonicalUrl={canonicalUrl}
      questionSlug={questionSlug}
      matchText={matchText}
    />
  );
}
