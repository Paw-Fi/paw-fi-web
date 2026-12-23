import * as React from "react";

import { formatDate } from "@/lib/utils";
import { Helmet } from "@dr.pogodin/react-helmet";
import { motion, useReducedMotion } from "framer-motion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { HomeHeader } from "@/components/index/header";
import { Timeline } from "@/components/ui/timeline";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Coins,
  ExternalLink,
  Landmark,
  Layers,
  Loader2,
  type LucideIcon,
} from "lucide-react";
import { useSearch } from "@tanstack/react-router";

interface InProgressItem {
  title: string;
  description: string;
  icon: LucideIcon;
  status: string;
  color: string;
  cta: { label: string; href: string };
}

const inProgressItems: InProgressItem[] = [
  {
    title: "Moneko Desktop",
    description:
      "Manage your finances on a bigger screen. Moneko Desktop is in beta testing, and you can open it in your browser.",
    icon: Layers,
    status: "In beta testing",
    color: "from-blue-500/20 to-violet-500/20",
    cta: { label: "Try the beta", href: "https://dashboard.moneko.io" },
  },
];

interface ChangelogEntryBase {
  title: string;
  date: string;
  version?: string;
  tags?: string[];
  description: string;
}

interface ChangelogGroup {
  title: string;
  items: string[];
}

type ChangelogEntry = ChangelogEntryBase &
  (
    | { items: string[]; sections?: never; groups?: never }
    | {
        items?: never;
        sections: { improvements: string[]; fixes: string[] };
        groups?: never;
      }
    | { items?: never; sections?: never; groups: ChangelogGroup[] }
  );

function getChangelogGroups(entry: ChangelogEntry): ChangelogGroup[] {
  if (entry.groups) return entry.groups;
  if (entry.sections) {
    return [
      {
        title: "Improvements & New Features",
        items: entry.sections.improvements,
      },
      { title: "Issues Fixed", items: entry.sections.fixes },
    ];
  }
  return [];
}

