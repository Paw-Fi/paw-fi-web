// What the yearly email shows of the review: only figures that are on a slide,
// in every language, and nothing private where a locked phone shows it. How it
// is sent is in year-in-review-postgres.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { YEAR_REVIEW_PICTURE, yearReviewEmail } from "../supabase/functions/shared/year-review/email.ts";
import { receiptOf } from "../supabase/functions/shared/year-review/receipt.ts";

const LANGUAGES = ["en", "de", "es", "fr", "it", "ja", "ko", "nl", "ru", "th", "uk", "ur", "vi", "zh", "zh_TW"];
const place = (id, kind, name) => ({ id, kind, name, others: [], currency: "EUR", isAbout: false, withoutRate: [], income: 0, balance: null });
const PERSONAL = place("personal", "personal", "");
const HOME = place("home", "shared", "Home");
const TRIP = place("trip", "private", "Trip");
const reportWith = (scenes, more = {}) =>
  ({ version: 1, year: 2026, ownCategories: [], monthStates: [], places: [PERSONAL], scenes, ...more });

const base = { place: "personal", currency: "EUR", isAbout: false };
const spent = {
  ...base, kind: "top_category", total: 3_189_249, expenses: 640, isWhole: false, isShare: false, joinedOn: null,
  categories: [["rent", 1_320_000], ["groceries", 548_651], ["eating out", 321_400], ["everything else", 999_198]]
    .map(([category, cents]) => ({ category, cents, coins: 1 })),
};
const all = {
  ...base, kind: "everything", place: null, total: 4_231_000, leftOut: [], missing: [],
  places: [["personal", 3_189_249], ["home", 720_000], ["trip", 321_751]].map(([place, cents]) => ({ place, cents, months: [] })),
};
const normal = { ...base, kind: "normal_month", normal: 248_000, months: [], oneOffs: [] };
const held = { ...base, kind: "plan_held", pocket: { id: "p", name: "Food" }, months: Array(12).fill({}), kept: 10 };
const change = { ...base, kind: "change", category: "eating out", months: [], since: 5, before: 18_012, after: 27_455 };
const cost = { ...base, kind: "space_cost", place: "home", share: 720_000, whole: 1_440_000, missing: [], alone: null };
const kept = { ...base, kind: "private_kept", place: "trip", income: 900_000, costs: 340_000, missing: [] };
const flow = { ...base, kind: "cash_flow", months: [], positive: 9 };
const first = { ...base, kind: "first_months", months: [], low: 90_000, high: 120_000 };
const question = { ...base, kind: "missing_payments", series: [], notPaid: [] };
const revisit = { ...base, kind: "revisit_pocket", pocket: { id: "q", name: "Fun" }, typical: 21_000, limit: 15_000 };
const ready = { ...base, kind: "pockets_ready", pockets: [] };

/** Without the characters that only keep a name or an amount in its direction. */
const plain = (text) => text.replaceAll("\u2066", "").replaceAll("\u2068", "").replaceAll("\u2069", "").replaceAll("\u00a0", " ");
const shown = (scenes, more, language = "en") => {
  const { figure, open } = receiptOf(reportWith(scenes, more), language);
  return {
    figure: figure && [figure.label, figure.value, ...figure.parts.flatMap(({ name, value }) => [name, value])].map(plain).join(" | "),
    rest: figure?.rest,
    open,
  };
};
const REVIEW = "https://dashboard.moneko.io/year-in-review/2026?from=email&lang=en";
const mailOf = (report, language = "en") =>
  yearReviewEmail({ report, language, link: REVIEW, unsubscribeLink: "https://moneko.io/unsubscribe?token=x" });
const digitsIn = (text) => [...text].filter((letter) => letter >= "0" && letter <= "9").join("");

