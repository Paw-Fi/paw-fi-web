import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

// /import-review/<id>#<token> is opened from the email that asks the user to
// confirm an import. A request that fails says nothing about the link, unless
// the server answers 404. This runs the real page component with a small
// stand-in for React's hooks, the address bar and the two Edge Functions.

const token = "A".repeat(43);
const reviewId = "11111111-1111-4111-8111-111111111111";
const ns = "import-review_reviewId";

const uncertain = {
  id: "item-1",
  summary: "Prüfen",
  saveStatus: "pending",
  transaction: { type: "expense", amount: 12.5, currency: "EUR", date: "2026-10-03", merchant: "Bäckerei Kraus" },
  issues: [{ field: "date", choices: [
    { id: "issue:0:a", label: "3 Oct 2026", evidence: "03.10." },
    { id: "issue:0:b", label: "10 Mar 2026", evidence: "10.03." },
  ] }],
};
const pending = { status: "pending", version: 1, source: { files: [] }, items: [uncertain] };
const completed = { ...pending, status: "completed", items: [{ ...uncertain, saveStatus: "saved" }] };
const answer = (data) => ({ data, error: null });
const refused = (status) => ({ data: null, error: { context: { status } } });
const offline = { data: null, error: new Error("Failed to send a request to the Edge Function") };

/** Opens the page. `answers` are what the server says, one per request. */
async function openPage(...answers) {
  const source = await readFile(new URL("../src/routes/import-review/$reviewId.tsx", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
  });
  const storage = new Map();
  const window = {
    location: { hash: `#${token}`, pathname: `/import-review/${reviewId}`, href: "" },
    history: { replaceState: () => {} },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    setTimeout: () => assert.fail("nothing to wait for"),
    clearTimeout: () => {},
  };
  const context = createContext({ window, navigator: { userAgent: "Macintosh", platform: "MacIntel", maxTouchPoints: 0 } });

  // One render at a time: state by call order, effects run after the render
  // when their dependencies changed.
  const states = [];
  let cursor = 0;
  let effectsToRun = [];
  const slot = (initial) => {
    const index = cursor++;
    if (!(index in states)) states[index] = initial();
    return index;
  };
  const react = {
    useState(initial) {
      const index = slot(() => initial);
      return [states[index], (value) =>
        (states[index] = typeof value === "function" ? value(states[index]) : value)];
    },
    useRef: (initial) => states[slot(() => ({ current: initial }))],
    useEffect(effect, deps) {
      const index = slot(() => null);
      if (!states[index]?.every((value, at) => value === deps[at])) effectsToRun.push(effect);
      states[index] = deps;
    },
  };
  // The controls the page shows, with their handlers.
  let controls = [];
  const element = (create) => (type, props, key) => {
    if (type === "input" || type === "button") controls.push({ ...props, tag: type });
    return create(type, props, key);
  };
  const requests = [];
  const icon = () => null;
  const modules = {
    react,
    "react/jsx-runtime": {
      ...jsxRuntime, jsx: element(jsxRuntime.jsx), jsxs: element(jsxRuntime.jsxs),
    },
    "@tanstack/react-router": {
      createFileRoute: () => (options) => ({ ...options, useParams: () => ({ reviewId }) }),
    },
    "@/lib/supabase": { supabase: { functions: { invoke: async (name, { body }) => {
      requests.push([name, JSON.parse(JSON.stringify(body))]);
      return answers.shift() ?? assert.fail(`unexpected request ${name}`);
    } } } },
    "@/components/ui/button": { Button: ({ children, disabled, onClick }) =>
      element(jsxRuntime.jsx)("button", { children, disabled, onClick }) },
    "@/lib/import-review-date": { formatReviewDate: (value) => value },
    "@/lib/utils": { cn: () => "" },
    "lucide-react": { AlertCircle: icon, ArrowRight: icon, Check: icon, FileText: icon, X: icon },
    "@/i18n/locales": { getLocaleInfo: () => ({ intl: "en" }) },
    "@/i18n/react": { useLocale: () => "en", useT: (namespace) => (key) => `${namespace}.${key}` },
  };
  const page = new SourceTextModule(outputText, { context });
  await page.link((specifier) => {
    const exports = modules[specifier];
    assert.ok(exports, `unexpected import ${specifier}`);
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context });
  });
  await page.evaluate();

  const show = () => {
    cursor = 0;
    effectsToRun = [];
    controls = [];
    const html = renderToStaticMarkup(page.namespace.Route.component());
    for (const effect of effectsToRun) effect();
    return html;
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  show();
  await settle();
  return {
    requests,
    show,
    choose() {
      show();
      controls.find(({ tag, name }) => tag === "input" && name === "item-1:date").onChange();
    },
    isChosen: () => (show(), controls.some(({ tag, checked }) => tag === "input" && checked === true)),
    async press(label) {
      show();
      const button = controls.find(({ tag, children }) => tag === "button" && [children].flat().includes(label));
      assert.ok(button, `no button ${label}`);
      assert.notEqual(button.disabled, true, `${label} is disabled`);
      button.onClick();
      await settle();
    },
  };
}

for (const [what, failure] of [["the server fails", refused(503)], ["there is no connection", offline]]) {
  test(`when a submission fails (${what}) the choices stay, the error is shown and a second try completes`, async () => {
    const page = await openPage(answer(pending), failure, answer(completed));
    page.choose();
    await page.press(`${ns}.complete_import`);
    const html = page.show();
    assert.doesNotMatch(html, new RegExp(`${ns}\\.link_unavailable`));
    assert.match(html, /Bäckerei Kraus/);
    assert.match(html, new RegExp(`role="alert">${ns}\\.we_could_not_confirm_this_import_your<`));
    assert.equal(page.isChosen(), true);

    await page.press(`${ns}.complete_import`);
    assert.match(page.show(), new RegExp(`${ns}\\.import_completed`));
    const [, first, second] = page.requests;
    assert.deepEqual(second, first, "the same choices are sent again");
    assert.deepEqual(first[1].decisions, [{ itemId: "item-1", optionIds: ["issue:0:a"] }]);
  });

  test(`when the import cannot be loaded (${what}) the link is not called unavailable and can be tried again`, async () => {
    const page = await openPage(failure, answer(pending));
    const html = page.show();
    assert.doesNotMatch(html, new RegExp(`${ns}\\.link_unavailable|${ns}\\.this_review_link_is_unavailable_or_has`));
    assert.match(html, new RegExp(`${ns}\\.could_not_load_this_import`));
    await page.press("common.try_again");
    assert.match(page.show(), new RegExp(`${ns}\\.review_required`));
  });
}

test("a link the server does not know is called unavailable, and there is nothing to try again", async () => {
  const page = await openPage(refused(404));
  const html = page.show();
  assert.match(html, new RegExp(`${ns}\\.link_unavailable`));
  assert.match(html, new RegExp(`${ns}\\.this_review_link_is_unavailable_or_has`));
  assert.doesNotMatch(html, /<button/);
});

test("a link that ran out while the page was open is named as the reason, not a failure to try again", async () => {
  const page = await openPage(answer(pending), refused(404));
  page.choose();
  await page.press(`${ns}.complete_import`);
  const html = page.show();
  assert.match(html, /Bäckerei Kraus/);
  assert.match(html, new RegExp(`role="alert">${ns}\\.this_review_link_is_unavailable_or_has<`));
});
