import type { HelpArticle } from "../../types";
import { productFacts } from "@/data/product-facts";

export const privacySecurityArticle: HelpArticle = {
  id: "privacy-security",
  number: "6.2",
  slug: "moneko-privacy-and-security-standards",
  title: "t:help.moneko-privacy-and-security-standards.title",
  description:
    "t:help.moneko-privacy-and-security-standards.description",
  categoryId: "security-privacy",
  readTime: 6,
  featured: true,
  keywords: [
    "t:help.moneko-privacy-and-security-standards.keywords.0",
    "t:help.moneko-privacy-and-security-standards.keywords.1",
    "t:help.moneko-privacy-and-security-standards.keywords.2",
    "t:help.moneko-privacy-and-security-standards.keywords.3",
    "t:help.moneko-privacy-and-security-standards.keywords.4",
    "t:help.moneko-privacy-and-security-standards.keywords.5",
    "t:help.moneko-privacy-and-security-standards.keywords.6",
  ],
  faqItems: [
    {
      question: "t:help/moneko-privacy-and-security-standards.faqItems.0.question",
      answer:
        "t:help/moneko-privacy-and-security-standards.faqItems.0.answer",
    },
    {
      question: "t:help/moneko-privacy-and-security-standards.faqItems.1.question",
      answer:
        "t:help/moneko-privacy-and-security-standards.faqItems.1.answer",
    },
    {
      question: "t:help/moneko-privacy-and-security-standards.faqItems.2.question",
      answer:
        "t:help/moneko-privacy-and-security-standards.faqItems.2.answer",
    },
    {
      question: "t:help/moneko-privacy-and-security-standards.faqItems.3.question",
      answer: productFacts.privacy.statement,
    },
    {
      question: "t:help/moneko-privacy-and-security-standards.faqItems.4.question",
      answer:
        "t:help/moneko-privacy-and-security-standards.faqItems.4.answer",
    },
    {
      question: "t:help/moneko-privacy-and-security-standards.faqItems.5.question",
      answer:
        "t:help/moneko-privacy-and-security-standards.faqItems.5.answer",
    },
    {
      question: "t:help/moneko-privacy-and-security-standards.faqItems.6.question",
      answer:
        "t:help/moneko-privacy-and-security-standards.faqItems.6.answer",
    },
  ],
  howToSteps: [
    {
      name: "t:help/moneko-privacy-and-security-standards.howToSteps.0.name",
      text: "t:help/moneko-privacy-and-security-standards.howToSteps.0.text",
    },
    {
      name: "t:help/moneko-privacy-and-security-standards.howToSteps.1.name",
      text: "t:help/moneko-privacy-and-security-standards.howToSteps.1.text",
    },
  ],
  content: "t:help/moneko-privacy-and-security-standards.content",
};
