// Turns the figures of a year into the report. No clock, no network, no
// language: the same figures always give the same report.
import type { YearFacts } from "./facts.ts";
import { sum } from "./maths.ts";
import { type Figures, figuresOf, placeOf } from "./places.ts";
import { REPORT_VERSION, type Scene, type YearReport } from "./report.ts";
import {
  cashFlow,
  change,
  everything,
  firstMonths,
  firstPocket,
  missingPayments,
  normalMonth,
  planHeld,
  pocketsReady,
  revisitPocket,
  spaceScene,
  topCategory,
} from "./scenes.ts";

/** Fewer entries than this in the whole year: there is nothing to look back on. */
const ENOUGH_ENTRIES = 10;
/** Up to this length the Spaces also tell what their money went to. */
const ENOUGH_SCENES = 8;
/** Up to this length they tell how a Pocket of theirs did. */
const MOST_SCENES = 12;

/** Null when too little was recorded. */
export function buildReport(facts: YearFacts): YearReport | null {
  if (sum(facts.data.months.map((row) => row.own_entries)) < ENOUGH_ENTRIES) return null;

  const figures = figuresOf(facts);
  const scenes = scenesOf(figures);
  // A question or a next step alone is no look back.
  if (
    !scenes.some((scene) =>
      !["missing_payments", "first_pocket", "pockets_ready"].includes(scene.kind)
    )
  ) {
    return null;
  }
  return {
    version: REPORT_VERSION,
    year: facts.year,
    ownCategories: facts.own_categories.filter((name) =>
      [...facts.data.categories, ...facts.data.open].some((used) => used.category === name)
    ),
    monthStates: figures.monthStates,
    places: figures.places
      .filter((place) =>
        place.active.length > 0 || place.open.length > 0 ||
        // All that was there is a payment the user said they did not make.
        scenes.some((scene) => scene.place === place.id)
      )
      .map(placeOf),
    scenes,
  };
}

/** The strongest insight first, one action last. */
function scenesOf(figures: Figures): Scene[] {
  const { personal } = figures;
  const held = planHeld(figures, personal);
  const flow = [normalMonth(figures), cashFlow(figures)];
  const changed = change(figures);
  const where = topCategory(figures, personal);
  const insights = present(
    // Where the money went can be said of nearly every year. So it opens the
    // story only when there is hardly anything else.
    present([held, ...flow, changed]).length >= 2
      ? [held, ...flow, where, changed]
      : [where, held, ...flow, changed, firstMonths(figures)],
  );
  const question = missingPayments(figures);
  const total = everything(figures);
  const closing = revisitPocket(figures, held?.pocket.id ?? null) ??
    firstPocket(figures) ??
    pocketsReady(figures);
  const spaces = spaceScenes(figures, present([...insights, question, total, closing]).length);

  // The question comes second: nobody should be asked before they saw anything.
  return present(
    insights.length
      ? [insights[0]!, question, ...insights.slice(1), total, ...spaces, closing]
      : [total, ...spaces, question, closing],
  );
}

const present = (scenes: (Scene | null)[]): Scene[] => scenes.filter((scene) => scene !== null);

/** Every Space, the one with the most in it first. */
function spaceScenes(figures: Figures, others: number): Scene[] {
  const { facts, places, convert } = figures;
  const spaces = places
    .filter((place) => place.source !== null)
    .flatMap((place) => {
      const main = spaceScene(figures, place);
      const most = Math.max(sum(place.isWhole ? place.whole : place.own), sum(place.income));
      return main
        ? [{ place, main, weight: convert(most, place.currency, facts.currency) ?? 0 }]
        : [];
    })
    .sort((a, b) => b.weight - a.weight);
  let count = others + spaces.length;
  return spaces.flatMap(({ place, main }) => {
    const story: Scene[] = [main];
    const addBefore = (scene: Scene | null, most: number) => {
      if (!scene || scene.kind === main.kind || count >= most) return;
      story.splice(-1, 0, scene);
      count += 1;
    };
    addBefore(planHeld(figures, place), MOST_SCENES);
    addBefore(topCategory(figures, place), ENOUGH_SCENES);
    return story;
  });
}
