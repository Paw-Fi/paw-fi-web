// Every page loaded the chart libraries (182 kB compressed): a manual chunk also
// takes the packages its library imports, and `clsx`, which every page uses, was
// one of them.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { loadConfigFromFile } from "vite";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const packages = join(root, "node_modules");
let chunkOf;

before(async () => {
  const { config } = await loadConfigFromFile(
    { command: "build", mode: "production" },
    join(root, "vite.config.ts"),
  );
  chunkOf = (name) =>
    config.build.rollupOptions.output.manualChunks(
      `${packages}/${name}/index.js`,
    );
});

const packageName = (specifier) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

function filesOf(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesOf(join(directory, entry.name))
      : /\.tsx?$/.test(entry.name)
        ? [join(directory, entry.name)]
        : [],
  );
}

/** The packages the website's own code imports. */
function importedPackages() {
  const names = new Set();
  for (const file of filesOf(join(root, "src"))) {
    const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"));
    for (const { fileName } of importedFiles) {
      if (fileName.startsWith(".")) continue;
      const name = packageName(fileName);
      if (existsSync(join(packages, name, "package.json"))) names.add(name);
    }
  }
  return names;
}

/** A package with everything it needs in turn. */
function withDependencies(names) {
  const found = new Set();
  const queue = [...names];
  for (let name; (name = queue.pop()); ) {
    const manifest = join(packages, name, "package.json");
    if (found.has(name) || !existsSync(manifest)) continue;
    found.add(name);
    const { dependencies = {} } = JSON.parse(readFileSync(manifest, "utf8"));
    queue.push(...Object.keys(dependencies));
  }
  return found;
}

test("libraries of a few pages do not hold what other pages need", () => {
  const imported = importedPackages();
  for (const chunk of ["vendor-charts", "vendor-recharts", "vendor-map"]) {
    const own = [...imported].filter((name) => chunkOf(name) === chunk);
    assert.ok(own.length > 0, `${chunk} is empty`);
    const others = withDependencies(
      [...imported].filter((name) => chunkOf(name) !== chunk),
    );
    const captured = [...withDependencies(own)].filter(
      (name) => others.has(name) && [undefined, chunk].includes(chunkOf(name)),
    );
    assert.deepEqual(
      captured,
      [],
      `every page would load ${chunk}: give these a chunk of their own`,
    );
  }
});

test("a calculator does not load the charts of the creator pages", () => {
  assert.notEqual(chunkOf("chart.js"), chunkOf("recharts"));
  assert.equal(chunkOf("react-chartjs-2"), chunkOf("chart.js"));
});

test("form parts of Radix stay out of the chunk every page loads", () => {
  const imported = [...importedPackages()].filter(
    (name) => name.startsWith("@radix-ui/") && name !== "@radix-ui/themes",
  );
  const isForm = (name) => chunkOf(name) === "vendor-ui-forms";
  for (const part of ["alert-dialog", "dropdown-menu", "select", "tabs"]) {
    assert.ok(isForm(`@radix-ui/react-${part}`), part);
  }
  // Every page needs the others, and <Theme> the tooltip. If they needed a form
  // part, the two chunks would import each other and no page would open.
  const others = imported.filter((name) => !isForm(name));
  assert.deepEqual(
    [...withDependencies([...others, "@radix-ui/react-tooltip"])].filter(
      isForm,
    ),
    [],
  );
});

test("a route file exports its route and nothing else", () => {
  // The router splits the page off into a file of its own only then. With a
  // second export the forms of all sign-in pages were in every visitor's
  // first download.
  for (const file of filesOf(join(root, "src/routes"))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
    );
    const exported = source.statements.flatMap((statement) => {
      if (ts.isExportAssignment(statement)) return ["default"];
      if (ts.isExportDeclaration(statement)) {
        return statement.isTypeOnly ? [] : ["export …"];
      }
      const isExported = statement.modifiers?.some(
        ({ kind }) => kind === ts.SyntaxKind.ExportKeyword,
      );
      if (
        !isExported ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)
      ) {
        return [];
      }
      return ts.isVariableStatement(statement)
        ? statement.declarationList.declarations.map(({ name }) => name.text)
        : [statement.name?.text ?? "default"];
    });
    assert.deepEqual(exported, ["Route"], file.slice(root.length));
  }
});
