import { msg } from "../../../../i18n/format";
import type { HelpArticle } from "../../types";
import notificationCaptureSetupImage from "@assets/videos/helps/ios27_transactions_notification_capture/notification_capture_setup.jpg";
import notificationCaptureSetupVideo from "@assets/videos/helps/ios27_transactions_notification_capture/notification_setup_videocc.mp4";

export const iosNotificationCaptureArticle: HelpArticle = {
  id: "ios-notification-capture",
  number: "2.6",
  slug: "automatically-track-transactions-from-iphone-notifications-moneko",
  title:
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.title",
  description:
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.description",
  categoryId: "automation-planning",
  readTime: 7,
  keywords: [
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.keywords.0",
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.keywords.1",
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.keywords.2",
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.keywords.3",
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.keywords.4",
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.keywords.5",
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.keywords.6",
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.keywords.7",
    "t:help.automatically-track-transactions-from-iphone-notifications-moneko.keywords.8",
  ],
  faqItems: [
    {
      question: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.0.question",
      answer:
        "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.0.answer",
    },
    {
      question: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.1.question",
      answer:
        "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.1.answer",
    },
    {
      question: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.2.question",
      answer:
        "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.2.answer",
    },
    {
      question: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.3.question",
      answer:
        "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.3.answer",
    },
    {
      question: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.4.question",
      answer:
        "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.4.answer",
    },
    {
      question: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.5.question",
      answer:
        "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.5.answer",
    },
    {
      question: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.6.question",
      answer:
        "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.6.answer",
    },
    {
      question:
        "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.7.question",
      answer:
        "t:help/automatically-track-transactions-from-iphone-notifications-moneko.faqItems.7.answer",
    },
  ],
  howToSteps: [
    {
      name: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.0.name",
      text: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.0.text",
    },
    {
      name: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.1.name",
      text: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.1.text",
    },
    {
      name: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.2.name",
      text: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.2.text",
    },
    {
      name: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.3.name",
      text: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.3.text",
    },
    {
      name: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.4.name",
      text: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.4.text",
    },
    {
      name: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.5.name",
      text: "t:help/automatically-track-transactions-from-iphone-notifications-moneko.howToSteps.5.text",
    },
  ],
  content: msg("help/automatically-track-transactions-from-iphone-notifications-moneko.content", { notificationCaptureSetupVideo: notificationCaptureSetupVideo, notificationCaptureSetupImage: notificationCaptureSetupImage }),
};
