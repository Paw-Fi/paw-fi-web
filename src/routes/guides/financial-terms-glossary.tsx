import { createFileRoute } from "@tanstack/react-router";
import { AmbientHaloLayout } from "@/layouts/ambient-halo-layout";
import { HomeHeader } from "@/components/index/header";
import BreadCrumbsHeader from "@/components/ui/breadcrumbs";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { StructuredData } from "@/components/seo/structured-data";
import {
  FINANCIAL_GLOSSARY,
  glossaryTermKey,
} from "@/components/ui/financial-tooltip";
import { useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faSearch, faBookOpen } from "@fortawesome/free-solid-svg-icons";
import {
  RelatedResources,
  getRelatedResourcesForGuide,
} from "@/components/seo/related-resources";
import { useLocalized, useT } from "@/i18n/react";
import { getT } from "@/i18n/store";
import { LocalizedAnchor } from "@/i18n/anchor";

export const Route = createFileRoute("/guides/financial-terms-glossary")({
  component: FinancialGlossary,
  head: ({ match }) => {
  const t = getT(match.context.locale, "guides_financial-terms-glossary");
    const pageUrl = getCanonicalUrl("/guides/financial-terms-glossary");
    const title =
      t("complete_financial_terms_glossary_50_definitions");
    const description =
      t("comprehensive_glossary_of_financial_terms_with");
    const keywords =
      t("financial_terms_glossary_investment_definitions");

    const meta = seo({
      title,
      description,
      keywords,
      image: "https://moneko.io/og-img.png",
      url: pageUrl,
    });

    return {
      meta,
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
    };
  },
});

