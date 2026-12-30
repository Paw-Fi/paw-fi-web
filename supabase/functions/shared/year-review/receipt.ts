// What the yearly email shows of the review: one figure, what it is made of,
// and lines that stay open. Only figures that a slide shows as well, so nobody
// finds another number there.
import { createEmailTranslator } from "../automated-email-localization.ts";
import { formatLocalizedMoney } from "../currency-symbols.ts";
import { cleanName, createNotificationCopy } from "../notification-copy.ts";
import { sum, twoDigits } from "./maths.ts";
import { PERSONAL } from "./places.ts";
import {
  type CategoryName,
  type Cents,
  EATING_OUT,
  EVERYTHING_ELSE,
  type PlaceId,
  type Scene,
  type YearReport,
} from "./report.ts";

/** Texts can contain FSI, LRI and PDI, which keep names and amounts in order. */
export interface Receipt {
  /** Null: nothing in this review can be said in one line. */
  figure: Figure | null;
  /** What else there is to see. They say what it is about, not what it says. */
  open: string[];
}

export interface Figure {
  /** "You spent" */
  label: string;
  /** "€31,892" */
  value: string;
  /** What it is made of, the largest first. Empty: it is not a sum. */
  parts: { name: string; value: string; cents: Cents }[];
  /** What is in none of these parts. */
  rest: Cents;
}

/** What makes the best first look, in this order. Each can stand alone. */
const FIRST_LOOK: Scene["kind"][] = [
  "top_category",
  "everything",
  "normal_month",
  "plan_held",
  "change",
  "shared_balance",
  "space_cost",
  "private_kept",
];
const NEXT_STEPS: Scene["kind"][] = ["revisit_pocket", "first_pocket", "pockets_ready"];
const MOST_PARTS = 3;
/** Open lines before the one about the next step. */
const MOST_OPEN = 2;
/** Letters of a name that somebody typed. */
const LONGEST_NAME = 40;
const ABOUT = "≈\u00A0";

export function receiptOf(report: YearReport, language: string | null): Receipt {
  const { scenes } = report;
  const [first] = FIRST_LOOK
    .flatMap((kind) => scenes.filter((scene) => scene.kind === kind))
    .flatMap((scene) => {
      const figure = figureOf(scene, report, language);
      return figure ? [{ scene, figure }] : [];
    });

  const { t } = createEmailTranslator(language);
  const others = scenes.filter((scene) => scene !== first?.scene);
  const has = (kind: Scene["kind"]) => others.some((scene) => scene.kind === kind);
  // What makes people most curious comes first.
  const open = [
    has("change") && t("What changed"),
    has("normal_month") && t("A normal month"),
    has("everything") && t("The grand total"),
    has("plan_held") && t("Your best budget"),
    has("cash_flow") && t("Money left over"),
    others.some(isAboutSpace) && t("Your Spaces"),
    has("first_months") && t("Your first months"),
    has("missing_payments") && t("A question for you"),
  ].filter((line) => line !== false);
  const hasNextStep = scenes.some((scene) => NEXT_STEPS.includes(scene.kind));

  return {
    figure: first?.figure ?? null,
    open: [...open.slice(0, MOST_OPEN), ...(hasNextStep ? [t("Your next step")] : [])],
  };
}

/** A budget and a question have lines of their own. */
const isAboutSpace = ({ place, kind }: Scene) =>
  place !== null && place !== PERSONAL && kind !== "plan_held" && kind !== "missing_payments";

function figureOf(scene: Scene, report: YearReport, language: string | null): Figure | null {
  const { t, locale } = createEmailTranslator(language);

  const typed = (name: string) => `\u2068${cleanName(name, LONGEST_NAME) ?? name.trim()}\u2069`;
  const category = (name: CategoryName) => {
    if (report.ownCategories.includes(name)) return typed(name);
    return name === EATING_OUT
      ? t("Eating out")
      : createNotificationCopy(language).category(name) ?? name;
  };
  const placeName = (id: PlaceId | null) => {
    const place = report.places.find((one) => one.id === id);
    return !place || place.kind === "personal" ? t("Personal") : typed(place.name);
  };
  /** A whole amount, as on the slides. A small one keeps its cents. */
  const money = (cents: Cents, sign = cents < 0 ? "\u2212" : "") => {
    const size = Math.abs(cents);
    const whole = size < 1000 ? size : Math.round(size / 100) * 100;
    const amount = sign + formatLocalizedMoney(whole, scene.currency, locale);
    return locale === "ur" ? `\u2066${amount}\u2069` : amount;
  };

  const plain = (label: string, value: string): Figure => ({ label, value, parts: [], rest: 0 });
  const amount = (
    label: string,
    cents: Cents,
    all: { name: string; cents: Cents }[] = [],
  ): Figure => {
    const parts = all.slice(0, MOST_PARTS).map((part) => ({ ...part, value: money(part.cents) }));
    return {
      label,
      value: money(cents, scene.isAbout ? ABOUT : ""),
      parts,
      rest: parts.length ? cents - sum(parts.map((part) => part.cents)) : 0,
    };
  };
  // Where there is more than one place, the label says which one this is about.
  const hasPlaces = report.places.length > 1;
  const inPlace = (label: string) => hasPlaces ? `${placeName(scene.place)} · ${label}` : label;
  const youSpent = () => hasPlaces ? t("You spent in {0}", placeName(scene.place)) : t("You spent");
  const spentTogether = () => t("Spent together in {0}", placeName(scene.place));

  switch (scene.kind) {
    case "top_category":
      return amount(
        scene.isWhole ? spentTogether() : youSpent(),
        scene.total,
        scene.categories
          .filter((part) => part.category !== EVERYTHING_ELSE)
          .map((part) => ({ name: category(part.category), cents: part.cents })),
      );
    case "everything":
      return amount(
        // What nobody confirmed yet can only be added.
        scene.missing.length ? t("You spent at least") : t("You spent"),
        scene.total,
        scene.places.map((part) => ({ name: placeName(part.place), cents: part.cents })),
      );
    case "normal_month":
      return plain(inPlace(t("A normal month")), money(scene.normal, ABOUT));
    case "plan_held":
      return plain(
        inPlace(t("{0} stayed within budget", typed(scene.pocket.name))),
        t("{0} of {1} months", scene.kept, scene.months.length),
      );
    case "change": {
      const more = scene.after - scene.before;
      const difference = money(twoDigits(Math.abs(more)), more > 0 ? "+" : "\u2212");
      return plain(inPlace(category(scene.category)), ABOUT + t("{0} a month", difference));
    }
    case "shared_balance":
    case "space_cost": {
      // The slide says what is not in it. Here it would look like everything.
      const place = report.places.find((one) => one.id === scene.place);
      if (scene.missing.length || place?.withoutRate.length) return null;
      const cents = scene.share ?? scene.whole ?? 0;
      return cents > 0 ? amount(scene.share === null ? spentTogether() : youSpent(), cents) : null;
    }
    case "private_kept":
      return scene.costs > 0 ? amount(youSpent(), scene.costs) : null;
    default:
      return null;
  }
}
