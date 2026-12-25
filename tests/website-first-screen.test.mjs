// The texts of nearly every page were sent invisible and faded in by the
// animation library, so a phone showed an empty page until all scripts had run.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { createServer } from "vite";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const read = (file) => readFileSync(join(root, file), "utf8");
let server;

before(async () => {
  server = await createServer({
    root,
    configFile: false,
    cacheDir: "node_modules/.vite-tests",
    esbuild: { jsx: "automatic" },
    resolve: { alias: { "@": `${root}/src` } },
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
});
after(() => server.close());

function componentFiles(directory) {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) return componentFiles(path);
      return path.endsWith(".tsx") ? [path] : [];
    },
  );
}

/** Main headings that motion hides until all scripts have run. */
function hiddenHeadings(file) {
  const found = [];
  const visit = (node, isHidden) => {
    const tag = ts.isJsxElement(node) ? node.openingElement : null;
    if (tag) {
      const name = tag.tagName.getText();
      const attributes = tag.attributes.properties.map((attribute) =>
        attribute.name?.getText(),
      );
      isHidden ||=
        name.startsWith("motion.") &&
        (attributes.includes("initial") || attributes.includes("variants"));
      if (isHidden && /^(motion\.)?h1$/.test(name)) found.push(file);
    }
    ts.forEachChild(node, (child) => visit(child, isHidden));
  };
  visit(
    ts.createSourceFile(
      file,
      read(file),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    ),
    false,
  );
  return found;
}

test("no page hides its main heading until the scripts have run", () => {
  const loadedInTheBrowserAnyway = [
    "src/routes/invites/$token.tsx",
    "src/components/membership/MembershipDashboard.tsx",
  ];
  const files = [
    ...componentFiles("src/routes"),
    ...componentFiles("src/components"),
  ].filter((file) => !loadedInTheBrowserAnyway.includes(file));
  assert.deepEqual(files.flatMap(hiddenHeadings), []);
});

test("an entrance needs no script and keeps the look of motion", async () => {
  const { Entrance } = await server.ssrLoadModule(
    "/src/components/ui/entrance.tsx",
  );
  const { entrances } = await server.ssrLoadModule("/src/lib/entrances.ts");
  const show = (props) =>
    renderToStaticMarkup(createElement(Entrance, props, "Hello"));

  assert.equal(
    show({ as: "h1", y: 20, duration: 0.5, delay: 0.1, className: "big" }),
    '<h1 class="entrance big" style="' +
      "--entrance-fade:500ms ease-out 100ms;" +
      "--entrance-move:500ms ease-out 100ms;" +
      '--entrance-from:translateY(20px)">Hello</h1>',
  );
  // Without a duration motion fades in 300 ms and moves with a spring.
  assert.match(
    show({ x: -50, delay: 0.6 }),
    /--entrance-fade:300ms cubic-bezier\(0\.25, 0\.1, 0\.35, 1\) 600ms;--entrance-move:300ms linear\(0, .* 1\.119, .*\) 600ms;--entrance-from:translateX\(-50px\)/,
  );
  assert.doesNotMatch(show({ duration: 0.5 }), /entrance-move/);

  // Phones show later pages at once.
  entrances.areOff = true;
  assert.equal(
    show({ y: 20, className: "big" }),
    '<div class="big">Hello</div>',
  );
  entrances.areOff = false;

  // Content that waits for its turn is hidden by the animation alone, and
  // whoever asked their device for less motion gets none.
  const styles = read("src/styles/animations.css");
  assert.match(
    styles,
    /\.entrance \{\s*animation:[^}]*backwards,[^}]*backwards;\s*\}/,
  );
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.entrance \{\s*animation: none;/,
  );
});

/** What the browser loads for a file at once: its imports, and theirs. */
function loadedWith(files) {
  const packages = new Set();
  const seen = new Set();
  const queue = [...files];
  for (let file; (file = queue.pop()); ) {
    if (seen.has(file)) continue;
    seen.add(file);
    // Drops imports of types, which never reach the browser.
    const { outputText } = ts.transpileModule(read(file), {
      compilerOptions: {
        jsx: ts.JsxEmit.Preserve,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
      },
      fileName: file,
    });
    const source = ts.createSourceFile(
      "output.jsx",
      outputText,
      ts.ScriptTarget.Latest,
    );
    for (const { moduleSpecifier } of source.statements) {
      if (!moduleSpecifier) continue;
      const name = moduleSpecifier.text;
      if (!/^(\.|@\/)/.test(name)) {
        packages.add(name);
        continue;
      }
      const path = name.startsWith("@/")
        ? name.replace("@/", "src/")
        : join(dirname(file), name);
      const found = [
        path,
        `${path}.ts`,
        `${path}.tsx`,
        `${path}/index.ts`,
        `${path}/index.tsx`,
      ].find(
        (candidate) =>
          existsSync(join(root, candidate)) && /\.tsx?$/.test(candidate),
      );
      if (found) queue.push(found);
    }
  }
  return packages;
}

test("the pages most visitors open do not load the animation library", () => {
  for (const page of [
    ["src/routes/blogs/$blogId.tsx"],
    ["src/routes/help.tsx", "src/routes/help/$helpId.tsx"],
    ["src/routes/questions/$questionSlug.tsx"],
    ["src/components/index/header.tsx"],
    ["src/components/homepage/footer.tsx"],
  ]) {
    const loaded = [...loadedWith(page)];
    assert.ok(loaded.includes("@tanstack/react-router"), page.join());
    assert.deepEqual(
      loaded.filter((name) => /motion/.test(name)),
      [],
      page.join(),
    );
  }
});
