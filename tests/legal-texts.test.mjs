// What the EULA, the Privacy Policy, the Terms and the home page promise about
// deleting an account, backups and exports must be true (release audit N-21):
// deleting takes more than one click, the database is backed up every day, and
// the apps export Excel and ZIP files. These render the real pages in every
// language.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { interpolate } from "../src/i18n/format.ts";
import { LOCALES } from "../src/i18n/locales.ts";
import { translations } from "./support/i18n.mjs";

// Stand-ins, so that a page only passes when it reads the one file.
const legal = { LEGAL_TEXTS_DATE: "2031-02-03", BACKUP_DAYS: 4711 };
const documents = [
  "routes/eula.tsx",
  "routes/privacy-policy.tsx",
  "routes/terms-of-service.tsx",
];
const homeSection = "components/sections/data-ownership-section.tsx";
const anything = new Proxy({}, { get: (_target, key) => key });

/** Every text a page shows in one language. */
function shown(path, locale) {
  const source = readFileSync(
    new URL(`../src/${path}`, import.meta.url),
    "utf8",
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const element = (type, props) => ({ type, props });
  const useT = (namespace) => {
    const t = (key, vars) =>
      interpolate(translations[`${namespace}.${key}`][locale], vars);
    t.rich = (key, _elements, vars) => t(key, vars);
    return t;
  };
  const modules = {
    "react/jsx-runtime": { jsx: element, jsxs: element, Fragment: "fragment" },
    "@tanstack/react-router": {
      createFileRoute: () => (route) => route,
      Link: "a",
    },
    "@/i18n/react": { useT },
    "@/data/legal": legal,
  };
  const exports = {};
  runInNewContext(compiled, {
    exports,
    require: (name) => modules[name] ?? anything,
  });
  const page = exports.Route?.component ?? exports.DataOwnershipSection;
  const found = [];
  const visit = (node) => {
    if (typeof node === "string") found.push(node);
    else if (Array.isArray(node)) node.forEach(visit);
    else if (node?.props) visit(node.props.children);
  };
  visit(page());
  return found;
}

for (const { code } of LOCALES) {
  test(`the legal texts keep what they promise (${code})`, () => {
    const dates = [];
    for (const path of [...documents, homeSection]) {
      const texts = shown(path, code);
      const all = texts.join("\n");
      assert.doesNotMatch(all, /CSV|\{\w+\}/i, path);
      // "One click", in the words of the 15 languages.
      assert.doesNotMatch(
        all,
        /one[- ]click|single click|klick|\bclic\b|ワンクリック|클릭|één klik|کلک|один клик|คลิก|один клік|1 клік|одним натис|одним нажат|一键|一鍵|cú nhấp|một chạm/i,
        path,
      );
      assert.match(all, /4711/, `${path}: how long backups are kept`);
      if (path !== homeSection)
        dates.push(texts.filter((text) => text.includes("2031-02-03")).length);
    }
    assert.deepEqual(
      dates,
      [1, 1, 1],
      "the three documents show the date of the one file",
    );
  });
}

test("the date and the number of days are written as the pages need them", async () => {
  const { LEGAL_TEXTS_DATE, BACKUP_DAYS } =
    await import("../src/data/legal.ts");
  assert.equal(
    new Date(LEGAL_TEXTS_DATE).toISOString().slice(0, 10),
    LEGAL_TEXTS_DATE,
  );
  assert.ok(Number.isInteger(BACKUP_DAYS) && BACKUP_DAYS > 0);
});
