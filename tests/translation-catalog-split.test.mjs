import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadTranslationCatalog } from "../src/i18n/catalog.mjs";
import { LOCALES } from "../src/i18n/locales.ts";

const script = fileURLToPath(
  new URL("../scripts/split-website-translations.mjs", import.meta.url),
);

test("the conversion preserves every value and never overwrites existing files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "moneko-translations-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source.json");
  const destination = join(root, "languages");
  const original = {
    "home.title": { en: "Hello {name}", de: "Hallo {name}", ur: "سلام {name}" },
    "home.blank": { en: "Text & <0>link</0>", de: "", ur: "متن" },
  };
  writeFileSync(source, JSON.stringify(original));

  execFileSync(process.execPath, [script, source, destination]);
  const rebuilt = loadTranslationCatalog(destination, ["en", "de", "ur"]);
  assert.equal(JSON.stringify(rebuilt), JSON.stringify(original));
  assert.deepEqual(JSON.parse(readFileSync(source, "utf8")), original);
  const again = spawnSync(process.execPath, [script, source, destination]);
  assert.notEqual(again.status, 0);
  assert.equal(JSON.stringify(loadTranslationCatalog(destination, ["en", "de", "ur"])), JSON.stringify(original));
});

test("the live language files contain the same keys in every supported language", () => {
  const directory = fileURLToPath(
    new URL("../src/i18n/translations/", import.meta.url),
  );
  const catalog = loadTranslationCatalog(
    directory,
    LOCALES.map(({ code }) => code),
  );
  assert.ok(Object.keys(catalog).length > 0);
  for (const [key, values] of Object.entries(catalog)) {
    assert.deepEqual(Object.keys(values), LOCALES.map(({ code }) => code), key);
    for (const value of Object.values(values)) {
      assert.equal(typeof value, "string", key);
    }
  }
});