function FinancialGlossary() {
  const t = useT("guides_financial-terms-glossary");
  const tCommon = useT("common");
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("all");

  // Categorize terms
  const categories = {
    all: t("all_terms"),
    investment: t("investment_trading"),
    retirement: t("retirement_planning"),
    mortgage: t("home_mortgage"),
    debt: t("debt_credit"),
    insurance: t("insurance"),
    tax: t("tax_planning"),
  };

  const termCategories: Record<string, string> = {
    "initial investment": "investment",
    "annual contribution": "investment",
    "annual return": "investment",
    "compounding frequency": "investment",
    "compound interest": "investment",
    "asset allocation": "investment",
    "expense ratio": "investment",
    diversification: "investment",
    "dollar cost averaging": "investment",
    "401k": "retirement",
    "roth ira": "retirement",
    vesting: "retirement",
    "required minimum distribution": "retirement",
    amortization: "mortgage",
    apr: "mortgage",
    "loan to value": "mortgage",
    points: "mortgage",
    pmi: "mortgage",
    "debt to income ratio": "debt",
    "credit utilization": "debt",
    "debt avalanche": "debt",
    "debt snowball": "debt",
    deductible: "insurance",
    "term life insurance": "insurance",
    "tax bracket": "tax",
    "standard deduction": "tax",
    "emergency fund": "investment",
    "high yield savings": "investment",
  };

  const glossary = useLocalized(FINANCIAL_GLOSSARY);
  const termName = (term: string) => tCommon(glossaryTermKey(term));

  // Filter terms based on search and category
  const filteredTerms = Object.entries(glossary).filter(([term]) => {
    const matchesSearch = termName(term)
      .toLowerCase()
      .includes(searchTerm.toLowerCase());
    const matchesCategory =
      selectedCategory === "all" || termCategories[term] === selectedCategory;
    return matchesSearch && matchesCategory;
  });

  // Sort alphabetically
  const sortedTerms = filteredTerms.sort(([a], [b]) =>
    termName(a).localeCompare(termName(b)),
  );

  return (
    <AmbientHaloLayout>
      {/* Article Schema for Glossary */}
      <StructuredData
        type="article"
        data={{
          headline: t("complete_financial_terms_glossary"),
          description:
            t("comprehensive_dictionary_of_financial_terms"),
          author: {
            "@type": "Person",
            name: t("moneko_education_team"),
            jobTitle: t("financial_education_specialists"),
            url: "https://moneko.io/about#team",
          },
          publisher: {
            "@type": "Organization",
            name: "Moneko",
            logo: "https://moneko.io/icon.svg",
          },
          mainEntityOfPage: getCanonicalUrl("/guides/financial-terms-glossary"),
          wordCount: 4000,
          timeRequired: "PT20M",
          educationalLevel: t("beginner_to_advanced"),
          isAccessibleForFree: true,
          speakable: {
            "@type": "SpeakableSpecification",
            cssSelector: [".definition-content", ".term-examples"],
          },
        }}
      />

      {/* FAQ Schema */}
      <StructuredData
        type="faq"
        data={[
          {
            question: t("what_is_compound_interest"),
            answer:
              t("compound_interest_is_interest_calculated_on_the"),
          },
          {
            question: t("whats_the_difference_between_a_401_k"),
            answer:
              t("a_401_k_is_an_employer_sponsored"),
          },
          {
            question: t("what_does_apr_mean_on_a_loan"),
            answer:
              t("annual_percentage_rate_apr_includes_not_just"),
          },
          {
            question: t("how_is_debt_to_income_ratio_calculated"),
            answer:
              t("debt_to_income_ratio_is_your_monthly"),
          },
        ]}
      />

      <div className="container mx-auto px-4 py-4 md:px-8 lg:px-12">
        <HomeHeader />
        <div className="mt-4 mb-8">
          <BreadCrumbsHeader />
        </div>

        <div className="mx-auto max-w-6xl">
          <h1 className="text-foreground dark:text-dark-foreground mb-8 text-center text-3xl font-bold">
            {t("financial_terms_glossary")}
          </h1>
          <p className="mb-6 text-center text-lg text-gray-700 dark:text-gray-300">
            {t("master_financial_terminology_with_definitions")}
          </p>

          {/* Content Attribution */}
          <div className="mb-8 border-t border-b border-gray-200 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
            <p className="mb-1">
              {t.rich("last_updated_january_7_2025_compiled_by", [<strong />, <strong />])}
            </p>
            <p>
              {t.rich("expert_sources_sec_cfpb_irs_federal_reserve", [<strong />])}
            </p>
          </div>

          {/* Search and Filter */}
          <div className="mb-8 rounded-xl bg-white p-6 shadow-lg dark:bg-gray-800">
            <div className="flex flex-col items-center gap-4 md:flex-row">
              <div className="relative flex-1">
                <FontAwesomeIcon
                  icon={faSearch}
                  className="absolute top-1/2 left-3 -translate-y-1/2 transform text-gray-400"
                />
                <input
                  type="text"
                  placeholder={t("search_financial_terms")}
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="text-foreground dark:text-dark-foreground focus:ring-primary w-full rounded-lg border border-gray-300 bg-white py-3 pr-4 pl-10 focus:ring-2 dark:border-gray-600 dark:bg-gray-700"
                />
              </div>
              <div>
                <select
                  value={selectedCategory}
                  onChange={(e) => setSelectedCategory(e.target.value)}
                  className="text-foreground dark:text-dark-foreground focus:ring-primary min-w-[200px] rounded-lg border border-gray-300 bg-white px-4 py-3 focus:ring-2 dark:border-gray-600 dark:bg-gray-700"
                >
                  {Object.entries(categories).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Search Results Count */}
            <div className="mt-4 text-center text-sm text-gray-600 dark:text-gray-400">
              {t.rich("showing_of_terms", [], { count: sortedTerms.length, count2: Object.keys(glossary).length })}
            </div>
          </div>

          {/* Terms Grid */}
          <div className="grid gap-6 md:grid-cols-2">
            {sortedTerms.map(([term, definition]) => (
              <div
                key={term}
                className="rounded-xl border border-gray-200 bg-white p-6 shadow-lg transition-shadow hover:shadow-xl dark:border-gray-700 dark:bg-gray-800"
              >
                <div className="mb-3 flex items-start justify-between">
                  <h3 className="text-primary dark:text-primary text-xl font-bold capitalize">
                    {termName(term)}
                  </h3>
                  <span className="bg-primary/10 dark:bg-primary/20 text-primary rounded-full px-2 py-1 text-xs">
                    {categories[
                      termCategories[term] as keyof typeof categories
                    ] || t("general")}
                  </span>
                </div>

                <div className="definition-content mb-4">
                  <p className="leading-relaxed text-gray-700 dark:text-gray-300">
                    {definition.definition}
                  </p>
                </div>

                {definition.example && (
                  <div className="term-examples mb-4 rounded-lg bg-blue-50 p-3 dark:bg-blue-900/20">
                    <h4 className="mb-1 text-sm font-semibold text-blue-800 dark:text-blue-300">
                      <FontAwesomeIcon icon={faBookOpen} className="mr-1" />
                      {t("example")}
                    </h4>
                    <p className="text-sm text-blue-700 dark:text-blue-400">
                      {definition.example}
                    </p>
                  </div>
                )}

                {definition.sources && (
                  <div className="border-t border-gray-200 pt-2 text-xs text-gray-500 dark:border-gray-600 dark:text-gray-400">
                    <span className="font-medium">{t("sources")}{" "}</span>
                    {definition.sources.join(", ")}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* No Results */}
          {sortedTerms.length === 0 && (
            <div className="py-12 text-center">
              <FontAwesomeIcon
                icon={faSearch}
                className="mb-4 text-4xl text-gray-400"
              />
              <h3 className="mb-2 text-xl font-semibold text-gray-600 dark:text-gray-400">
                {t("no_terms_found")}
              </h3>
              <p className="text-gray-500 dark:text-gray-500">
                {t("try_adjusting_your_search_or_filter_criteria")}
              </p>
            </div>
          )}

          {/* Educational Section */}
          <div className="mt-16 rounded-xl bg-gradient-to-r from-purple-50 to-blue-50 p-8 dark:from-purple-900/20 dark:to-blue-900/20">
            <h2 className="mb-6 text-center text-2xl font-bold text-gray-800 dark:text-gray-200">
              {t("why_financial_literacy_matters")}
            </h2>

            <div className="grid gap-6 text-center md:grid-cols-3">
              <div className="p-4">
                <div className="mb-2 text-3xl font-bold text-green-600 dark:text-green-400">
                  85%
                </div>
                <div className="text-sm text-gray-600 dark:text-gray-400">
                  {t("of_financially_literate_individuals_feel")}
                </div>
                <div className="mt-1 text-xs text-gray-500 dark:text-gray-500">
                  {t.rich("source_national_financial_educators_council", [<a
                    href="https://www.nfec.org/financial-literacy-research/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400" />])}
                </div>
              </div>

              <div className="p-4">
                <div className="mb-2 text-3xl font-bold text-blue-600 dark:text-blue-400">
                  $1,230
                </div>
                <div className="text-sm text-gray-600 dark:text-gray-400">
                  {t("average_annual_cost_of_financial_illiteracy_per")}
                </div>
                <div className="mt-1 text-xs text-gray-500 dark:text-gray-500">
                  {t.rich("source_nfec_research_study", [<a
                    href="https://www.nfec.org/financial-literacy-research/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400" />])}
                </div>
              </div>

              <div className="p-4">
                <div className="mb-2 text-3xl font-bold text-purple-600 dark:text-purple-400">
                  57%
                </div>
                <div className="text-sm text-gray-600 dark:text-gray-400">
                  {t("of_us_adults_are_considered_financially_literate")}
                </div>
                <div className="mt-1 text-xs text-gray-500 dark:text-gray-500">
                  {t.rich("source_global_financial_literacy_excellence", [<a
                    href="https://gflec.org/initiatives/fit/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline dark:text-blue-400" />])}
                </div>
              </div>
            </div>

            <div className="mt-6 text-center">
              <p className="mx-auto max-w-2xl text-gray-700 dark:text-gray-300">
                {t("understanding_financial_terminology_is_the_first")}
              </p>
            </div>
          </div>

          {/* Categories Quick Reference */}
          <div className="mt-12 rounded-xl bg-white p-6 shadow-lg dark:bg-gray-800">
            <h2 className="mb-4 text-center text-xl font-bold text-gray-800 dark:text-gray-200">
              {t("quick_category_reference")}
            </h2>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
              {Object.entries(categories)
                .filter(([key]) => key !== "all")
                .map(([key, label]) => {
                  const termCount = Object.values(termCategories).filter(
                    (cat) => cat === key,
                  ).length;
                  return (
                    <button
                      key={key}
                      onClick={() => setSelectedCategory(key)}
                      className={`rounded-lg border p-3 text-left transition-colors ${
                        selectedCategory === key
                          ? "bg-primary border-primary text-white"
                          : "border-gray-200 bg-gray-50 hover:bg-gray-100 dark:border-gray-600 dark:bg-gray-700 dark:hover:bg-gray-600"
                      }`}
                    >
                      <div className="font-medium">{label}</div>
                      <div className="text-sm opacity-80">
                        {t.rich("terms", [], { termCount })}
                      </div>
                    </button>
                  );
                })}
            </div>
          </div>

          {/* Call to Action */}
          <div className="mt-12 rounded-xl bg-gradient-to-r from-green-500 to-teal-500 p-6 text-center text-white">
            <h2 className="mb-4 text-2xl font-bold">
              {t("put_your_knowledge_to_work")}
            </h2>
            <p className="mb-6">
              {t("now_that_you_understand_the_terminology_use")}
            </p>
            <div className="space-x-4">
              <LocalizedAnchor
                href="/calculators/compound-calculator"
                className="inline-block rounded-lg bg-white px-6 py-3 font-semibold text-green-600 transition-colors hover:bg-gray-100"
              >
                {t("compound_calculator")}
              </LocalizedAnchor>
              <LocalizedAnchor
                href="/calculators/retirement-calculator"
                className="inline-block rounded-lg border border-white bg-green-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-green-700"
              >
                {t("retirement_calculator")}
              </LocalizedAnchor>
            </div>
          </div>

          <RelatedResources
            className="mt-12"
            title={t("related_guides_and_calculators")}
            resources={getRelatedResourcesForGuide(
              "/guides/financial-terms-glossary",
            )}
          />
        </div>
      </div>
    </AmbientHaloLayout>
  );
}
