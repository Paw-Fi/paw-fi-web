import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [sourceArg, destinationArg] = process.argv.slice(2);
if (!sourceArg || !destinationArg) {
  throw new Error(
    "Usage: node scripts/split-website-translations.mjs <catalog.json> <new-directory>",
  );
}

const source = resolve(sourceArg);
const destination = resolve(destinationArg);
const catalog = JSON.parse(readFileSync(source, "utf8"));
const entries = Object.entries(catalog);
assert.ok(entries.length > 0, "The source catalog must not be empty");
const languages = Object.keys(entries[0][1]);
assert.ok(languages.includes("en"), "The source must include English");
const allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
assert.ok(
  languages.every((language) => language.length > 0 && [...language].every((character) => allowed.includes(character))),
  "Language names must be safe filenames",
);
const files = Object.fromEntries(languages.map((language) => [language, {}]));

for (const [key, translations] of entries) {
  assert.deepEqual(Object.keys(translations), languages, `${key}: language fields differ`);
  for (const language of languages) {
    assert.equal(typeof translations[language], "string", `${key}: ${language} is not text`);
    files[language][key] = translations[language];
  }
}

// An existing directory is never overwritten, even if a previous run failed.
mkdirSync(destination);
for (const language of languages) {
  writeFileSync(
    join(destination, `${language}.json`),
    `${JSON.stringify(files[language], null, 2)}\n`,
    { flag: "wx" },
  );
}

const written = Object.fromEntries(
  languages.map((language) => [
    language,
    JSON.parse(readFileSync(join(destination, `${language}.json`), "utf8")),
  ]),
);
const restored = Object.fromEntries(
  entries.map(([key]) => [
    key,
    Object.fromEntries(languages.map((language) => [language, written[language][key]])),
  ]),
);
assert.deepEqual(restored, catalog, "The written files do not reproduce the source");
console.log(`Verified ${entries.length} messages in ${languages.length} language files.`);
