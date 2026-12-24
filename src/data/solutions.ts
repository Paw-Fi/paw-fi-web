import individualBudgetingIntro from "../../Documentation/solutions/Budgeting for Individuals/0.0 Budgeting for Individuals.md?raw";
import couplesBudgetingIntro from "../../Documentation/solutions/Budgeting for Couples/0.0 intro_ Budgeting for Couples.md?raw";
import familyBudgetingIntro from "../../Documentation/solutions/Budgeting for Family/0.0 Budgeting for Families.md?raw";
import freelancersBudgetingIntro from "../../Documentation/solutions/Budgeting for Freelancers/0.0 Budgeting for Freelancers.md?raw";

export interface SolutionFaqItem {
  question: string;
  answer: string;
}

export interface SolutionCategory {
  slug: string;
  title: string;
  description: string;
  hero: string;
  sourceMarkdown: string;
  featuredGuideSlugs: string[];
  features: string[];
  faqs: SolutionFaqItem[];
}

export interface SolutionGuide {
  categorySlug: string;
  slug: string;
  title: string;
  excerpt: string;
  content: string;
  keywords: string[];
}

export const solutionCategories: SolutionCategory[] = [
  {
    slug: "budgeting-for-individuals",
    title: "t:solutions.budgeting-for-individuals.title",
    description:
      "t:solutions.budgeting-for-individuals.description",
    hero: "t:solutions.budgeting-for-individuals.hero",
    sourceMarkdown: individualBudgetingIntro,
    featuredGuideSlugs: [
      "how-to-start-budgeting",
      "financial-goals-for-individuals",
      "the-50-30-20-budget-rule",
      "zero-based-budgeting",
      "how-to-track-expenses",
      "how-to-stop-overspending",
      "building-an-emergency-fund",
      "how-to-create-a-monthly-budget",
    ],
    features: [
      "t:solutions.budgeting-for-individuals.features.0",
      "t:solutions.budgeting-for-individuals.features.1",
      "t:solutions.budgeting-for-individuals.features.2",
      "t:solutions.budgeting-for-individuals.features.3",
      "t:solutions.budgeting-for-individuals.features.4",
      "t:solutions.budgeting-for-individuals.features.5",
    ],
    faqs: [
      {
        question: "t:solution/budgeting-for-individuals.faqs.0.question",
        answer:
          "t:solution/budgeting-for-individuals.faqs.0.answer",
      },
      {
        question: "t:solution/budgeting-for-individuals.faqs.1.question",
        answer:
          "t:solution/budgeting-for-individuals.faqs.1.answer",
      },
      {
        question: "t:solution/budgeting-for-individuals.faqs.2.question",
        answer:
          "t:solution/budgeting-for-individuals.faqs.2.answer",
      },
      {
        question: "t:solution/budgeting-for-individuals.faqs.3.question",
        answer:
          "t:solution/budgeting-for-individuals.faqs.3.answer",
      },
      {
        question: "t:solution/budgeting-for-individuals.faqs.4.question",
        answer:
          "t:solution/budgeting-for-individuals.faqs.4.answer",
      },
    ],
  },
  {
    slug: "budgeting-for-couples",
    title: "t:solutions.budgeting-for-couples.title",
    description:
      "t:solutions.budgeting-for-couples.description",
    hero: "t:solutions.budgeting-for-couples.hero",
    sourceMarkdown: couplesBudgetingIntro,
    featuredGuideSlugs: [
      "how-to-split-bills-fairly",
      "joint-vs-separate-bank-accounts",
      "financial-goals-for-couples",
      "wedding-budget-guide",
      "shared-credit-cards",
      "moving-in-together",
      "budgeting-after-having-a-baby",
      "saving-for-your-childrens-education",
      "building-an-emergency-fund",
      "household-expenses",
    ],
    features: [
      "t:solutions.budgeting-for-couples.features.0",
      "t:solutions.budgeting-for-couples.features.1",
      "t:solutions.budgeting-for-couples.features.2",
      "t:solutions.budgeting-for-couples.features.3",
      "t:solutions.budgeting-for-couples.features.4",
      "t:solutions.budgeting-for-couples.features.5",
    ],
    faqs: [
      {
        question: "t:solution/budgeting-for-couples.faqs.0.question",
        answer:
          "t:solution/budgeting-for-couples.faqs.0.answer",
      },
      {
        question: "t:solution/budgeting-for-couples.faqs.1.question",
        answer:
          "t:solution/budgeting-for-couples.faqs.1.answer",
      },
      {
        question: "t:solution/budgeting-for-couples.faqs.2.question",
        answer:
          "t:solution/budgeting-for-couples.faqs.2.answer",
      },
      {
        question: "t:solution/budgeting-for-couples.faqs.3.question",
        answer:
          "t:solution/budgeting-for-couples.faqs.3.answer",
      },
      {
        question: "t:solution/budgeting-for-couples.faqs.4.question",
        answer:
          "t:solution/budgeting-for-couples.faqs.4.answer",
      },
    ],
  },
  {
    slug: "budgeting-for-families",
    title: "t:solutions.budgeting-for-families.title",
    description:
      "t:solutions.budgeting-for-families.description",
    hero: "t:solutions.budgeting-for-families.hero",
    sourceMarkdown: familyBudgetingIntro,
    featuredGuideSlugs: [
      "how-to-create-a-family-budget",
      "monthly-family-budget-checklist",
      "budgeting-for-a-family-of-4",
      "family-emergency-fund-guide",
      "grocery-budget-for-families",
      "how-to-reduce-household-expenses",
      "family-financial-goals",
      "back-to-school-budget-guide",
    ],
    features: [
      "t:solutions.budgeting-for-families.features.0",
      "t:solutions.budgeting-for-families.features.1",
      "t:solutions.budgeting-for-families.features.2",
      "t:solutions.budgeting-for-families.features.3",
      "t:solutions.budgeting-for-families.features.4",
      "t:solutions.budgeting-for-families.features.5",
    ],
    faqs: [
      {
        question: "t:solution/budgeting-for-families.faqs.0.question",
        answer:
          "t:solution/budgeting-for-families.faqs.0.answer",
      },
      {
        question: "t:solution/budgeting-for-families.faqs.1.question",
        answer:
          "t:solution/budgeting-for-families.faqs.1.answer",
      },
      {
        question: "t:solution/budgeting-for-families.faqs.2.question",
        answer:
          "t:solution/budgeting-for-families.faqs.2.answer",
      },
      {
        question: "t:solution/budgeting-for-families.faqs.3.question",
        answer:
          "t:solution/budgeting-for-families.faqs.3.answer",
      },
      {
        question: "t:solution/budgeting-for-families.faqs.4.question",
        answer:
          "t:solution/budgeting-for-families.faqs.4.answer",
      },
    ],
  },
  {
    slug: "budgeting-for-freelancers",
    title: "t:solutions.budgeting-for-freelancers.title",
    description:
      "t:solutions.budgeting-for-freelancers.description",
    hero: "t:solutions.budgeting-for-freelancers.hero",
    sourceMarkdown: freelancersBudgetingIntro,
    featuredGuideSlugs: [
      "how-to-budget-as-a-freelancer",
      "budgeting-with-irregular-income",
      "how-to-track-business-expenses",
      "separating-business-and-personal-expenses",
      "emergency-fund-for-freelancers",
      "monthly-budget-checklist-for-freelancers",
      "cash-flow-management-for-freelancers",
    ],
    features: [
      "t:solutions.budgeting-for-freelancers.features.0",
      "t:solutions.budgeting-for-freelancers.features.1",
      "t:solutions.budgeting-for-freelancers.features.2",
      "t:solutions.budgeting-for-freelancers.features.3",
      "t:solutions.budgeting-for-freelancers.features.4",
      "t:solutions.budgeting-for-freelancers.features.5",
      "t:solutions.budgeting-for-freelancers.features.6",
      "t:solutions.budgeting-for-freelancers.features.7",
      "t:solutions.budgeting-for-freelancers.features.8",
      "t:solutions.budgeting-for-freelancers.features.9",
    ],
    faqs: [
      {
        question: "t:solution/budgeting-for-freelancers.faqs.0.question",
        answer:
          "t:solution/budgeting-for-freelancers.faqs.0.answer",
      },
      {
        question: "t:solution/budgeting-for-freelancers.faqs.1.question",
        answer:
          "t:solution/budgeting-for-freelancers.faqs.1.answer",
      },
      {
        question: "t:solution/budgeting-for-freelancers.faqs.2.question",
        answer:
          "t:solution/budgeting-for-freelancers.faqs.2.answer",
      },
      {
        question: "t:solution/budgeting-for-freelancers.faqs.3.question",
        answer:
          "t:solution/budgeting-for-freelancers.faqs.3.answer",
      },
      {
        question: "t:solution/budgeting-for-freelancers.faqs.4.question",
        answer:
          "t:solution/budgeting-for-freelancers.faqs.4.answer",
      },
      {
        question: "t:solution/budgeting-for-freelancers.faqs.5.question",
        answer:
          "t:solution/budgeting-for-freelancers.faqs.5.answer",
      },
    ],
  },
];

