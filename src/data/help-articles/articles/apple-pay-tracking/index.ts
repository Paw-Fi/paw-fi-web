import { msg } from "../../../../i18n/format";
import type { HelpArticle } from "../../types";
import appleShortcutsSetupVideo from "@assets/videos/apple-shortcuts-setup.mp4";

export const applePayTrackingArticle: HelpArticle = {
  id: "apple-pay-tracking",
  number: "2.4",
  slug: "automatically-track-apple-pay-transactions-moneko",
  title: "t:help.automatically-track-apple-pay-transactions-moneko.title",
  description:
    "t:help.automatically-track-apple-pay-transactions-moneko.description",
  categoryId: "automation-planning",
  readTime: 6,
  keywords: [
    "t:help.automatically-track-apple-pay-transactions-moneko.keywords.0",
    "t:help.automatically-track-apple-pay-transactions-moneko.keywords.1",
    "t:help.automatically-track-apple-pay-transactions-moneko.keywords.2",
    "t:help.automatically-track-apple-pay-transactions-moneko.keywords.3",
    "t:help.automatically-track-apple-pay-transactions-moneko.keywords.4",
    "t:help.automatically-track-apple-pay-transactions-moneko.keywords.5",
    "t:help.automatically-track-apple-pay-transactions-moneko.keywords.6",
    "t:help.automatically-track-apple-pay-transactions-moneko.keywords.7",
    "t:help.automatically-track-apple-pay-transactions-moneko.keywords.8",
  ],
  faqItems: [
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.0.question",
      answer:
        "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.0.answer",
    },
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.1.question",
      answer: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.1.answer",
    },
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.2.question",
      answer:
        "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.2.answer",
    },
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.3.question",
      answer:
        "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.3.answer",
    },
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.4.question",
      answer: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.4.answer",
    },
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.5.question",
      answer:
        "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.5.answer",
    },
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.6.question",
      answer: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.6.answer",
    },
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.7.question",
      answer: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.7.answer",
    },
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.8.question",
      answer: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.8.answer",
    },
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.9.question",
      answer:
        "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.9.answer",
    },
    {
      question: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.10.question",
      answer: "t:help/automatically-track-apple-pay-transactions-moneko.faqItems.10.answer",
    },
  ],
  howToSteps: [
    {
      name: "t:help/automatically-track-apple-pay-transactions-moneko.howToSteps.0.name",
      text: "t:help/automatically-track-apple-pay-transactions-moneko.howToSteps.0.text",
    },
    {
      name: "t:help/automatically-track-apple-pay-transactions-moneko.howToSteps.1.name",
      text: "t:help/automatically-track-apple-pay-transactions-moneko.howToSteps.1.text",
    },
    {
      name: "t:help/automatically-track-apple-pay-transactions-moneko.howToSteps.2.name",
      text: "t:help/automatically-track-apple-pay-transactions-moneko.howToSteps.2.text",
    },
    {
      name: "t:help/automatically-track-apple-pay-transactions-moneko.howToSteps.3.name",
      text: "t:help/automatically-track-apple-pay-transactions-moneko.howToSteps.3.text",
    },
    {
      name: "t:help/automatically-track-apple-pay-transactions-moneko.howToSteps.4.name",
      text: "t:help/automatically-track-apple-pay-transactions-moneko.howToSteps.4.text",
    },
  ],
  content: msg("help/automatically-track-apple-pay-transactions-moneko.content", { appleShortcutsSetupVideo: appleShortcutsSetupVideo }),
};
