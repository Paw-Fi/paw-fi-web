// The public calculators show numbers people plan with. These fill in the
// production forms the way a visitor does, read the number that is shown, and
// check by saving or paying it period by period that it does what it says
// (audit M-33, S-W4).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { inEnglish, translator } from "./support/i18n.mjs";

/** Opens a calculator page component and keeps its state like React does. */
function open(file, name) {
  const states = new Map();
  let own;
  let slot;
  const react = {
    useState(initial) {
      const mine = own;
      const index = slot++;
      mine[index] ??= {
        value: typeof initial === "function" ? initial() : initial,
      };
      return [
        mine[index].value,
        (next) => {
          const { value } = mine[index];
          mine[index].value = typeof next === "function" ? next(value) : next;
        },
      ];
    },
    useMemo: (make) => make(),
    useEffect() {},
    useId() {
      own.id ??= `field-${states.size}`;
      return own.id;
    },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const chart = (props) => ({ type: "chart", props });
  const modules = {
    react: { ...react, default: react },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "@/i18n/react": {
      useT: translator,
      useLocale: () => "en",
      useLocalized: (value) => JSON.parse(inEnglish(JSON.stringify(value))),
    },
    "@/i18n/locales": { getLocaleInfo: () => ({ intl: "en-US" }) },
    "@/components/ui/line-chart": { LineChart: chart },
  };
  const compiled = ts.transpileModule(
    readFileSync(
      new URL(`../src/components/calculators/${file}`, import.meta.url),
      "utf8",
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  const exports = {};
  runInNewContext(compiled, {
    exports,
    require: (path) =>
      modules[path] ?? new Proxy({}, { get: (_target, key) => key }),
  });

  const draw = (node, path = "") => {
    if (Array.isArray(node))
      return node.flatMap((child, i) =>
        draw(child, `${path}.${child?.key ?? i}`),
      );
    if (node == null || typeof node === "boolean") return [];
    if (typeof node !== "object") return [String(node)];
    if (typeof node.type === "function") {
      const place = `${path}/${node.type.name}`;
      if (!states.has(place)) states.set(place, []);
      own = states.get(place);
      slot = 0;
      return draw(node.type(node.props), place);
    }
    const children = draw(node.props.children, `${path}/${node.type}`);
    return [{ ...node, children }];
  };
  const all = (nodes = draw(jsx(exports[name], {}))) =>
    nodes.flatMap((node) =>
      typeof node === "string" ? [] : [node, ...all(node.children)],
    );
  const textOf = (node) =>
    typeof node === "string" ? node : node.children.map(textOf).join("");
  const find = (matches, what) => {
    const found = all().find(matches);
    assert.ok(found, `${what} is on the page`);
    return found;
  };
  return {
    /** Types into, or picks from, the field with this label. */
    fill(label, value) {
      const labelled = find(
        (node) => node.type === "label" && textOf(node).startsWith(label),
        label,
      );
      const field = labelled.props.htmlFor
        ? find((node) => node.props.id === labelled.props.htmlFor, label)
        : all(labelled.children).find((node) => node.props.onChange);
      field.props.onChange({
        target: { name: field.props.name, value: String(value) },
      });
    },
    press: (text) =>
      find(
        (node) => node.type === "button" && textOf(node).endsWith(text),
        text,
      ).props.onClick(),
    submit: () =>
      find((node) => node.type === "form", "the form").props.onSubmit({
        preventDefault() {},
      }),
    text: () => textOf({ children: draw(jsx(exports[name], {})) }),
    line: () => [
      ...find((node) => node.type === "chart", "the chart").props.datasets[0]
        .data,
    ],
  };
}

const close = (actual, expected, tolerance, message) =>
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message}: ${actual} instead of ${expected}`,
  );
/** The number that stands before `after` in the text of the page. */
const shown = (text, before, after) => {
  const start = text.lastIndexOf(before);
  assert.notEqual(start, -1, `"${before}" is shown in: ${text}`);
  const rest = text.slice(start + before.length);
  return Number(rest.slice(0, rest.indexOf(after)).replaceAll(/[$,]/g, ""));
};

for (const [compounding, compoundings] of [
  ["monthly", 12],
  ["annually", 1],
])
  for (const [frequency, payments] of [
    ["month", 12],
    ["year", 1],
  ])
    test(`the required return rate reaches the goal with a contribution every ${frequency} and ${compounding} compounding`, () => {
      const page = open(
        "investment/investment-calculator.tsx",
        "InvestmentCalculator",
      );
      page.press("Return Rate");
      page.fill("Contribution", 200);
      page.fill("Contribution Frequency", frequency);
      page.fill("Compounding", compounding);
      const rate = shown(page.text(), "Required Return Rate", "%");
      let balance = 10000;
      for (let i = 0; i < 10 * compoundings; i++)
        balance =
          balance * (1 + rate / 100 / compoundings) +
          (200 * payments) / compoundings;
      close(balance, 50000, 50, `the goal at ${rate} % a year`);
      close(page.line().at(-1), 50000, 1, "the end of the chart");
    });

test("the required return rate of the example on the page is 5.73 % a year", () => {
  const page = open(
    "investment/investment-calculator.tsx",
    "InvestmentCalculator",
  );
  page.press("Return Rate");
  assert.match(page.text(), /5\.73%per year/);
});

test("a goal far beyond the start still shows the rate that reaches it", () => {
  const page = open(
    "investment/investment-calculator.tsx",
    "InvestmentCalculator",
  );
  page.press("Return Rate");
  page.fill("Starting Amount", 1000);
  page.fill("Target Amount", 1000000);
  page.fill("Years", 20);
  page.fill("Contribution", 0);
  assert.match(page.text(), /35\.04%per year/);
});

test("a goal that needs a very high return shows the rate that reaches it", () => {
  const page = open(
    "investment/investment-calculator.tsx",
    "InvestmentCalculator",
  );
  page.press("Return Rate");
  page.fill("Starting Amount", 100);
  page.fill("Target Amount", 1000000);
  page.fill("Contribution", 0);
  const rate = shown(page.text(), "Required Return Rate", "%");
  close(
    100 * (1 + rate / 100 / 12) ** 120,
    1000000,
    500,
    `the goal at ${rate} % a year`,
  );
  close(page.line().at(-1), 1000000, 1, "the end of the chart");
});

test("a goal that the contributions reach alone needs no return", () => {
  const page = open(
    "investment/investment-calculator.tsx",
    "InvestmentCalculator",
  );
  page.press("Return Rate");
  page.fill("Target Amount", 10000 + 10 * 12 * 200);
  assert.match(page.text(), /Required Return Rate0\.00%per year/);
});

test("a goal that no return reaches shows no rate", () => {
  const page = open(
    "investment/investment-calculator.tsx",
    "InvestmentCalculator",
  );
  page.press("Return Rate");
  // The only deposit comes at the end of the year: nothing is there to grow.
  page.fill("Starting Amount", 0);
  page.fill("Years", 1);
  page.fill("Compounding", "annually");
  assert.match(page.text(), /Required Return Rate–per year/);
  // Nothing is paid in at all, and an empty goal.
  page.fill("Contribution", 0);
  page.fill("Years", 10);
  assert.match(page.text(), /Required Return Rate–per year/);
  page.fill("Contribution", 200);
  page.fill("Target Amount", "");
  assert.match(page.text(), /Required Return Rate–per year/);
});

for (const [compounding, compoundings] of [
  ["annually", 1],
  ["quarterly", 4],
  ["monthly", 12],
  ["daily", 365],
])
  for (const [frequency, payments, label] of [
    ["month", 12, "per month."],
    ["year", 1, "per year."],
  ])
    test(`the amount to save per ${frequency} reaches the goal with ${compounding} compounding`, () => {
      const page = open(
        "saving-goals/saving-goals-calculator.tsx",
        "SavingGoalsCalculator",
      );
      page.fill("Compounding", compounding);
      page.fill("Contribution Frequency", frequency);
      page.submit();
      const amount = shown(page.text(), "you need to save ", ` ${label}`);
      // One deposit at the end of every month or year, as the sentence says.
      const growth = (1 + 0.05 / compoundings) ** (compoundings / payments);
      let balance = 1000;
      for (let i = 0; i < 5 * payments; i++)
        balance = balance * growth + amount;
      close(balance, 10000, 1, `the goal with $${amount} ${label}`);
      const line = page.line();
      assert.equal(line.length, 5 * payments);
      close(line.at(-1), 10000, 0.01, "the end of the chart");
    });

test("the savings amount of the example on the page stays $128.17 per month", () => {
  const page = open(
    "saving-goals/saving-goals-calculator.tsx",
    "SavingGoalsCalculator",
  );
  page.submit();
  assert.match(page.text(), /you need to save \$+128\.17 per month\./);
});

test("an amount per month is never shown as an amount per year", () => {
  const page = open(
    "saving-goals/saving-goals-calculator.tsx",
    "SavingGoalsCalculator",
  );
  page.submit();
  page.fill("Contribution Frequency", "year");
  assert.ok(
    !page.text().includes("128.17 per year"),
    page.text().slice(0, 900),
  );
});

const INVESTMENT = [
  "investment/investment-calculator.tsx",
  "InvestmentCalculator",
];
for (const [compounding, compoundings] of [
  ["monthly", 12],
  ["annually", 1],
])
  for (const [frequency, payments] of [
    ["month", 12],
    ["year", 1],
  ]) {
    const with200 = (tab) => {
      const page = open(...INVESTMENT);
      page.press(tab);
      page.fill("Contribution", 200);
      page.fill("Contribution Frequency", frequency);
      page.fill("Compounding", compounding);
      return page;
    };
    const growth = 1 + 0.07 / compoundings;
    const deposit = (200 * payments) / compoundings;

    test(`the required starting amount reaches the goal with a contribution every ${frequency} and ${compounding} compounding`, () => {
      const page = with200("Starting Amount");
      let balance = shown(page.text(), "Required Starting Amount$", "needed");
      for (let i = 0; i < 10 * compoundings; i++)
        balance = balance * growth + deposit;
      close(balance, 50000, 1, "the goal");
      close(page.line().at(-1), 50000, 1, "the end of the chart");
    });

    test(`the required time reaches the goal with a contribution every ${frequency} and ${compounding} compounding`, () => {
      const page = with200("Time Period");
      const years = shown(page.text(), "Required Investment Length", " years");
      const grown = growth ** (years * compoundings);
      const balance = 10000 * grown + (deposit * (grown - 1)) / (growth - 1);
      close(balance, 50000, 50, `the goal after ${years} years`);
      // The chart has one point per full year.
      let line = 10000;
      for (let i = 0; i < Math.floor(years) * compoundings; i++)
        line = line * growth + deposit;
      close(
        page.line()[Math.floor(years) - 1],
        line,
        0.01,
        "the last full year in the chart",
      );
    });
  }

for (const compounding of ["annually", "quarterly", "monthly", "daily"])
  for (const frequency of ["month", "year"])
    test(`start, contributions and interest add up to the goal with a contribution every ${frequency} and ${compounding} compounding`, () => {
      const page = open(...INVESTMENT);
      page.press("Contribution");
      page.fill("Compound", compounding);
      page.fill("Contribution Frequency", frequency);
      page.submit();
      const text = page.text();
      const paidIn = shown(text, "Total Contributions: $", "Total");
      const interest = shown(text, "Total Interest: $", "Investment");
      close(20000 + paidIn + interest, 1000000, 1, "the goal");
    });

test("a mortgage without interest is repaid in equal parts", () => {
  const page = open("mortgage/mortgage.tsx", "MortgageCalculator");
  const monthly = () =>
    shown(page.text(), "Total Monthly Payment", "Loan Summary");
  assert.equal(monthly(), 1216, "the example on the page");
  page.fill("Interest Rate", 0);
  assert.equal(monthly(), 667, "$240,000 in 360 payments");
  assert.equal(shown(page.text(), "Total Interest Paid", "Total Cost"), 0);
  page.press("Show Amortization Schedule");
  // Month 12 of the schedule, and nothing is owed after the last one.
  assert.match(page.text(), /12[A-Z][a-z]+ \d{4}\$667\$667\$0\$232,000/);
  assert.match(page.text(), /360[A-Z][a-z]+ \d{4}\$667\$667\$0\$0/);
  for (const rate of [0, 4.5]) {
    page.fill("Interest Rate", rate);
    page.fill("Loan Term", "");
    assert.equal(monthly(), 0, `no loan term yet, at ${rate} %`);
  }
});

for (const [frequency, perYear] of [
  ["month", 12],
  ["year", 1],
])
  test(`without a return only a contribution every ${frequency} adds up`, () => {
    const page = open(
      "investment/investment-calculator.tsx",
      "InvestmentCalculator",
    );
    page.press("Starting Amount");
    page.fill("Return Rate", 0);
    page.fill("Contribution Frequency", frequency);
    assert.equal(
      shown(page.text(), "Required Starting Amount$", "needed"),
      50000 - 10 * perYear * 200,
    );
    close(page.line().at(-1), 50000, 0.01, "the end of the chart");
    page.press("Time Period");
    page.fill("Return Rate", 0);
    page.fill("Contribution Frequency", frequency);
    close(
      shown(page.text(), "Required Investment Length", " years"),
      40000 / (200 * perYear),
      0.005,
      "the years it takes",
    );
  });

test("a goal that is never reached shows no number and does not stop the page", () => {
  const page = open(
    "investment/investment-calculator.tsx",
    "InvestmentCalculator",
  );
  page.press("Time Period");
  page.fill("Contribution", 0);
  for (const [rate, start] of [
    [0, 10000],
    [7, 0],
  ]) {
    page.fill("Return Rate", rate);
    page.fill("Starting Amount", start);
    assert.match(page.text(), /Required Investment Length– years/);
    assert.equal(page.line().length, 100, "the chart ends after 100 years");
  }
});
