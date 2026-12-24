import { msg } from "../../../../i18n/format";
import type { HelpArticle } from "../../types";
import { productFacts } from "@/data/product-facts";

export const walletsArticle: HelpArticle = {
  id: "wallets",
  number: "3.4",
  slug: "how-to-use-wallets-moneko",
  title: "t:help.how-to-use-wallets-moneko.title",
  description:
    "t:help.how-to-use-wallets-moneko.description",
  categoryId: "budgeting-pockets",
  readTime: 6,
  keywords: [
    "t:help.how-to-use-wallets-moneko.keywords.0",
    "t:help.how-to-use-wallets-moneko.keywords.1",
    "t:help.how-to-use-wallets-moneko.keywords.2",
    "t:help.how-to-use-wallets-moneko.keywords.3",
    "t:help.how-to-use-wallets-moneko.keywords.4",
    "t:help.how-to-use-wallets-moneko.keywords.5",
    "t:help.how-to-use-wallets-moneko.keywords.6",
    "t:help.how-to-use-wallets-moneko.keywords.7",
    "t:help.how-to-use-wallets-moneko.keywords.8",
  ],
  faqItems: [
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.0.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.0.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.1.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.1.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.2.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.2.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.3.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.3.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.4.question",
      answer: "t:help/how-to-use-wallets-moneko.faqItems.4.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.5.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.5.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.6.question",
      answer: productFacts.walletCurrencies.statement,
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.7.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.7.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.8.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.8.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.9.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.9.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.10.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.10.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.11.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.11.answer",
    },
    {
      question: "t:help/how-to-use-wallets-moneko.faqItems.12.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.12.answer",
    },
    {
      question:
        "t:help/how-to-use-wallets-moneko.faqItems.13.question",
      answer:
        "t:help/how-to-use-wallets-moneko.faqItems.13.answer",
    },
  ],
  howToSteps: [
    {
      name: "t:help/how-to-use-wallets-moneko.howToSteps.0.name",
      text: "t:help/how-to-use-wallets-moneko.howToSteps.0.text",
    },
    {
      name: "t:help/how-to-use-wallets-moneko.howToSteps.1.name",
      text: "t:help/how-to-use-wallets-moneko.howToSteps.1.text",
    },
    {
      name: "t:help/how-to-use-wallets-moneko.howToSteps.2.name",
      text: "t:help/how-to-use-wallets-moneko.howToSteps.2.text",
    },
  ],
  videoId: "8LSJN9ka6a8",
  content: msg("help/how-to-use-wallets-moneko.content", { statement: productFacts.walletCurrencies.statement }),
};