const mobileChangelogs: ChangelogEntry[] = [
  {
    title: "More Reliable Saving & Smarter Imports",
    date: "2026-12-23",
    version: "6.0.3",
    tags: ["Fix", "AI", "Import", "Pockets", "Recurring"],
    description:
      "Moneko 6.0.3 makes saving more reliable, brings Space selection back to AI entry, and improves imports, Pockets, and recurring payments.",
    sections: {
      improvements: [
        "Choose a Space again when adding an expense with AI",
        "Entries that couldn't be saved stay available to correct or discard. AI entries made offline are retried when you're back online",
        "File imports can find recurring payments, which you can review or import as separate transactions",
        "When a document's currency isn't clear, Moneko asks you to choose instead of assuming US dollars",
      ],
      fixes: [
        "File imports read amounts and currencies more accurately, including in Excel files",
        "Pocket changes, carry-over amounts, and plans save more reliably",
        "Deleting a recorded recurring payment makes it due again, and changes from other devices appear more reliably",
        "Editing transactions and recurring payments handles archived wallets and “No wallet” correctly",
        "Wallet balance changes and shared settlement totals are more reliable",
        "Dates and times follow your selected time zone more consistently",
        "Sign-out, Android notification capture, and bank sync are more reliable",
      ],
    },
  },
  {
    title: "A Reworked, Faster Moneko",
    date: "2026-12-16",
    version: "6.0.0",
    tags: ["Performance", "AI", "Feature", "Pockets", "Recurring"],
    description:
      "Moneko 6.0.0 has been reworked from the inside out, including the AI, so the app processes your data faster and AI expense analysis responds faster. It also brings Pockets that carry forward every month, recurring reminders, transfers between wallets in different currencies, and more reliable saving.",
    groups: [
      {
        title: "✨ New Features",
        items: [
          "A reworked Moneko, built for speed. We've reworked the app from the inside out, including the AI. Moneko now processes your data faster, and AI expense analysis responds faster",
          "Pockets now carry forward automatically every month, in personal and shared Spaces, so your budgets are already in place when a new month starts. You'll see a short note the first time you open Pockets",
          "Choose exactly which Pocket an expense counts in. Pick a Pocket when you log an expense with the AI button, by hand, or from a Pocket's own page, add or remove single expenses from a Pocket, and switch back to “Track automatically” whenever you like. An expense counts in one Pocket only, and Pockets no longer need categories",
          "Pockets now work across currencies. Expenses you add to a Pocket yourself count in any currency, converted at the rate on the day of the expense, and Moneko tells you when a total includes estimates or an expense can't be counted because no exchange rate is available",
          "Add recurring reminders for things that repeat. Reminders don't create transactions or change your balances, budgets, or reports. Mark them as done, undo it if you slip, and get a notification when one is due",
          "A clearer Recurring page, organized into All, Bills & subscriptions, Income, and Reminders, with a monthly overview. Tap the monthly total to see a breakdown by how often items repeat and by currency",
          "More control over recurring schedules: end a schedule after a set number of times or on a date, stop one while keeping its history, or change how it repeats from a future date",
          "Transfer money between wallets in different currencies. See a suggested exchange rate or enter your own, check the amounts sent and received, and add an optional fee that comes out of the sending wallet and counts as spending",
          "Moneko can remember a merchant's category. After you change a category, choose whether to remember it, and it will be filled in next time you add that merchant. Review or remove remembered categories in your category settings",
          "Invite people to a Space with a QR code that you can show, share, or download",
          "Settle up after leaving a Space. “Balances from Spaces you left” shows what you still owe or are owed by each person and lets you mark it as settled, without giving you access to anything else in that Space",
          "Send a diagnostic report straight from an error message with the new “Report issue” button",
        ],
      },
      {
        title: "🚀 Improvements",
        items: [
          "Faster loading. Transactions, reports, wallets, and recurring items load faster. Once a Space has been checked on your device, Home, Wallets, Reports, and search read from your device instead of waiting on the network",
          "More dependable offline use. Manual entries, edits, wallet changes, and transfers stay safely queued while you're offline and are sent in order when you're back. If a change is refused, you're told it was undone, and if one is held up for a while you'll see a “Not synced” label while it stays saved on your device",
          "Edits can't overwrite newer changes. If a transaction was changed on another device while you were editing, Moneko keeps the newer version and lets you know that some of your changes were not applied",
          "Smoother AI expense entry. A small activity indicator shows what's processing, needs attention, or has been added, so you can keep adding expenses while Moneko works. Success and warning feedback uses native haptics, and the receipt names the Pocket and wallet your expense was saved to once saving is confirmed",
          "Faster AI. Expense analysis for text, voice, and receipts has been reworked and responds faster",
          "Get a confirmation when a transaction you added is stored, showing the amount, Space, category, and Pocket or budget position, or one summary for a multi-item receipt. It works for transactions added in the app, Telegram, and WhatsApp",
          "A redesigned Create Space page makes the choice between Private and Shared clearer and shows how many Plus seats are left to share with members",
          "Your currency choice is now remembered separately for each Space and for Personal",
          "The Telegram and WhatsApp assistants are more reliable. They keep edits and deletes on the transaction you name, and tell you when a requested change wasn't confirmed or part of your message couldn't be answered",
          "Siri on iPhone now confirms the budget before changing it, and keeps your original question and period when it needs to ask a follow-up",
          "Notifications show category names in your language, and recurring reminders follow your own time zone and day. You no longer get reminders for schedules you've stopped or reminders you've completed",
          "File imports check for duplicates before anything is imported, and amounts such as 100.000 or 1.234 are read correctly for your currency",
          "Clearer messages when something can't be done. Telegram, WhatsApp, checkout, and support errors now show the real reason, and Plus-only actions such as AI Pocket plans, turning on capture, and bank sync open the Plus screen instead of a generic error",
        ],
      },
      {
        title: "🔄 What's Changed",
        items: [
          "Simpler default categories. Moneko now uses a shorter, clearer built-in list (for example, restaurants, takeout, and bars are now “Dining Out”), organized into groups and translated into 15 languages, with matching AI and budget template suggestions. Your existing transactions keep their categories",
          "AI logging now follows where you are. The Space picker inside the AI input is gone: entries go to the Space shown on Home, or to the Pocket you're viewing, and you can choose a wallet and an optional Pocket. If your text names a different wallet, or the wallet can't hold that currency, Moneko asks before saving",
          "Shared expenses are better protected. Only the person who added a shared expense, the Space owner, or a Space admin can change or delete it, and an expense that is part of a recorded settlement can no longer be deleted, nor can a wallet that holds one",
          "Private transactions stay private. Other members' private transactions no longer appear in shared lists, settle-up details, or notifications, and settle-up shows them as “Private transaction” with only your share",
          "A recurring schedule that has history can't be deleted. Stop it instead so your records stay intact. Editing a schedule now only affects future occurrences, and ones already due keep their original details",
          "“Full name” is now “Nickname”. Accounts without a name are asked what to call you, and your nickname is visible to people you share Spaces with",
          "Home opens on the current period each time you launch Moneko, and each account follows its own month start day",
          "If the Space an emailed import was meant for is no longer available to you, you now choose where to save it instead of it going to Personal. An email with more than 100 items to review is declined in full, and you'll get an email explaining how to import it in smaller parts",
          "Restoring an archived wallet now counts toward the free plan's wallet limit",
          "New Pockets start with manual allocation. If you add a Pocket before setting a budget, Moneko points you to set the budget first, and an edit pencil now sits beside the Pocket amount",
        ],
      },
      {
        title: "🐛 Bug Fixes",
        items: [
          "Fixed an issue where changing a transaction's category could fail and undo other changes saved with it, such as the amount, date, or wallet",
          "“Edit amount” on a wallet now lands on the balance you typed",
          "“Sync bank” on an expired bank login now asks you to reconnect, and linking a bank that's already connected opens that connection",
          "Editing a transaction that has no wallet no longer attaches your default wallet and changes its balance",
          "A retried wallet transfer is saved only once, even if the connection drops, and a late transfer edit no longer undoes a newer one",
          "A receipt photo is no longer lost when an expense fails to save and is retried",
          "Payments for recurring series created by file import or batch saving can be confirmed again. Undoing or editing a split recurring payment in a shared Space, and changing the amount of a shared recurring item that has a split, no longer fail",
          "Choosing “No wallet” on a recorded recurring payment now takes it out of the wallet, and upcoming recurring items no longer disappear from a Pocket's total after you log another expense",
          "An invitation that has already been used no longer says “Welcome aboard”. Only a Space's owner is offered Remove for members, and a refused removal is now reported",
          "Settle-up balances update correctly right after you delete a split expense",
          "A Space member can now edit a wallet whose custom logo was uploaded by someone else, and bank connection cards show the bank's logo",
          "Setting up starter Pockets in a second currency no longer overwrites Pockets you already have in another currency",
          "A retried import now counts rows saved by an earlier attempt as imported, and a retried email import review counts earlier saves as saved",
          "Android purchases made through Stripe now confirm properly instead of ending in “not activated”, and choosing UTC as your time zone now saves",
          "On iPhone, a capture refused for one Space no longer blocks later Siri and Wallet captures, Siri's spoken spending total counts spending only, and turning on notifications from Settings asks for permission correctly",
          "Moneko checks for a required update every time you return to the app, not just once",
        ],
      },
    ],
  },
  {
    title: "More Reliable Tracking & Everyday Fixes",
    date: "2026-12-03",
    version: "5.0.9",
    tags: ["Fix", "Pockets", "Household", "AI", "Wallet"],
    description:
      "Moneko 5.0.9 fixes an issue where saved expenses could disappear when reopening the app, along with improvements to shared expenses, pocket budgets, and everyday reliability.",
    sections: {
      improvements: [
        "AI quick logging now shows an animated receipt with clearer progress and save status",
        "AI expense analysis has been tuned to respond faster",
        "Adjust a pocket's carry-over amount and navigate between budget periods more easily",
        "Ask the Telegram or WhatsApp bot for an income-versus-spending chart",
      ],
      fixes: [
        "Fixed an issue where expenses you logged could disappear when you reopened the app",
        "Fixed an issue that prevented shared Spaces from being deleted",
        "Shared expenses now update more reliably when someone in your space adds or changes a transaction",
        "Settle-up balances refresh more reliably when shared expense splits change",
        "Fixed an issue that could prevent shared expenses from loading when merchant details were unavailable",
        "Fixed pocket carry-over calculations and month boundaries, including for custom financial months",
        "Pocket budget insights stay visible while refreshing, and you'll see an error if a budget change cannot be saved",
        "Fixed transaction export totals for refunds, transfers, and scheduled payments, and made exported spreadsheets easier to read",
        "Financial reports load wallet information more reliably",
        "Fixed a problem choosing a wallet for a recurring payment that didn't already have one, and made the confirmation screen safer to close",
        "Changes to transaction categories now appear after closing settings",
        "Fixed problems that could occur when rearranging pockets or choosing an action from a wallet menu as the list changes",
        "If choosing a merchant fails, the app now shows an error instead of letting the failure interrupt your flow",
        "App Lock recovery and the fallback from biometric unlock work more reliably",
        "Fixed camera and file selection issues when adding transactions, and made AI follow-up questions safer to close",
        "If you decline microphone access, the text entry screen no longer keeps asking automatically each time you open it",
        "Android notification capture is more reliable when the app is recreated",
        "Fixed issues with the transaction menu during navigation or sign-out, and with closing the iPhone transaction time picker",
        "Plan selection remains usable when subscription information cannot be loaded",
        "Telegram and WhatsApp better distinguish transfers between your own wallets from income and expenses",
        "Email sender verification is more reliable, and account emails use your chosen language more consistently",
      ],
    },
  },
  {
    title: "More Reliable Saves & Easier Entry",
    date: "2026-12-01",
    version: "5.0.8",
    tags: ["Fix", "AI", "Currency", "Accessibility", "UI"],
    description:
      "Moneko 5.0.8 makes AI transaction saves more reliable, simplifies manual entry, and adds support for more currencies.",
    sections: {
      improvements: [
        "Add a transaction manually directly from the transaction menu",
        "Added support for Bolivian boliviano (BOB), Kazakhstani tenge (KZT), Maldivian rufiyaa (MVR), Omani rial (OMR), and Uruguayan peso (UYU)",
      ],
      fixes: [
        "AI transactions waiting to be saved are recovered more reliably when you return to the app",
        "The bottom navigation stays visible while the transaction menu is open",
        "Transaction summaries show clearer totals by type and are easier to read with larger text",
        "Transaction category icons are now preserved more reliably",
      ],
    },
  },
  {
    title: "More Reliable Transactions & File Imports",
    date: "2026-11-24",
    version: "5.0.6",
    tags: ["Fix", "Import", "AI", "Reports", "Notifications"],
    description:
      "Moneko 5.0.6 makes transaction tracking more reliable, lets file imports continue in the background, and improves monthly spending guidance.",
    items: [
      "Fixed an issue where recently saved transactions could go missing while your transactions refresh",
      "File imports can continue in the background after the upload is accepted, with progress and results available in the app",
      "AI expenses can resume saving after an offline restart, and interrupted saves are retried more reliably",
      "Monthly reports now give more accurate safe-to-spend guidance when some pockets are over budget",
      "Financial data resets can resume safely if the app restarts before they finish",
      "Android transaction capture from notifications is more reliable, including after signing in or returning to the app",
    ],
  },
  {
    title: "Smarter AI Capture & Smoother Entry",
    date: "2026-11-09",
    version: "5.0.4",
    tags: ["AI", "Feature", "Voice", "Household", "Fix"],
    description:
      "Moneko 5.0.4 makes it easier to capture expenses from more places, even when you leave the app, while improving voice entry, shared invitations, and everyday reliability.",
    sections: {
      improvements: [
        "Analyze shared photos and files in the background and return with clear progress, results, or cancellation status",
        "Use native background analysis on iPhone and Android, with clearer status updates while Moneko processes an expense",
        "Hold to record voice entries with a smoother recording experience and helpful haptic feedback on iPhone",
        "Preview a household invitation before accepting it, with clearer details about the shared space and your access",
      ],
      fixes: [
        "Receipt camera capture now keeps your transaction entry open so you can continue reviewing the details",
        "Settlement suggestions now stay consistent with the amounts shown in the settle-up view",
        "Wallet choices load more smoothly across transaction, recurring, import, and wallet screens",
        "Onboarding progress is preserved when you open the plan selection screen",
      ],
    },
  },
  {
    title: "A Cleaner, More Modern Moneko",
    date: "2026-10-08",
    version: "5.0.0",
    tags: ["Design", "Feature", "Home", "Recurring", "Currency"],
    description:
      "Moneko 5.0.0 brings a cleaner, more modern look to the whole app, with new category icons that make spending categories easier to recognize. You’ll also get clearer budget guidance and more dependable transaction tracking.",
    sections: {
      improvements: [
        "Enjoy a cleaner, more modern look throughout the app, with pages that are easier to read and navigate",
        "New category icons make spending categories easier to recognize at a glance",
        "See your budget progress and get helpful spending suggestions from Home",
        "Ask Siri to add expenses and confirm unclear details before they are saved",
        "Choose when daily payments are due, confirm them from reminders, and get a nudge if one is overdue",
        "Verify trusted email senders, manage receipts from multiple addresses, and review them in Moneko or Moneko Desktop",
        "Drag to reorder wallet cards, and start a wallet with an amount you owe",
        "Track spending in Honduran lempiras (HNL), and see subscription prices that better reflect your local currency",
      ],
      fixes: [
        "Bank updates are less likely to disrupt recurring payments",
        "Transfers now appear in the right totals",
        "Pocket changes save more reliably",
        "Interrupted expense saves and Apple Pay captures can resume when you are back online",
        "Moneko checks merchant details more carefully, and you can clear a merchant it matched incorrectly",
        "Fixed notification issues and crashes when returning to the app or switching accounts",
        "Fixed Android widget links that opened the wrong screen. Balances in Android and iOS widgets now refresh more reliably, while the last saved balance stays visible if an update fails",
      ],
    },
  },
  {
    title: "A Faster, Smoother Moneko",
    date: "2026-10-01",
    version: "4.1.0",
    tags: ["Feature", "Wallet", "Recurring", "Performance", "Fix"],
    description:
      "Moneko 4.1.0 brings a faster, smoother experience across the app, with more dependable wallet updates, easier-to-review exports, and improvements to recurring payments.",
    items: [
      "Moneko feels faster: transaction history loads more smoothly, long lists are easier to browse, and your information refreshes more reliably when you return to the app",
      "Wallet balances now update more reliably after transfers, and recent changes are less likely to disappear while your data refreshes",
      "Choose a time for wallet transfers, and see transfer times more clearly in your activity",
      "Exported spreadsheets now include more helpful transaction details, making it easier to review and understand your spending",
      "Recurring payment confirmations are remembered more reliably, even if you retry or refresh the app",
      "Set recurring payments to end further in the future when you need a longer schedule",
      "Transaction history and recurring payment lists feel smoother to browse, with clearer grouping and more responsive updates",
      "Added Armenian Dram (AMD) support for tracking money in Armenia's currency",
      "iPhone Shortcuts now show a refreshed list of places to save transactions, and device notifications are more reliable",
    ],
  },
  {
    title: "Merchant Logos & iOS 27 Notification Capture",
    date: "2026-09-23",
    version: "4.0.0",
    tags: ["Feature", "Merchant", "Notifications", "Accessibility", "Currency"],
    description:
      "Moneko 4.0.0 adds AI-powered merchant logos and iOS 27 notification capture, alongside more flexible recurring transactions and a more consistent, accessible experience across the app.",
    items: [
      "Added merchant logo support: Moneko's AI can now analyze a transaction and find the relevant merchant logo, making your spending easier to recognize at a glance",
      "iPhone users on iOS 27 can set up a Shortcuts notification automation for selected apps and send supported completed transactions to Moneko",
      "Recurring transactions now support custom frequencies, giving you more flexibility for schedules that do not follow the standard options",
      "Improved the appearance across different pages to create a more consistent experience throughout Moneko",
      "Added Liquid Glass support for iOS 26 and above to bring a more modern look and feel to supported iPhones",
      "Added Moroccan Dirham (MAD) support and improved currency recognition across imported transactions, budgets, wallets, and payment analysis",
      "Improved accessibility for users who rely on larger text across dashboards, charts, transaction lists, wallets, pockets, recurring payments, household views, sign-in, and onboarding",
      "Fixed bugs and improved general stability across the app",
    ],
  },
  {
    title: "AI Budget Suggestions & Recurring Fixes",
    date: "2026-09-15",
    version: "3.1.1",
    tags: ["Feature", "AI", "Pockets", "Fix"],
    description:
      "Moneko 3.1.1 brings AI-powered budget suggestions for your pockets, so you can plan next month with confidence, and fixes several issues affecting recurring transactions and sign-in.",
    items: [
      "New AI budget suggestions for your pockets — review personalized recommendations and adjust your planned budgets for the month ahead",
      "Fixed an issue where recurring transactions could go missing from your lists",
      "Fixed a crash that could happen when closing the bulk recurring confirmation screen",
      "Verification codes now keep your place when you return to the app after switching away",
      "Added missing translations and improved the pockets review experience",
    ],
  },
  {
    title: "Smoother Transactions & Email Receipt Fixes",
    date: "2026-08-05",
    version: "3.0.5",
    tags: ["Fix", "Performance", "Email", "Wallet", "AI"],
    description:
      "Moneko 3.0.5 makes adding, editing, and deleting transactions noticeably faster, fixes incorrect wallet balances and duplicate recurring entries, and gives you a clearer way to confirm email receipts when the AI isn't sure.",
    items: [
      "When you forward an email receipt and the AI can't confidently read the details, you'll now see a few quick options to confirm the transaction yourself instead of a generic failure message",
      "Fixed an issue where duplicate recurring transactions could appear on the wallet details page",
      "Improved app performance and responsiveness when adding, editing, or deleting transactions",
      "Fixed an issue where wallet amounts on the wallets page could display incorrectly",
    ],
  },
  {
    title: "Recurring Tracking, Reports & More",
    date: "2026-07-29",
    version: "3.0.0",
    tags: ["Feature", "Recurring", "Reports", "Wallet", "AI"],
    description:
      "Moneko 3.0.0 makes recurring money management more powerful, gives you more ways to review your finances, and improves the reliability of everyday tracking.",
    items: [
      "Manage recurring transaction series, review their history, confirm upcoming or past occurrences, and import recurring schedules with clearer controls and smoother loading",
      "Manage recurring schedules and individual payments through the Telegram and WhatsApp AI bots, with richer financial insights",
      "Filter your home dashboard by a specific date period and browse reports from previous months",
      "Selected wallets can be excluded from analytics",
      "Added Moldovan Leu (MDL) and Mauritian Rupee (MUR), with improved currency recognition for imported transactions",
      "Improved recovery after an account reset, pocket budget limits, spending wallet protection, email imports, and transaction editing",
      "More reliable Android notification capture, plus refreshed loading states, navigation, theme styling, and translations",
    ],
  },
  {
    title: "More Reliable Tracking & Health Reports",
    date: "2026-07-15",
    version: "2.2.6",
    tags: ["Fix", "Notifications", "Performance", "Currency"],
    description:
      "This release makes automatic transaction capture more reliable, improves monthly health reports, and smooths out multi-currency experiences.",
    items: [
      "Android notification capture is now more reliable and avoids saving duplicate or invalid transactions",
      "Monthly health reports now load and display more consistently",
      "Recurring transactions work correctly when multiple currencies are selected",
      "Household subscription sharing is more reliable when members join or accept invitations",
      "Transaction currencies, wallets, recurring schedules, and shared expenses are handled more accurately",
      "General stability and performance improvements",
    ],
  },
  {
    title: "Your Financial Month, Your Way",
    date: "2026-07-13",
    version: "2.2.5",
    tags: ["Fix", "Wallet", "Household", "Performance", "UI"],
    description:
      "Choose when your financial month starts, with key fixes for settlements, wallets, and bank connections.",
    items: [
      "Reports, transactions, pockets, and wallets now follow your chosen month start day",
      "Settlement balances now update correctly after expenses change",
      "Connect Bank now appears for eligible users in the US and Canada",
      "Wallet balances and pocket budgets are now more accurate",
      "Logout is more reliable and no longer signs you out unexpectedly",
      "Pending Android payment notifications sync when you return to the app",
      "Dashboards and shared spaces refresh more smoothly",
    ],
  },
  {
    title: "Custom Logos, Budget Rollover & Wallet Cleanup",
    date: "2026-07-08",
    version: "2.2.4",
    tags: ["Feature", "Wallet", "Budget", "UI", "Fix"],
    description:
      "Make Moneko feel more personal with custom logos, automatically roll over unused pocket budgets, and permanently delete wallets you no longer need.",
    items: [
      "Personalize your wallets and pockets with custom logos for easier recognition",
      "Pocket budgets can now roll over unused funds to the next period when enabled, helping you build up your savings over time",
      "Permanently delete wallets you no longer need to keep your wallet list organized",
      "Improved bank sync reliability for smoother transaction imports",
      "Refined wallet and pocket cards with clearer visual feedback",
      "General bug fixes, stability improvements, and performance enhancements",
    ],
  },
  {
    title: "Enhanced Bank Sync & Authentication",
    date: "2026-06-28",
    version: "2.2.0",
    tags: ["Feature", "Bank", "Authentication"],
    description:
      "North America bank sync through Plaid plus new authentication security features.",
    items: [
      "Enable premium Plaid bank sync for supported US and Canadian banks",
      "Launch AppLock feature with secure biometric and passcode authentication",
      "Add multi-currency display support for viewing transactions in multiple currencies simultaneously",
      "Fix wallet transfer display issues and improve Android notification handling",
      "Enhance dark theme styling",
      "Resolve transaction display problems after saving receipts",
    ],
  },
  {
    title: "Receipt Display Fix",
    date: "2026-06-06",
    version: "2.1.4",
    tags: ["Receipts", "Fix", "UI"],
    description:
      "Saved receipts now appear correctly immediately after saving, providing a smoother and more reliable experience when managing your receipts.",
    items: [
      "Fixed an issue where saved receipts were not displayed immediately after saving",
      "Improved receipt syncing and display reliability",
      "General stability and performance improvements",
    ],
  },
  {
    title: "Wallet Transfer Fix & Faster Charts",
    date: "2026-06-02",
    version: "2.1.3",
    tags: ["Wallet", "Fix", "Performance", "UI"],
    description:
      "Wallet transfers now show up correctly in your transactions, and charts show a quick loading placeholder so the app never feels blank. We also stopped Android from saving the same payment notification twice.",
    items: [
      "Fixed an issue where wallet transfers weren't showing up correctly in your transactions",
      "Charts now show a quick loading placeholder so the app never feels blank while your data loads",
      "Smoother loading across your home dashboard, transactions, category details, daily financial details, and financial calendar",
      "Stopped Android from saving the same transaction twice when you get a payment notification",
      "General stability and performance improvements",
    ],
  },
  {
    title: "Smoother Scrolling & Smarter AI Input",
    date: "2026-05-29",
    version: "2.1.1",
    tags: ["Performance", "AI", "Fix"],
    description:
      "This release fixes transaction scrolling issues, boosts home page performance, and lets you pick a space and wallet before sending transactions to your AI bot.",
    items: [
      "Fixed transaction page scrolling bug for smoother navigation",
      "Fixed home page data loading issue",
      "AI input now lets you choose a space and wallet before saving",
      "Camera capture page redesigned for a cleaner experience",
    ],
  },
  {
    title: "Smarter AI Bot & New Currency",
    date: "2026-05-28",
    version: "2.1.0",
    tags: ["Feature", "Currency", "AI", "Automation"],
    description:
      "Command your AI bot on WhatsApp and Telegram to create spaces, invite members, and split expenses, and start fresh with a one-click data reset.",
    items: [
      "Enhanced AI bot for WhatsApp and Telegram with powerful new commands",
      "Ask the bot to create new shared spaces directly from chat",
      "Invite household members through the AI bot with simple commands",
      "Split expenses instantly by telling the bot who paid and how to divide",
      "One-click data reset feature to start fresh while preserving your account",
      "Added Macau Pataca (MOP) to supported currencies",
    ],
  },
  {
    title: "A New Era — Faster, Smarter, Works Offline",
    date: "2026-05-15",
    version: "2.0.0",
    tags: ["Performance", "Offline", "Speed", "UI"],
    description:
      "Our biggest update yet. Everything saves instantly, works offline, and loads faster. We rebuilt the engine so you spend less time waiting and more time tracking your money.",
    items: [
      "Everything saves instantly — it's that fast",
      "Your data stays available offline and syncs automatically when you're back online",
      "App loads faster and feels snappier across every screen",
      "New number pad makes entering amounts faster and easier",
      "Monthly Health Report for spending pace, budget safety, bill coverage, and month-end buffer",
    ],
  },
  {
    title: "New Currencies, Apple Family Sharing & Help Center",
    date: "2026-05-06",
    version: "1.6.1",
    tags: ["Feature", "Currency", "Family", "Support"],
    description:
      "This release adds multiple new currencies, introduces Apple Family Sharing support for shared subscriptions, and brings help center access directly in settings.",
    items: [
      "Added Costa Rican Colón (CRC) and CFA Franc BEAC (XAF) to supported currencies",
      "Apple Family Sharing support for shared plan subscriptions",
      "Help center link now available in Settings for direct support access",
      "General stability and performance improvements",
    ],
  },
  {
    title: "New Currencies, CSV Import Enhancements & Calendar Improvements",
    date: "2026-04-30",
    version: "1.6.0",
    tags: ["Feature", "Currency", "Import", "Widget"],
    description:
      "This release adds support for three new currencies, enhances CSV import with automatic language detection, improves the calendar widget with more details, and fixes various display issues.",
    items: [
      "Added currency support for COP, ETB, and XOF",
      "You can now replace receipt photos on your transactions",
      "CSV import now automatically detects and supports different languages",
      "Calendar widget now shows more detailed information",
      "Fixed home screen widget calculation issues on both iOS and Android",
      "Fixed pie chart display issues",
      "Minor UI refinements and stability improvements",
    ],
  },
  {
    title: "Algerian Dinar Support & Apple Pay Offline",
    date: "2026-04-27",
    version: "1.5.9",
    tags: ["Feature", "Currency", "Wallet"],
    description:
      "This release adds new currency support and enhances Apple Pay functionality",
    items: [
      "Added Algerian Dinar (DZD) to supported currencies",
      "Apple Pay now works in offline mode for faster transactions",
      "Improved import page with better transaction handling",
      "Merchant information is now captured for bank transactions",
      "General stability and performance improvements",
    ],
  },
  {
    title: "Email Capture, Export Date Range & Category Insights",
    date: "2026-04-22",
    version: "1.5.8",
    tags: ["Feature", "Import", "Export", "Analytics", "Wallet"],
    description:
      "This release introduces email receipt capture for effortless transaction logging, date range exports for better reporting, and includes wallet improvements.",
    items: [
      "Email capture feature to import transactions from email receipts automatically",
      "New category details page with spending metrics and insights",
      "Export transactions with a custom date range for easier reporting",
      "Merchant field now included in files import and export",
      "Custom split configuration for each shared space - decide default split percentage",
      "Improved wallet synchronization settings",
      "General stability and performance improvements",
    ],
  },
  {
    title: "Merchant field, CSV Import Upgrades & Performance",
    date: "2026-04-17",
    version: "1.5.7",
    tags: ["Feature", "Import", "Settlement", "Performance"],
    description:
      "This release introduces merchant transaction tracking, enhances CSV import reliability, reworks settlement features, and includes several performance improvements and bug fixes.",
    items: [
      "Track merchant details on your transactions",
      "Improved CSV import with better column detection and error handling",
      "Settlement feature rework for clearer shared expense tracking",
      "Fixed Apple Wallet synchronization issues",
      "Unified component styling across the app",
      "General stability and performance improvements",
    ],
  },
  {
    title: "CSV Import Fixes & Settlement Updates",
    date: "2026-04-12",
    version: "1.5.6",
    tags: ["Fix", "Import", "Settlement"],
    description:
      "This release fixes CSV import issues, improves recurring transaction handling in shared spaces, and includes several bug fixes.",
    items: [
      "Fixed recurring transactions not showing correctly in shared spaces",
      "Fixed crashlytics issue reporting",
      "Better currency synchronization in background",
    ],
  },
  {
    title: "Settlement Rework & Performance",
    date: "2026-04-10",
    version: "1.5.5",
    tags: ["Feature", "Settlement", "Performance"],
    description:
      "This release reworks the settlement feature for better shared expense tracking, improves app performance across key screens, and includes bug fixes.",
    items: [
      "Home page performance optimizations",
      "Pocket page loading improvements",
      "Wallet page performance enhancements",
      "Better Android bottom sheet display",
    ],
  },
  {
    title: "Wallets Feature, Faster Transactions & Better Pocket Budgeting",
    date: "2026-04-07",
    version: "1.5.4",
    tags: ["Feature", "Wallet", "Performance", "Budget"],
    description:
      "This release introduces the new Wallets feature for managing multiple payment cards, enhances spending visualization with redesigned breakdowns, improves data import reliability, and includes numerous performance and bug fixes.",
    items: [
      "New Wallets feature to manage multiple cards and bank accounts in one place",
      "Improved spending charts with clearer and easier-to-read visuals",
      "Faster transaction loading for smoother scrolling",
      "Quicker home page updates so your data stays fresh",
      "Fixed issue with recurring expenses not showing correctly in budgets",
      "More reliable CSV import, including fixes for crashes on Android",
      "New time filters (last month and last 3 months) for easy comparison",
      "Better visibility in dark mode for status bar text",
      "Fixed display issues with household member names",
      "Resolved problems with invite links",
      "Faster loading on the pockets page",
      "General performance and stability improvements",
    ],
  },
  {
    title: "Wallet & Apple Pay Integration Improvements",
    date: "2026-03-23",
    version: "1.5.0",
    tags: ["Feature", "Wallet", "Apple Pay"],
    description:
      "This release enhances wallet synchronization, adds Apple Wallet integration, and fixes various bugs related to budget calculations, payments, and data imports.",
    items: [
      "Added Apple Wallet integration for seamless payment card management",
      "Improved wallet synchronization across devices",
      "Fixed budget calculations to properly recalculate pocket amounts when total budget changes",
      "Resolved payment processing issues for more reliable transactions",
      "Enhanced CSV import functionality with better error handling",
      "Fixed Firebase synchronization issues",
      "Various UI improvements and bug fixes",
    ],
  },
  {
    title: "Thai Language Support & Recurring Improvements",
    date: "2026-03-11",
    version: "1.4.7",
    tags: ["Feature", "Currency", "Recurring", "Localization"],
    description:
      "This release introduces Thai language support, expands currency coverage, improves CSV imports, and adds a new 6-month option for recurring transactions while making transaction updates more reliable.",
    items: [
      "Thai language is now supported",
      "Add Nepalese Rupee (NPR) to supported currencies",
      "Enhanced CSV import with better column mapping and deduplication",
      "6-month frequency option added to recurring transactions",
      "Improved reliability for transaction updates and category changes",
      "Fixed pie chart legend display issues",
    ],
  },
  {
    title: "Custom Categories, Regional Support & Faster Currency Flow",
    date: "2026-03-03",
    version: "1.4.6",
    tags: ["Feature", "Customization", "Currency", "Fix"],
    description:
      "Version 1.4.6 gives you more control over categorization, expands regional currency support, and makes support and feedback easier from inside the app.",
    items: [
      "Create custom transaction categories with your own icons and styles",
      "Added Bangladesh Taka (BDT), Belize Dollar (BZD), and Zambian Kwacha (ZMW)",
      "Moneko AI is now smarter and more helpful",
      "Send feature requests and bug reports directly from Settings",
      "Currency selector and totals now refresh more reliably",
    ],
  },
  {
    title: "Telegram Sync, Siri Shortcuts & Quick Actions",
    date: "2026-02-23",
    version: "1.4.4",
    tags: ["Feature", "Integration", "iOS", "Android", "Fix"],
    description:
      "This release brings powerful automation with Telegram sync, Siri Shortcuts, and faster access to your most-used actions.",
    items: [
      "Connect Telegram to sync your Moneko data and receive notifications",
      "Use Siri Shortcuts to log expenses and check balances hands-free",
      "Long-press the home FAB button for quick access to frequent actions",
      "Quick-add menu now shows your most-used categories and amounts",
      "Transaction search became faster and more accurate",
      "Currency conversion rates were updated for better accuracy",
      "Fixed issues with recurring transaction reminders",
      "Resolved date display inconsistencies across time zones",
      "Improved import handling for CSV files with special characters",
      "Fixed crash when opening large transaction histories",
      "Settlement calculations now handle edge cases better",
      "Dark mode contrast was improved for better readability",
      "Performance improvements for faster app startup",
      "Released production mobile build 1.4.4+102",
    ],
  },
  {
    title: "Account Control, Timezone Accuracy & Reliability Upgrade",
    date: "2026-02-11",
    version: "1.4.2",
    tags: ["Feature", "Fix", "Timezone", "Privacy", "Stability"],
    description:
      "This release gives you stronger account control, clearer timezone behavior, and more reliable day-to-day tracking.",
    items: [
      "You can now delete your account in Settings with a safer confirmation flow",
      "A clear Danger Zone section makes sensitive account actions easier to find",
      "Account removal now shows clearer progress and signs you out cleanly",
      "Personal data is cleaned up more thoroughly after account deletion",
      "Timezone settings are easier to understand and manage",
      "You can choose to always follow your device timezone",
      "Dates now stay more consistent across expenses, income, goals, and recurring items",
      "We fixed cases where items could appear one day early or late",
      "Date filters and daily/monthly totals now feel more accurate",
      "Recent transaction dates and labels now better match expectations",
      "Adding and editing transactions now handles dates more reliably",
      "AI-assisted logging now understands dates more accurately",
      "If AI cannot confidently detect dates, the app gives clearer feedback",
      "Recurring schedules are more stable and less likely to drift",
      "Recurring pages and cards now show schedule details more clearly",
      "Notification reliability was improved in difficult permission situations",
      "Avatar updates now handle upload failures more gracefully",
      "Language coverage was expanded for these updates",
      "Released production mobile build 1.4.2+100",
    ],
  },
  {
    title: "Precision Group Settling & Android UI Polish",
    date: "2026-02-08",
    version: "1.4.1",
    tags: ["Fix", "Android", "Localization"],
    description:
      "Version 1.4.1 improves shared-settlement accuracy, fixes Android layout spacing, and expands language support in key user flows.",
    items: [
      "Shared-settlement totals are now more precise and trustworthy",
      "Settlement previews now align better with final outcomes",
      "Settlement breakdown screens are clearer and easier to follow",
      "Settlement suggestions feel faster and more responsive",
      "Android top spacing issues were fixed for cleaner alignment",
      "Plan price labels now use clearer monthly and yearly wording",
      "Dashboard interactions were polished for smoother gestures",
      "Onboarding was simplified to reduce friction",
      "Text input behavior and focus handling were improved",
      "Language support was expanded across settlement and onboarding",
      "New shared-expense wording is clearer in supported languages",
      "Released production mobile build 1.4.1+99",
    ],
  },
  {
    title: "Complete Aesthetic Overhaul & Overview Dashboard",
    date: "2026-02-07",
    version: "1.4.0",
    tags: ["Feature", "Redesign", "UI"],
    description:
      "A major visual redesign with a new overview experience, richer insights, and clearer day-to-day money tracking.",
    items: [
      "A new overview page now shows your financial picture at a glance",
      "Account trends and category breakdowns are clearer and easier to read",
      "Transactions now feel easier to scan with better daily grouping",
      "Date filters were expanded for faster time-range comparisons",
      "Recurring planning was improved for more predictable future schedules",
      "Month-end behavior is more reliable for repeating entries",
      "Budget templates were expanded for different lifestyles",
      "AI quick logging now handles multiple items more clearly",
      "Insight cards now provide clearer recommendations and alerts",
      "Import flow became easier with better preview and mapping guidance",
      "Plan selection and subscription screens were simplified",
      "Onboarding now gives clearer guidance for first-time setup",
      "Loading and processing states are easier to understand",
      "Visual consistency improved across cards, sections, and empty states",
      "Language coverage expanded across the new experience",
      "Released production mobile build 1.4.0+97",
    ],
  },
  {
    title:
      "Bank Connection Groundwork, Apple Sign-In, IAP, AI Scenario Planning",
    date: "2026-01-28",
    version: "1.3.9",
    tags: ["Feature", "Integration", "AI", "Bank"],
    description:
      "A major release focused on bank connection groundwork, simpler sign-in, smarter planning tools, and stronger shared-finance experiences.",
    items: [
      "Bank connection groundwork was expanded for supported regions",
      "Bank setup now adapts more smoothly based on regional availability",
      "Connection status and outcomes are clearer throughout the flow",
      "Apple Sign-In was added for faster, more secure login on iPhone",
      "Subscription purchase and restore flows were improved",
      "Plan selection now has clearer options and comparisons",
      "AI scenario planning lets you ask what-if money questions",
      "Scenario results now include clearer timelines and suggestions",
      "Voice input was added for faster transaction notes",
      "Budget templates were expanded for couples, families, and housemates",
      "Unequal split support was improved for shared expenses",
      "Shared-finance fairness and contribution visibility became much clearer",
      "Inviting others to a shared space became easier",
      "Currency support expanded to include more regions",
      "Recurring and quick-log experiences were refined",
      "Real-time updates are now more stable",
      "App icons and visuals were refreshed on mobile",
      "Onboarding was expanded with clearer step-by-step guidance",
      "Language coverage increased across newly added features",
      "Released production mobile build 1.3.9+95",
    ],
  },
  {
    title: "Spaces Feature & Partial Expense Split",
    date: "2026-01-16",
    version: "1.3.4",
    tags: ["Feature", "Expense Management", "Groups"],
    description:
      "Spaces help you separate money by life context, and partial split gives you flexible ways to share expenses fairly.",
    items: [
      "Create separate Spaces for personal, business, or travel money",
      "Move money between Spaces more easily",
      "Use independent budgets and reports for each Space",
      "Share Spaces with role-based permissions",
      "Split group expenses by exact amount or percentage",
      "Custom split controls make unequal sharing much easier",
      "Pocket and category flows were redesigned for faster use",
      "Dashboard and home screens better support Space-based workflows",
      "Regional support was expanded",
    ],
  },
  {
    title: "AI Scenario Planning, Audio Input, Onboarding Tour, Widgets",
    date: "2026-01-12",
    version: "1.3.3",
    tags: ["Feature", "AI", "Onboarding", "Widgets"],
    description:
      "This update introduced smarter planning tools, voice-friendly input, a guided tour, and richer home widgets.",
    items: [
      "Ask AI what-if questions to explore future money outcomes",
      "Save and revisit your planning scenarios",
      "Use voice input to log transaction notes faster",
      "A guided tour helps first-time users discover key features",
      "Home widgets were expanded and easier to customize",
      "Widget speed and reliability were improved on more screens",
      "Navigation and header experience became clearer",
      "Language updates were added for new features",
    ],
  },
  {
    title: "Dashboard Widgets, FAB Redesign, UI Rework",
    date: "2025-12-09",
    version: "1.3.0",
    tags: ["Feature", "UI", "Dashboard"],
    description:
      "A broad dashboard refresh with clearer widgets, faster quick actions, and stronger day-to-day money visibility.",
    items: [
      "Dashboard widgets were redesigned for clearer insights",
      "Net worth, budget progress, and recent activity views were improved",
      "Quick actions were redesigned for faster common tasks",
      "Importing from common file formats became easier and safer",
      "Home screen loading and refresh behavior was improved",
      "Category and color customization became easier to use",
      "Web compatibility and overall stability improved",
    ],
  },
  {
    title: "Remove Change Password, Minor Bug Fixes",
    date: "2025-12-06",
    version: "1.3.1",
    tags: ["Feature", "Fix", "Security"],
    description:
      "A cleanup release focused on smoother account handling, easier imports, and overall stability.",
    items: [
      "Password changes were moved to your sign-in account flow",
      "Import flow became easier with better file selection",
      "Mapping and duplicate prevention improved import confidence",
      "Homepage consistency was improved",
      "Recurring edit issues were resolved",
      "Dark mode visual consistency was improved",
      "General bug fixes across the app",
    ],
  },
  {
    title: "Pockets System & Adaptive Platform UI Migration",
    date: "2025-11-18",
    version: "1.2.0",
    tags: ["Feature", "UI", "Budget"],
    description:
      "A major budgeting milestone introducing Pockets and a full interface refresh for a better experience across devices.",
    items: [
      "Pockets introduced digital envelope budgeting",
      "Create multiple budget buckets for categories like food, rent, and fun",
      "Track each Pocket with clearer progress and low-balance signals",
      "Pocket details now include better activity visibility",
      "Navigation and core screens were redesigned for consistency",
      "The app now adapts better across phone, tablet, and web",
      "Theme behavior and visual polish were improved",
      "General bug fixes and web quality improvements",
    ],
  },
  {
    title: "Recurring Transactions, Savings Goals, Wallet Auth",
    date: "2025-11-17",
    version: "1.2.0",
    tags: ["Feature", "Recurring", "Goals", "Auth"],
    description:
      "This release introduced automation for recurring money flows, visual goals, wallet sign-in, and reminder tools.",
    items: [
      "Set recurring expenses and income with flexible schedules",
      "Edit, skip, or move recurring entries when plans change",
      "Savings goals were added with visual progress tracking",
      "Track contributions and goal milestones more clearly",
      "Wallet-based sign-in support was introduced",
      "Reminders were added for bills, limits, and shared payments",
      "Shared-expense screens and calculations were refined",
      "Web rollout and language support were expanded",
      "Brand visuals were refreshed across the app",
    ],
  },
  {
    title: "Household Mode, Reminders & Critical Stability",
    date: "2025-11-04",
    version: "1.1.0",
    tags: ["Feature", "Stability", "Household"],
    description:
      "A major stability release that introduced shared household finance features and resolved critical crash issues.",
    items: [
      "Household mode added shared finance spaces for families and partners",
      "Invite flows and member roles improved group collaboration",
      "Shared expenses and reminders became easier to manage",
      "Critical startup and crash issues were fixed across devices",
      "Launch reliability improved for first open and cold start",
      "Subscription and premium surfaces were introduced",
      "Multi-currency and regional support continued to expand",
      "Security and translation quality fixes were included",
    ],
  },
  {
    title: "Multi-Currency, Internationalization & Beta Release",
    date: "2025-10-21",
    version: "1.0.5",
    tags: ["Feature", "i18n", "Beta"],
    description:
      "This release prepared Moneko for broader global use with multi-currency support, language coverage, and stability improvements.",
    items: [
      "Multi-currency support was expanded for global use",
      "Currency display and conversion became clearer",
      "Large language expansion improved accessibility worldwide",
      "Regional visuals were improved",
      "Core transaction flow received stability improvements",
      "Early household groundwork was expanded",
      "Navigation and key screens were refined",
      "Brand identity updates were applied",
    ],
  },
  {
    title: "First Public Beta & Stable Release",
    date: "2025-10-18",
    version: "1.0.0",
    tags: ["Release", "Beta"],
    description:
      "The first public release of Moneko, delivering essential expense tracking, account access, and budgeting basics.",
    items: [
      "Launched on the App Store and Google Play",
      "Core expense tracking released with category and date support",
      "Create, edit, and delete transaction management added",
      "Basic budgeting and spending limits introduced",
      "Profile and account settings became available",
      "Google sign-in and cloud sync were enabled",
      "Offline-friendly caching support was added",
      "Subscription readiness was introduced",
    ],
  },
  {
    title: "Initial Application Setup - Flutter Foundation",
    date: "2025-05-12",
    version: "0.1.0",
    tags: ["Alpha", "Setup", "Foundation"],
    description:
      "The first foundation build of Moneko with core structure, navigation, theming, and early account features.",
    items: [
      "Initial app structure and core screens were created",
      "Early home and profile experiences were introduced",
      "Multi-screen navigation was set up",
      "Light and dark theme support was added",
      "Early design direction and user flows were established",
      "Authentication groundwork was integrated",
      "Data and state foundations were set up",
      "Project branding moved to Moneko",
    ],
  },
];