test("one figure is told, with what it is made of", () => {
  const several = { places: [PERSONAL, HOME, TRIP] };
  const cases = [
    // The largest three, in whole units like on the slide. "Everything else" is no name.
    [[held, normal, spent], {}, "You spent | €31,892 | Rent | €13,200 | Groceries | €5,487 | Eating out | €3,214"],
    [[spent, all], several, "You spent in Personal | €31,892 | Rent | €13,200 | Groceries | €5,487 | Eating out | €3,214"],
    [[{ ...spent, place: "home" }], { places: [HOME] }, "You spent | €31,892 | Rent | €13,200 | Groceries | €5,487 | Eating out | €3,214"],
    // Where nothing is split, it is not the user's own part.
    [[{ ...spent, place: "home", isWhole: true }], { places: [HOME] }, "Spent together in Home | €31,892 | Rent | €13,200 | Groceries | €5,487 | Eating out | €3,214"],
    [[{ ...spent, isAbout: true, categories: spent.categories.slice(0, 1) }], {}, "You spent | ≈ €31,892 | Rent | €13,200"],
    [[held, all], several, "You spent | €42,310 | Personal | €31,892 | Home | €7,200 | Trip | €3,218"],
    // Planned payments nobody confirmed are not in it.
    [[{ ...all, missing: [{}] }], several, "You spent at least | €42,310 | Personal | €31,892 | Home | €7,200 | Trip | €3,218"],
    // A middle value, and rounded like the sentence on the slide: "about".
    [[held, normal], {}, "A normal month | ≈ €2,480"],
    [[change, held], {}, "Food stayed within budget | 10 of 12 months"],
    [[change], {}, "Eating out | ≈ +€94 a month"],
    [[{ ...change, category: "groceries", before: 72_012, after: 48_000 }], {}, "Groceries | ≈ −€240 a month"],
    // These are about one place only.
    [[normal], several, "Personal · A normal month | ≈ €2,480"],
    [[{ ...held, place: "home" }], several, "Home · Food stayed within budget | 10 of 12 months"],
    [[change], several, "Personal · Eating out | ≈ +€94 a month"],
    [[cost], several, "You spent in Home | €7,200"],
    [[{ ...cost, share: null }], several, "Spent together in Home | €14,400"],
    [[{ ...cost, share: 950 }], several, "You spent in Home | €9.50"],
    [[{ ...cost, kind: "shared_balance", other: "Alex", open: 5_000 }], several, "You spent in Home | €7,200"],
    [[kept], several, "You spent in Trip | €3,400"],
  ];
  for (const [scenes, more, expected] of cases) assert.equal(shown(scenes, more).figure, expected);

  assert.equal(shown([spent]).rest, spent.total - 1_320_000 - 548_651 - 321_400);
  assert.equal(shown([all], several).rest, 0);
});

test("without a figure that can stand alone, only the open lines are shown", () => {
  const several = { places: [PERSONAL, HOME, TRIP] };
  const cases = [
    [[first, question, ready], several, ["Your first months", "A question for you", "Your next step"]],
    // A part of nothing, or an amount that leaves something out, is no figure.
    [[{ ...cost, share: 0 }], several, ["Your Spaces"]],
    [[{ ...cost, missing: [{}] }], several, ["Your Spaces"]],
    [[cost], { places: [PERSONAL, { ...HOME, withoutRate: ["XAU"] }] }, ["Your Spaces"]],
    [[{ ...cost, share: null, whole: null }], several, ["Your Spaces"]],
    [[{ ...kept, costs: 0 }], several, ["Your Spaces"]],
    // What the months over the limit cost is not what the Pocket usually costs.
    [[revisit], {}, ["Your next step"]],
  ];
  for (const [scenes, more, open] of cases) assert.deepEqual(shown(scenes, more), { figure: null, rest: undefined, open });
});

test("what else there is stays open: the most interesting two, and the next step last", () => {
  const cases = [
    [[held, question, normal, flow, spent, change, revisit], ["What changed", "A normal month", "Your next step"]],
    [[spent, held, flow, all, cost, ready], ["The grand total", "Your best budget", "Your next step"]],
    [[spent, flow, cost, question], ["Money left over", "Your Spaces"]],
    // The figure is not promised a second time.
    [[normal, first], ["Your first months"]],
    // How a Pocket of a Space did is about the budget.
    [[spent, { ...held, place: "home" }], ["Your best budget"]],
    [[spent, { ...question, place: "trip" }], ["A question for you"]],
  ];
  for (const [scenes, open] of cases) assert.deepEqual(shown(scenes).open, open);
});

