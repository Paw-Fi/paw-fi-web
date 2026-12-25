// The home page loaded 312 kB (compressed) for one weight of Lato and the help
// pages 280 kB for Poppins, nearly all of it letters no page shows. The weights
// the pages show come in parts now, see src/styles/fonts.css.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function readFont(file) {
  const data = readFileSync(root + file.replace("../", "src/"));
  const tables = new Map();
  for (let i = 0; i < data.readUInt16BE(4); i++) {
    const at = 12 + 16 * i;
    tables.set(data.toString("latin1", at, at + 4), data.readUInt32BE(at + 8));
  }
  const cmap = tables.get("cmap");
  const glyphs = new Map();
  for (let i = 0; i < data.readUInt16BE(cmap + 2); i++) {
    const map = cmap + data.readUInt32BE(cmap + 8 + 8 * i);
    if (data.readUInt16BE(map) !== 4) continue;
    const size = data.readUInt16BE(map + 6);
    for (let end = map + 14; end < map + 14 + size; end += 2) {
      const start = end + size + 2;
      const offset = start + 2 * size;
      const base = data.readUInt16BE(offset);
      for (let c = data.readUInt16BE(start); c <= data.readUInt16BE(end); c++) {
        const glyph = base
          ? data.readUInt16BE(
              offset + base + 2 * (c - data.readUInt16BE(start)),
            )
          : c;
        if (glyph && c !== 0xffff)
          glyphs.set(c, (glyph + data.readUInt16BE(start + size)) & 0xffff);
      }
    }
  }
  const hhea = tables.get("hhea");
  const os2 = tables.get("OS/2");
  const numbers = data.readUInt16BE(hhea + 34);
  const width = (glyph) =>
    data.readUInt16BE(tables.get("hmtx") + 4 * Math.min(glyph, numbers - 1));
  return {
    widths: new Map([...glyphs].map(([c, glyph]) => [c, width(glyph)])),
    // What gives a line its height.
    lines: [
      data.readUInt16BE(tables.get("head") + 18),
      ...[4, 6, 8].map((at) => data.readInt16BE(hhea + at)),
      ...[68, 70, 72, 74, 76, 86, 88].map((at) => data.readInt16BE(os2 + at)),
    ],
  };
}

// { "Lato 600": [complete file, part, part] }, each with the characters it covers.
const weights = {};
const css = readFileSync(`${root}src/styles/fonts.css`, "utf8");
for (const [, rule] of css.matchAll(/@font-face \{([^}]*)\}/g)) {
  const value = (name) => rule.match(new RegExp(`${name}:\\s*([^;]*);`))?.[1];
  const file = value("src").match(/url\('([^']*)'\)/)[1];
  const ranges = (value("unicode-range") ?? "U+0-10FFFF")
    .split(",")
    .map((range) => range.trim().slice(2).split("-"))
    .map(([from, to = from]) => [parseInt(from, 16), parseInt(to, 16)]);
  const font = readFont(file);
  const covers = (c) =>
    font.widths.has(c) && ranges.some(([from, to]) => from <= c && c <= to);
  const name = `${value("font-family").replaceAll("'", "")} ${value("font-weight")}`;
  (weights[name] ??= []).push({ file, font, ranges, covers });
}
const inParts = Object.entries(weights).filter(([, files]) => files.length > 1);

test("the weights the pages show come in parts", () => {
  assert.deepEqual(inParts.map(([name]) => name).sort(), [
    "Hepta Slab 700",
    "Lato 600",
    "Poppins 400",
    "Poppins 500",
    "Poppins 600",
    "Poppins 700",
  ]);
});

test("no character of a font got lost, and each keeps its width and line height", () => {
  for (const [name, files] of inParts) {
    const [complete, ...parts] = files;
    for (const part of parts)
      assert.deepEqual(part.font.lines, complete.font.lines, part.file);
    for (const [c, width] of complete.font.widths) {
      // Control characters have no shape.
      if (c < 0x20) continue;
      const file = files.find(({ covers }) => covers(c));
      assert.ok(file, `${name}: U+${c.toString(16)} is in no range`);
      assert.equal(
        file.font.widths.get(c),
        width,
        `${name}: U+${c.toString(16)}`,
      );
    }
  }
});

test("no character is in two ranges, a browser would load both files", () => {
  for (const [name, files] of inParts) {
    const ranges = files.flatMap((file) => file.ranges);
    ranges.sort(([a], [b]) => a - b);
    for (const [i, [from]] of ranges.entries())
      if (i > 0)
        assert.ok(from > ranges[i - 1][1], `${name}: U+${from.toString(16)}`);
  }
});

test("the letters of every language of the website are in a part", () => {
  const letters = {};
  const collect = (value, language) => {
    if (typeof value === "string")
      for (const letter of value.match(/\p{L}/gu) ?? [])
        (letters[language] ??= new Set()).add(letter.codePointAt(0));
    else if (value)
      for (const [key, inner] of Object.entries(value)) collect(inner, key);
  };
  collect(
    JSON.parse(readFileSync(`${root}src/i18n/translations.json`, "utf8")),
  );
  assert.ok(Object.keys(letters).length >= 15);
  for (const [name, [complete, ...parts]] of inParts)
    for (const [language, used] of Object.entries(letters))
      for (const c of used)
        assert.ok(
          !complete.covers(c) || parts.some(({ covers }) => covers(c)),
          `${name}: ${language} loads the complete file for ${String.fromCodePoint(c)}`,
        );
});
