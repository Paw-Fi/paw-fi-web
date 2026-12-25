// Every page waits for the styles before it shows anything. More than half of
// them (68 of 118 kB compressed) were for components and colors of Radix Themes
// that no page shows, so src/styles/radix-theme.css takes <Theme> alone.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFileSync(root + file, "utf8");
const library = "node_modules/@radix-ui/themes/";
const theme = read("src/styles/radix-theme.css");

const sources = readdirSync(root + "src", { recursive: true })
  .filter((file) => /\.(tsx?|css)$/.test(file))
  .map((file) => [`src/${file}`, read(`src/${file}`)]);

test("the website uses only <Theme> of Radix Themes, the one part whose styles it loads", () => {
  const imports = sources.flatMap(([, text]) =>
    text.split("\n").filter((line) => /from ["']@radix-ui\/themes/.test(line)),
  );
  assert.deepEqual(imports, [
    'import { Theme as RadixTheme } from "@radix-ui/themes";',
  ]);
  for (const [file, text] of sources) {
    assert.doesNotMatch(text, /["'\s.]rt-[A-Z]/, `${file} uses a Radix class`);
    assert.doesNotMatch(
      text,
      /@radix-ui\/themes\/(styles|components|utilities|layout|tokens)\.css/,
      `${file} loads the styles of all components`,
    );
  }
});

test("the colors <Theme> is set to are loaded", () => {
  const [, attributes] = read("src/routes/__root.tsx").match(
    /<RadixTheme([^>]*)>/,
  );
  for (const name of ["accentColor", "grayColor"]) {
    const [, color] = attributes.match(new RegExp(`${name}="(\\w+)"`));
    const file = `@radix-ui/themes/tokens/colors/${color}.css`;
    assert.ok(existsSync(`${root}node_modules/${file}`));
    assert.ok(theme.includes(`@import "${file}";`), `${name} ${color}`);
  }
});

test("the page keeps the layout the installed version gives to <Theme>", () => {
  const plain = (css) => css.replace(/\s+/g, " ").replaceAll("'", '"');
  const rules = plain(read(`${library}components.css`)).match(
    /\.radix-themes:where\(\[data-is-root-theme="true"\]\) \{[^}]*\}/g,
  );
  assert.equal(rules.length, 2);
  for (const rule of rules) assert.ok(plain(theme).includes(rule), rule);
});