test("every language has the whole email, with the same figures", () => {
  const several = { places: [PERSONAL, HOME, TRIP] };
  const stories = [
    [spent, change, normal, all, revisit], [spent, held, flow, first], [all, question], [{ ...all, missing: [{}] }],
    [{ ...spent, isWhole: true, place: "home" }], [normal], [held], [change], [cost],
  ].map((scenes) => reportWith(scenes, several)).concat(reportWith([spent, cost, ready]));
  for (const report of stories) {
    const english = receiptOf(report, "en");
    for (const language of LANGUAGES) {
      const { figure, open } = receiptOf(report, language);
      // Only the marks between the thousands differ, and in "10 of 12" the order.
      assert.deepEqual(figure.parts.map((part) => digitsIn(part.value)), english.figure.parts.map((part) => digitsIn(part.value)));
      assert.deepEqual([...digitsIn(figure.value)].sort(), [...digitsIn(english.figure.value)].sort());
      assert.equal(open.length, english.open.length);

      const mail = mailOf(report, language);
      for (const { name, value } of [{ name: figure.label, value: figure.value }, ...figure.parts]) {
        assert(mail.text.includes(`\n${name}: ${value}\n`), `${language}: ${name}`);
      }
      const unknown = language === "ur" ? "؟" : "?";
      for (const line of open) {
        assert(mail.html.includes(`>${line} <`) && mail.text.includes(`\n${line}: ${unknown}\n`), `${language}: ${line}`);
      }
      for (const word of ["undefined", "NaN", "{0}", "{1}"]) {
        assert(!(mail.subject + mail.html + mail.text).includes(word), `${language}: ${word}`);
      }
      // On the page and on the content: Gmail drops the first.
      const inLanguage = ` lang="${language.replace("_", "-")}"${language === "ur" ? ' dir="rtl"' : ""}`;
      assert.equal(mail.html.split(inLanguage).length, 3, language);
      assert.equal(mail.html.split('dir="rtl"').length, language === "ur" ? 3 : 1);
    }
  }
});

test("a locked phone shows no figure: none is in the subject or in the preview", () => {
  for (const language of LANGUAGES) {
    const mail = mailOf(reportWith([spent, change, ready]), language);
    const start = mail.html.indexOf("display:none");
    const preview = mail.html.slice(mail.html.indexOf(">", start) + 1, mail.html.indexOf("&#8199;", start));
    assert(preview.length > 15, language);
    assert.deepEqual([digitsIn(mail.subject), digitsIn(preview)], ["2026", ""], language);
    // Test mode writes the first 100 letters into the log.
    assert(mail.text.indexOf(receiptOf(reportWith([spent]), language).figure.label) >= 100, language);
  }
});

test("a name somebody typed stays a name", () => {
  const name = `<a href="https://evil.test">Ünï</a>\nHome`;
  const report = reportWith([{ ...cost, currency: "ILS" }], { places: [PERSONAL, { ...HOME, name }] });
  const { html, text } = mailOf(report, "de");
  assert(html.includes("Deine Ausgaben in <span dir=\"auto\">&lt;a href=&quot;https://evil.test&quot;&gt;Ünï&lt;/a&gt; Home</span>"));
  assert(plain(text).includes(`Deine Ausgaben in <a href="https://evil.test">Ünï</a> Home: 7.200 ₪`));

  const long = shown([{ ...held, pocket: { id: "p", name: "Family 👨‍👩‍👧‍👦".repeat(20) } }]).figure;
  assert(long.length < 200 && long.includes("…"), "a long one is cut");
  // A category of their own is not translated, also when it has a known name.
  const own = shown([{ ...change, category: "rent" }], { ownCategories: ["rent"] }, "de").figure;
  assert.equal(own, "rent | ≈ +94 € im Monat");
});

test("the amounts keep their direction in Urdu, and a refund does not break the bar", () => {
  const mail = mailOf(reportWith([change]), "ur");
  assert(mail.html.includes('<span dir="ltr">+€94</span>'));
  const refunded = { ...all, total: 3_100_000, places: [all.places[0], { place: "home", cents: 1_000, months: [] }, { place: "trip", cents: -90_249, months: [] }] };
  const { html } = mailOf(reportWith([refunded], { places: [PERSONAL, HOME, TRIP] }));
  assert(html.includes("−€902"));
  assert(!html.includes("width:-") && !html.includes("width:NaN"));
});

test("everything leads to the review, and the picture is in the email itself", () => {
  const { html, text } = mailOf(reportWith([spent, change, normal, ready]));
  const links = [...html.matchAll(/ href="([^"]+)"/g)].map((match) => match[1]);
  // The picture, three open lines and the button. Then the way out.
  const out = "https://moneko.io/unsubscribe?token=x";
  assert.deepEqual(links, [...Array(5).fill(REVIEW.replace("&", "&amp;")), out]);
  assert(text.includes(`\n${REVIEW}\n`) && text.endsWith(out));
  assert.deepEqual([...html.matchAll(/ src="([^"]+)"/g)].map((match) => match[1]), [`cid:${YEAR_REVIEW_PICTURE.content_id}`]);
  assert.equal(YEAR_REVIEW_PICTURE.content_type, "image/gif");
  assert.equal(Buffer.from(YEAR_REVIEW_PICTURE.content, "base64").subarray(0, 6).toString(), "GIF89a");
  // Gmail cuts an email off behind 102 kB.
  assert(html.length < 30_000, `${html.length} letters`);
});