const desktopChangelogs: ChangelogEntry[] = [
  {
    title: "Smarter Imports & More Reliable Saving",
    date: "2026-12-23",
    version: "6.0.3",
    tags: ["Fix", "Import", "Pockets", "Recurring", "Household"],
    description:
      "Moneko Desktop 6.0.3 brings more control to Pockets and Spaces, smarter imports, and more reliable saving.",
    sections: {
      improvements: [
        "Adjust the amount a Pocket carries into the current month",
        "See settlement suggestions and send reminders to people in your Space",
        "File imports can find recurring payments, which you can review or import as separate transactions",
        "Change the merchant on multiple transactions at once, hide categories, and manage remembered category rules",
        "Entries that couldn't be saved stay available to correct or discard",
      ],
      fixes: [
        "File imports read amounts and currencies more accurately, including in Excel files",
        "Pocket plans, wallet balances, and offline changes are more reliable",
        "Only confirmed recurring payments count as spending",
        "Editing transactions and recurring payments handles archived wallets and “No wallet” correctly",
        "Dates and times follow your selected time zone more consistently",
      ],
    },
  },
  {
    title: "Desktop Beta Testing Begins",
    date: "2026-12-17",
    version: "6.0.2",
    tags: ["Release", "Beta"],
    description: "Beta testing of Moneko Desktop started with version 6.0.2.",
    items: [
      "Moneko Desktop is now in beta testing. Some things may still change or not work perfectly while we improve it",
    ],
  },
];