export const solutionGuides: SolutionGuide[] = [
  {
    categorySlug: "budgeting-for-individuals",
    slug: "how-to-start-budgeting",
    title: "t:solutions.budgeting-for-individuals--how-to-start-budgeting.title",
    excerpt:
      "t:solutions.budgeting-for-individuals--how-to-start-budgeting.excerpt",
    content: "t:solution/budgeting-for-individuals--how-to-start-budgeting.content",
    keywords: [
      "t:solutions.budgeting-for-individuals--how-to-start-budgeting.keywords.0",
      "t:solutions.budgeting-for-individuals--how-to-start-budgeting.keywords.1",
      "t:solutions.budgeting-for-individuals--how-to-start-budgeting.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-individuals",
    slug: "financial-goals-for-individuals",
    title: "t:solutions.budgeting-for-individuals--financial-goals-for-individuals.title",
    excerpt:
      "t:solutions.budgeting-for-individuals--financial-goals-for-individuals.excerpt",
    content: "t:solution/budgeting-for-individuals--financial-goals-for-individuals.content",
    keywords: ["t:solutions.budgeting-for-individuals--financial-goals-for-individuals.keywords.0", "t:solutions.budgeting-for-individuals--financial-goals-for-individuals.keywords.1", "t:solutions.budgeting-for-individuals--financial-goals-for-individuals.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-individuals",
    slug: "the-50-30-20-budget-rule",
    title: "t:solutions.budgeting-for-individuals--the-50-30-20-budget-rule.title",
    excerpt:
      "t:solutions.budgeting-for-individuals--the-50-30-20-budget-rule.excerpt",
    content: "t:solution/budgeting-for-individuals--the-50-30-20-budget-rule.content",
    keywords: ["t:solutions.budgeting-for-individuals--the-50-30-20-budget-rule.keywords.0", "t:solutions.budgeting-for-individuals--the-50-30-20-budget-rule.keywords.1", "t:solutions.budgeting-for-individuals--the-50-30-20-budget-rule.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-individuals",
    slug: "zero-based-budgeting",
    title: "t:solutions.budgeting-for-individuals--zero-based-budgeting.title",
    excerpt:
      "t:solutions.budgeting-for-individuals--zero-based-budgeting.excerpt",
    content: "t:solution/budgeting-for-individuals--zero-based-budgeting.content",
    keywords: [
      "t:solutions.budgeting-for-individuals--zero-based-budgeting.keywords.0",
      "t:solutions.budgeting-for-individuals--zero-based-budgeting.keywords.1",
      "t:solutions.budgeting-for-individuals--zero-based-budgeting.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-individuals",
    slug: "how-to-track-expenses",
    title: "t:solutions.budgeting-for-individuals--how-to-track-expenses.title",
    excerpt:
      "t:solutions.budgeting-for-individuals--how-to-track-expenses.excerpt",
    content: "t:solution/budgeting-for-individuals--how-to-track-expenses.content",
    keywords: ["t:solutions.budgeting-for-individuals--how-to-track-expenses.keywords.0", "t:solutions.budgeting-for-individuals--how-to-track-expenses.keywords.1", "t:solutions.budgeting-for-individuals--how-to-track-expenses.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-individuals",
    slug: "how-to-stop-overspending",
    title: "t:solutions.budgeting-for-individuals--how-to-stop-overspending.title",
    excerpt:
      "t:solutions.budgeting-for-individuals--how-to-stop-overspending.excerpt",
    content: "t:solution/budgeting-for-individuals--how-to-stop-overspending.content",
    keywords: ["t:solutions.budgeting-for-individuals--how-to-stop-overspending.keywords.0", "t:solutions.budgeting-for-individuals--how-to-stop-overspending.keywords.1", "t:solutions.budgeting-for-individuals--how-to-stop-overspending.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-individuals",
    slug: "building-an-emergency-fund",
    title: "t:solutions.budgeting-for-individuals--building-an-emergency-fund.title",
    excerpt:
      "t:solutions.budgeting-for-individuals--building-an-emergency-fund.excerpt",
    content: "t:solution/budgeting-for-individuals--building-an-emergency-fund.content",
    keywords: ["t:solutions.budgeting-for-individuals--building-an-emergency-fund.keywords.0", "t:solutions.budgeting-for-individuals--building-an-emergency-fund.keywords.1", "t:solutions.budgeting-for-individuals--building-an-emergency-fund.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-individuals",
    slug: "how-to-create-a-monthly-budget",
    title: "t:solutions.budgeting-for-individuals--how-to-create-a-monthly-budget.title",
    excerpt:
      "t:solutions.budgeting-for-individuals--how-to-create-a-monthly-budget.excerpt",
    content: "t:solution/budgeting-for-individuals--how-to-create-a-monthly-budget.content",
    keywords: ["t:solutions.budgeting-for-individuals--how-to-create-a-monthly-budget.keywords.0", "t:solutions.budgeting-for-individuals--how-to-create-a-monthly-budget.keywords.1", "t:solutions.budgeting-for-individuals--how-to-create-a-monthly-budget.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-couples",
    slug: "how-to-split-bills-fairly",
    title: "t:solutions.budgeting-for-couples--how-to-split-bills-fairly.title",
    excerpt:
      "t:solutions.budgeting-for-couples--how-to-split-bills-fairly.excerpt",
    content: "t:solution/budgeting-for-couples--how-to-split-bills-fairly.content",
    keywords: ["t:solutions.budgeting-for-couples--how-to-split-bills-fairly.keywords.0", "t:solutions.budgeting-for-couples--how-to-split-bills-fairly.keywords.1", "t:solutions.budgeting-for-couples--how-to-split-bills-fairly.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-couples",
    slug: "joint-vs-separate-bank-accounts",
    title: "t:solutions.budgeting-for-couples--joint-vs-separate-bank-accounts.title",
    excerpt:
      "t:solutions.budgeting-for-couples--joint-vs-separate-bank-accounts.excerpt",
    content: "t:solution/budgeting-for-couples--joint-vs-separate-bank-accounts.content",
    keywords: ["t:solutions.budgeting-for-couples--joint-vs-separate-bank-accounts.keywords.0", "t:solutions.budgeting-for-couples--joint-vs-separate-bank-accounts.keywords.1", "t:solutions.budgeting-for-couples--joint-vs-separate-bank-accounts.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-couples",
    slug: "financial-goals-for-couples",
    title: "t:solutions.budgeting-for-couples--financial-goals-for-couples.title",
    excerpt:
      "t:solutions.budgeting-for-couples--financial-goals-for-couples.excerpt",
    content: "t:solution/budgeting-for-couples--financial-goals-for-couples.content",
    keywords: ["t:solutions.budgeting-for-couples--financial-goals-for-couples.keywords.0", "t:solutions.budgeting-for-couples--financial-goals-for-couples.keywords.1", "t:solutions.budgeting-for-couples--financial-goals-for-couples.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-couples",
    slug: "wedding-budget-guide",
    title: "t:solutions.budgeting-for-couples--wedding-budget-guide.title",
    excerpt:
      "t:solutions.budgeting-for-couples--wedding-budget-guide.excerpt",
    content: "t:solution/budgeting-for-couples--wedding-budget-guide.content",
    keywords: ["t:solutions.budgeting-for-couples--wedding-budget-guide.keywords.0", "t:solutions.budgeting-for-couples--wedding-budget-guide.keywords.1", "t:solutions.budgeting-for-couples--wedding-budget-guide.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-couples",
    slug: "shared-credit-cards",
    title: "t:solutions.budgeting-for-couples--shared-credit-cards.title",
    excerpt:
      "t:solutions.budgeting-for-couples--shared-credit-cards.excerpt",
    content: "t:solution/budgeting-for-couples--shared-credit-cards.content",
    keywords: ["t:solutions.budgeting-for-couples--shared-credit-cards.keywords.0", "t:solutions.budgeting-for-couples--shared-credit-cards.keywords.1", "t:solutions.budgeting-for-couples--shared-credit-cards.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-couples",
    slug: "moving-in-together",
    title: "t:solutions.budgeting-for-couples--moving-in-together.title",
    excerpt:
      "t:solutions.budgeting-for-couples--moving-in-together.excerpt",
    content: "t:solution/budgeting-for-couples--moving-in-together.content",
    keywords: [
      "t:solutions.budgeting-for-couples--moving-in-together.keywords.0",
      "t:solutions.budgeting-for-couples--moving-in-together.keywords.1",
      "t:solutions.budgeting-for-couples--moving-in-together.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-couples",
    slug: "budgeting-after-having-a-baby",
    title: "t:solutions.budgeting-for-couples--budgeting-after-having-a-baby.title",
    excerpt:
      "t:solutions.budgeting-for-couples--budgeting-after-having-a-baby.excerpt",
    content: "t:solution/budgeting-for-couples--budgeting-after-having-a-baby.content",
    keywords: ["t:solutions.budgeting-for-couples--budgeting-after-having-a-baby.keywords.0", "t:solutions.budgeting-for-couples--budgeting-after-having-a-baby.keywords.1", "t:solutions.budgeting-for-couples--budgeting-after-having-a-baby.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-couples",
    slug: "saving-for-your-childrens-education",
    title: "t:solutions.budgeting-for-couples--saving-for-your-childrens-education.title",
    excerpt:
      "t:solutions.budgeting-for-couples--saving-for-your-childrens-education.excerpt",
    content: "t:solution/budgeting-for-couples--saving-for-your-childrens-education.content",
    keywords: ["t:solutions.budgeting-for-couples--saving-for-your-childrens-education.keywords.0", "t:solutions.budgeting-for-couples--saving-for-your-childrens-education.keywords.1", "t:solutions.budgeting-for-couples--saving-for-your-childrens-education.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-couples",
    slug: "building-an-emergency-fund",
    title: "t:solutions.budgeting-for-couples--building-an-emergency-fund.title",
    excerpt:
      "t:solutions.budgeting-for-couples--building-an-emergency-fund.excerpt",
    content: "t:solution/budgeting-for-couples--building-an-emergency-fund.content",
    keywords: ["t:solutions.budgeting-for-couples--building-an-emergency-fund.keywords.0", "t:solutions.budgeting-for-couples--building-an-emergency-fund.keywords.1", "t:solutions.budgeting-for-couples--building-an-emergency-fund.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-couples",
    slug: "household-expenses",
    title: "t:solutions.budgeting-for-couples--household-expenses.title",
    excerpt:
      "t:solutions.budgeting-for-couples--household-expenses.excerpt",
    content: "t:solution/budgeting-for-couples--household-expenses.content",
    keywords: ["t:solutions.budgeting-for-couples--household-expenses.keywords.0", "t:solutions.budgeting-for-couples--household-expenses.keywords.1", "t:solutions.budgeting-for-couples--household-expenses.keywords.2"],
  },
  {
    categorySlug: "budgeting-for-families",
    slug: "how-to-create-a-family-budget",
    title: "t:solutions.budgeting-for-families--how-to-create-a-family-budget.title",
    excerpt:
      "t:solutions.budgeting-for-families--how-to-create-a-family-budget.excerpt",
    content: "t:solution/budgeting-for-families--how-to-create-a-family-budget.content",
    keywords: [
      "t:solutions.budgeting-for-families--how-to-create-a-family-budget.keywords.0",
      "t:solutions.budgeting-for-families--how-to-create-a-family-budget.keywords.1",
      "t:solutions.budgeting-for-families--how-to-create-a-family-budget.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-families",
    slug: "monthly-family-budget-checklist",
    title: "t:solutions.budgeting-for-families--monthly-family-budget-checklist.title",
    excerpt:
      "t:solutions.budgeting-for-families--monthly-family-budget-checklist.excerpt",
    content: "t:solution/budgeting-for-families--monthly-family-budget-checklist.content",
    keywords: [
      "t:solutions.budgeting-for-families--monthly-family-budget-checklist.keywords.0",
      "t:solutions.budgeting-for-families--monthly-family-budget-checklist.keywords.1",
      "t:solutions.budgeting-for-families--monthly-family-budget-checklist.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-families",
    slug: "budgeting-for-a-family-of-4",
    title: "t:solutions.budgeting-for-families--budgeting-for-a-family-of-4.title",
    excerpt:
      "t:solutions.budgeting-for-families--budgeting-for-a-family-of-4.excerpt",
    content: "t:solution/budgeting-for-families--budgeting-for-a-family-of-4.content",
    keywords: [
      "t:solutions.budgeting-for-families--budgeting-for-a-family-of-4.keywords.0",
      "t:solutions.budgeting-for-families--budgeting-for-a-family-of-4.keywords.1",
      "t:solutions.budgeting-for-families--budgeting-for-a-family-of-4.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-families",
    slug: "family-emergency-fund-guide",
    title: "t:solutions.budgeting-for-families--family-emergency-fund-guide.title",
    excerpt:
      "t:solutions.budgeting-for-families--family-emergency-fund-guide.excerpt",
    content: "t:solution/budgeting-for-families--family-emergency-fund-guide.content",
    keywords: [
      "t:solutions.budgeting-for-families--family-emergency-fund-guide.keywords.0",
      "t:solutions.budgeting-for-families--family-emergency-fund-guide.keywords.1",
      "t:solutions.budgeting-for-families--family-emergency-fund-guide.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-families",
    slug: "grocery-budget-for-families",
    title: "t:solutions.budgeting-for-families--grocery-budget-for-families.title",
    excerpt:
      "t:solutions.budgeting-for-families--grocery-budget-for-families.excerpt",
    content: "t:solution/budgeting-for-families--grocery-budget-for-families.content",
    keywords: [
      "t:solutions.budgeting-for-families--grocery-budget-for-families.keywords.0",
      "t:solutions.budgeting-for-families--grocery-budget-for-families.keywords.1",
      "t:solutions.budgeting-for-families--grocery-budget-for-families.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-families",
    slug: "how-to-reduce-household-expenses",
    title: "t:solutions.budgeting-for-families--how-to-reduce-household-expenses.title",
    excerpt:
      "t:solutions.budgeting-for-families--how-to-reduce-household-expenses.excerpt",
    content: "t:solution/budgeting-for-families--how-to-reduce-household-expenses.content",
    keywords: [
      "t:solutions.budgeting-for-families--how-to-reduce-household-expenses.keywords.0",
      "t:solutions.budgeting-for-families--how-to-reduce-household-expenses.keywords.1",
      "t:solutions.budgeting-for-families--how-to-reduce-household-expenses.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-families",
    slug: "family-financial-goals",
    title: "t:solutions.budgeting-for-families--family-financial-goals.title",
    excerpt:
      "t:solutions.budgeting-for-families--family-financial-goals.excerpt",
    content: "t:solution/budgeting-for-families--family-financial-goals.content",
    keywords: [
      "t:solutions.budgeting-for-families--family-financial-goals.keywords.0",
      "t:solutions.budgeting-for-families--family-financial-goals.keywords.1",
      "t:solutions.budgeting-for-families--family-financial-goals.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-families",
    slug: "back-to-school-budget-guide",
    title: "t:solutions.budgeting-for-families--back-to-school-budget-guide.title",
    excerpt:
      "t:solutions.budgeting-for-families--back-to-school-budget-guide.excerpt",
    content: "t:solution/budgeting-for-families--back-to-school-budget-guide.content",
    keywords: [
      "t:solutions.budgeting-for-families--back-to-school-budget-guide.keywords.0",
      "t:solutions.budgeting-for-families--back-to-school-budget-guide.keywords.1",
      "t:solutions.budgeting-for-families--back-to-school-budget-guide.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-freelancers",
    slug: "how-to-budget-as-a-freelancer",
    title: "t:solutions.budgeting-for-freelancers--how-to-budget-as-a-freelancer.title",
    excerpt:
      "t:solutions.budgeting-for-freelancers--how-to-budget-as-a-freelancer.excerpt",
    content: "t:solution/budgeting-for-freelancers--how-to-budget-as-a-freelancer.content",
    keywords: [
      "t:solutions.budgeting-for-freelancers--how-to-budget-as-a-freelancer.keywords.0",
      "t:solutions.budgeting-for-freelancers--how-to-budget-as-a-freelancer.keywords.1",
      "t:solutions.budgeting-for-freelancers--how-to-budget-as-a-freelancer.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-freelancers",
    slug: "budgeting-with-irregular-income",
    title: "t:solutions.budgeting-for-freelancers--budgeting-with-irregular-income.title",
    excerpt:
      "t:solutions.budgeting-for-freelancers--budgeting-with-irregular-income.excerpt",
    content: "t:solution/budgeting-for-freelancers--budgeting-with-irregular-income.content",
    keywords: [
      "t:solutions.budgeting-for-freelancers--budgeting-with-irregular-income.keywords.0",
      "t:solutions.budgeting-for-freelancers--budgeting-with-irregular-income.keywords.1",
      "t:solutions.budgeting-for-freelancers--budgeting-with-irregular-income.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-freelancers",
    slug: "how-to-track-business-expenses",
    title: "t:solutions.budgeting-for-freelancers--how-to-track-business-expenses.title",
    excerpt:
      "t:solutions.budgeting-for-freelancers--how-to-track-business-expenses.excerpt",
    content: "t:solution/budgeting-for-freelancers--how-to-track-business-expenses.content",
    keywords: [
      "t:solutions.budgeting-for-freelancers--how-to-track-business-expenses.keywords.0",
      "t:solutions.budgeting-for-freelancers--how-to-track-business-expenses.keywords.1",
      "t:solutions.budgeting-for-freelancers--how-to-track-business-expenses.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-freelancers",
    slug: "separating-business-and-personal-expenses",
    title: "t:solutions.budgeting-for-freelancers--separating-business-and-personal-expenses.title",
    excerpt:
      "t:solutions.budgeting-for-freelancers--separating-business-and-personal-expenses.excerpt",
    content: "t:solution/budgeting-for-freelancers--separating-business-and-personal-expenses.content",
    keywords: [
      "t:solutions.budgeting-for-freelancers--separating-business-and-personal-expenses.keywords.0",
      "t:solutions.budgeting-for-freelancers--separating-business-and-personal-expenses.keywords.1",
      "t:solutions.budgeting-for-freelancers--separating-business-and-personal-expenses.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-freelancers",
    slug: "emergency-fund-for-freelancers",
    title: "t:solutions.budgeting-for-freelancers--emergency-fund-for-freelancers.title",
    excerpt:
      "t:solutions.budgeting-for-freelancers--emergency-fund-for-freelancers.excerpt",
    content: "t:solution/budgeting-for-freelancers--emergency-fund-for-freelancers.content",
    keywords: [
      "t:solutions.budgeting-for-freelancers--emergency-fund-for-freelancers.keywords.0",
      "t:solutions.budgeting-for-freelancers--emergency-fund-for-freelancers.keywords.1",
      "t:solutions.budgeting-for-freelancers--emergency-fund-for-freelancers.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-freelancers",
    slug: "monthly-budget-checklist-for-freelancers",
    title: "t:solutions.budgeting-for-freelancers--monthly-budget-checklist-for-freelancers.title",
    excerpt:
      "t:solutions.budgeting-for-freelancers--monthly-budget-checklist-for-freelancers.excerpt",
    content: "t:solution/budgeting-for-freelancers--monthly-budget-checklist-for-freelancers.content",
    keywords: [
      "t:solutions.budgeting-for-freelancers--monthly-budget-checklist-for-freelancers.keywords.0",
      "t:solutions.budgeting-for-freelancers--monthly-budget-checklist-for-freelancers.keywords.1",
      "t:solutions.budgeting-for-freelancers--monthly-budget-checklist-for-freelancers.keywords.2",
    ],
  },
  {
    categorySlug: "budgeting-for-freelancers",
    slug: "cash-flow-management-for-freelancers",
    title: "t:solutions.budgeting-for-freelancers--cash-flow-management-for-freelancers.title",
    excerpt:
      "t:solutions.budgeting-for-freelancers--cash-flow-management-for-freelancers.excerpt",
    content: "t:solution/budgeting-for-freelancers--cash-flow-management-for-freelancers.content",
    keywords: [
      "t:solutions.budgeting-for-freelancers--cash-flow-management-for-freelancers.keywords.0",
      "t:solutions.budgeting-for-freelancers--cash-flow-management-for-freelancers.keywords.1",
      "t:solutions.budgeting-for-freelancers--cash-flow-management-for-freelancers.keywords.2",
    ],
  },
];

export function findSolutionCategory(categorySlug: string) {
  return solutionCategories.find((category) => category.slug === categorySlug);
}

export function findSolutionGuide(categorySlug: string, solutionSlug: string) {
  return solutionGuides.find(
    (guide) =>
      guide.categorySlug === categorySlug && guide.slug === solutionSlug,
  );
}

export function getSolutionGuidesByCategory(categorySlug: string) {
  return solutionGuides.filter((guide) => guide.categorySlug === categorySlug);
}

export function getSolutionCategoryOverview() {
  return solutionCategories.map((category) => ({
    ...category,
    guideCount: getSolutionGuidesByCategory(category.slug).length,
  }));
}

// Listings translate these; FAQs and article bodies load on their own page.
export function summarizeSolutionCategory({
  faqs,
  sourceMarkdown,
  ...summary
}: SolutionCategory) {
  return {
    ...summary,
    guideCount: getSolutionGuidesByCategory(summary.slug).length,
  };
}

export function summarizeSolutionGuide({ content, ...summary }: SolutionGuide) {
  return summary;
}

export const solutionCategorySummaries = solutionCategories.map(
  summarizeSolutionCategory,
);

export const solutionGuideSummaries = solutionGuides.map(
  summarizeSolutionGuide,
);