export function ChangelogRouteComponent() {
  const prefersReducedMotion = useReducedMotion();
  const { version: requestedVersion } = useSearch({ from: "/changelog" });
  const [platform, setPlatform] = React.useState("mobile");

  const sortedChangelogs = React.useMemo(
    () =>
      [...(platform === "desktop" ? desktopChangelogs : mobileChangelogs)].sort(
        (a, b) => {
          const dateA = new Date(a.date).getTime();
          const dateB = new Date(b.date).getTime();
          return dateB - dateA;
        },
      ),
    [platform],
  );

  const timelineData = React.useMemo(() => {
    return sortedChangelogs.map((changelog) => ({
      title: (
        <div className="flex flex-col gap-2">
          <time className="text-muted-foreground text-[10px] font-semibold tracking-[0.2em] uppercase sm:text-xs">
            {formatDate(new Date(changelog.date))}
          </time>
          {changelog.version && (
            <span className="border-border bg-card text-foreground/90 inline-flex w-fit items-center rounded-full border px-2.5 py-1 text-[11px] font-semibold tracking-wide shadow-sm">
              v{changelog.version}
            </span>
          )}
        </div>
      ),
      content: (
        <div
          id={
            changelog.version
              ? `changelog-version-${changelog.version}`
              : undefined
          }
          className="scroll-mt-24"
        >
          <Card
            className={`border-border/70 bg-card/80 group-hover:border-primary/20 relative overflow-hidden p-6 shadow-[0_10px_30px_-20px_hsl(var(--foreground)/0.35)] backdrop-blur-xl transition-all duration-300 sm:p-8 ${
              changelog.version === requestedVersion
                ? "ring-primary/50 ring-2"
                : ""
            }`}
          >
            <div className="via-foreground/20 pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent to-transparent" />
            <div className="flex flex-col gap-6">
              <header className="space-y-4">
                <h2 className="text-foreground max-w-[26ch] text-2xl font-semibold tracking-tight sm:text-3xl">
                  {changelog.title}
                </h2>
                {changelog.tags && changelog.tags.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {changelog.tags.map((tag) => (
                      <Badge
                        key={tag}
                        variant="secondary"
                        className="border-border/70 bg-secondary/50 text-secondary-foreground rounded-full border px-2.5 py-1 text-[11px] font-medium tracking-[0.04em]"
                      >
                        {tag}
                      </Badge>
                    ))}
                  </div>
                )}
              </header>

              <p className="text-muted-foreground max-w-[75ch] text-[15px] leading-7 sm:text-base">
                {changelog.description}
              </p>

              <Separator className="bg-border/70" />

              {changelog.items ? (
                <ul className="text-foreground/90 list-none space-y-3.5 pl-0 text-sm sm:text-[15px]">
                  {changelog.items.map((item, i) => (
                    <li key={i} className="group/item flex items-start gap-3.5">
                      <span className="border-primary/35 bg-primary/70 group-hover/item:bg-primary mt-[7px] h-2 w-2 shrink-0 rounded-sm border transition-colors" />
                      <span className="text-foreground/85 leading-6">
                        {item}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="space-y-6">
                  {getChangelogGroups(changelog)
                    .filter((section) => section.items.length > 0)
                    .map((section) => (
                      <section key={section.title} className="space-y-3">
                        <h3 className="text-foreground text-base font-semibold tracking-tight sm:text-lg">
                          {section.title}
                        </h3>
                        <ul className="text-foreground/90 list-none space-y-3.5 pl-0 text-sm sm:text-[15px]">
                          {section.items.map((item, i) => (
                            <li
                              key={i}
                              className="group/item flex items-start gap-3.5"
                            >
                              <span className="border-primary/35 bg-primary/70 group-hover/item:bg-primary mt-[7px] h-2 w-2 shrink-0 rounded-sm border transition-colors" />
                              <span className="text-foreground/85 leading-6">
                                {item}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ))}
                </div>
              )}
            </div>
          </Card>
        </div>
      ),
    }));
  }, [requestedVersion, sortedChangelogs]);

  React.useEffect(() => {
    if (!requestedVersion) return;

    const target = document.getElementById(
      `changelog-version-${requestedVersion}`,
    );
    target?.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "start",
    });
  }, [prefersReducedMotion, requestedVersion]);

  return (
    <>
      <Helmet>
        <title>Changelog | Moneko</title>
        <meta
          name="description"
          content="Track updates, features, and improvements."
        />
        <link rel="canonical" href="https://moneko.io/changelog" />
      </Helmet>

      <HomeHeader />

      <div className="bg-background selection:bg-primary/20 relative min-h-screen overflow-x-hidden">
        <div className="pointer-events-none fixed inset-0 z-0">
          <div className="absolute top-[-220px] left-1/2 h-[520px] w-[980px] -translate-x-1/2 rounded-full bg-[radial-gradient(circle_at_center,hsl(var(--primary)/0.14),transparent_62%)]" />
          <div className="absolute right-[-180px] bottom-[-240px] h-[460px] w-[460px] rounded-full bg-[radial-gradient(circle_at_center,hsl(var(--foreground)/0.08),transparent_70%)] blur-2xl" />
        </div>

        <div className="relative z-10 mx-auto max-w-6xl pt-20 pb-20 md:pt-24 lg:pt-28">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{
              duration: prefersReducedMotion ? 0 : 0.75,
              ease: "easeOut",
            }}
            className="mb-12 space-y-6 px-5 sm:px-8 lg:px-10"
          >
            <div className="mb-2 flex items-center gap-2.5">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500/70" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
              </span>
              <span className="text-muted-foreground text-xs font-semibold tracking-[0.2em] uppercase">
                Live Updates
              </span>
            </div>
            <h1 className="text-foreground max-w-[20ch] text-4xl font-semibold tracking-tight sm:text-5xl md:text-6xl">
              Moneko Product Changelog
            </h1>
            <p className="text-muted-foreground max-w-2xl text-base leading-7 sm:text-lg">
              We're constantly improving Moneko. Here's a timeline of our latest
              features, fixes, and improvements.
            </p>
          </motion.div>

          {/* In Progress Section — temporarily hidden */}
          {inProgressItems.length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.2, duration: 0.8 }}
              className="space-y-8"
            >
              <div className="flex items-center justify-between px-5 sm:px-8 lg:px-10">
                <div className="flex items-center gap-3">
                  <div>
                    <h2 className="text-foreground text-xl font-semibold tracking-tight">
                      In the Works
                    </h2>
                    <p className="text-muted-foreground text-sm">
                      What we're building right now
                    </p>
                  </div>
                </div>
              </div>

              <div className="no-scrollbar flex w-full snap-x snap-mandatory gap-5 overflow-x-auto px-5 sm:px-8 lg:px-10">
                {inProgressItems.map((item, index) => (
                  <motion.div
                    key={item.title}
                    initial={{ opacity: 0, scale: 0.95 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={{ delay: 0.3 + index * 0.1 }}
                    className="min-w-[280px] snap-start sm:min-w-[340px]"
                  >
                    <Card className="group border-border/40 bg-card/40 hover:border-primary/30 relative h-full overflow-hidden p-6 shadow-sm backdrop-blur-xl transition-all duration-300 hover:shadow-md">
                      <div
                        className={`absolute -top-8 -right-8 h-24 w-24 rounded-full bg-gradient-to-br ${item.color} blur-2xl transition-opacity group-hover:opacity-100`}
                      />

                      <div className="relative z-10 space-y-4">
                        <div className="flex items-center justify-between">
                          <div className="bg-background/80 border-border/50 flex h-12 w-12 items-center justify-center rounded-2xl border shadow-sm transition-transform group-hover:scale-110">
                            <item.icon className="text-foreground h-6 w-6" />
                          </div>
                          <Badge
                            variant="outline"
                            className="border-border/60 bg-background/50 text-[10px] font-medium tracking-wider uppercase backdrop-blur-md"
                          >
                            <Loader2 className="text-primary mr-1.5 h-3 w-3 animate-spin" />
                            {item.status}
                          </Badge>
                        </div>

                        <div className="space-y-2">
                          <h3 className="text-foreground/70 group-hover:text-foreground font-semibold tracking-tight transition-colors sm:text-lg">
                            {item.title}
                          </h3>
                          <p className="text-muted-foreground/70 group-hover:text-muted-foreground text-sm leading-relaxed transition-colors sm:text-[15px]">
                            {item.description}
                          </p>
                        </div>

                        <Button asChild size="sm">
                          <a
                            href={item.cta.href}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {item.cta.label}
                            <ExternalLink aria-hidden="true" />
                            <span className="sr-only">
                              (opens in a new tab)
                            </span>
                          </a>
                        </Button>
                      </div>
                    </Card>
                  </motion.div>
                ))}

                {/* Spacer for horizontal scroll padding on mobile */}
                <div className="min-w-[20px] sm:hidden" />
              </div>
            </motion.div>
          )}

          {/* New Clean Timeline Component */}
          <Tabs value={platform} onValueChange={setPlatform}>
            <TabsList aria-label="Changelog platform" className="mx-auto mt-12">
              <TabsTrigger value="mobile">Mobile updates</TabsTrigger>
              <TabsTrigger value="desktop">Desktop updates</TabsTrigger>
            </TabsList>
            <TabsContent value="mobile">
              <motion.div
                initial={prefersReducedMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: prefersReducedMotion ? 0 : 0.2 }}
              >
                <Timeline
                  data={timelineData}
                  className="[&>div>div:first-child]:pt-6 md:[&>div>div:first-child]:pt-10"
                />
              </motion.div>
            </TabsContent>
            <TabsContent value="desktop">
              <motion.div
                initial={prefersReducedMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: prefersReducedMotion ? 0 : 0.2 }}
              >
                <Timeline
                  data={timelineData}
                  className="[&>div>div:first-child]:pt-6 md:[&>div>div:first-child]:pt-10"
                />
              </motion.div>
            </TabsContent>
          </Tabs>

          {/* Footer Callout */}
          <motion.div
            initial={{ opacity: 0 }}
            whileInView={{ opacity: 1 }}
            viewport={{ once: true }}
            className="mt-16 px-5 pb-8 text-center sm:px-8 md:mt-20 lg:px-10"
          >
            <p className="text-muted-foreground text-sm leading-6">
              Have a feature request?{" "}
              <a
                href="mailto:hello@moneko.io"
                className="text-primary decoration-primary/30 hover:text-primary/80 font-medium underline underline-offset-4 transition-colors"
              >
                Send us an email
              </a>
            </p>
          </motion.div>
        </div>
      </div>
    </>
  );
}
