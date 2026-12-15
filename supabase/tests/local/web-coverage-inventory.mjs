import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../../../", import.meta.url));
const extensions = new Set([".js", ".jsx", ".ts", ".tsx", ".mts", ".mjs"]);
const counterKeys = {
  lines: ["LH", "LF"],
  branches: ["BRH", "BRF"],
  functions: ["FNH", "FNF"],
};

function isApplicationSource(file) {
  if (!file.startsWith("src/") || !extensions.has(extname(file))) return false;
  return !file.startsWith("src/test-support/") &&
    ![".d.ts", ".gen.ts", ".generated.ts", ".test.ts", ".test.tsx"]
      .some((suffix) => file.endsWith(suffix));
}

function readCoverage(artifact) {
  const files = new Map();
  let file;
  let counts = {};
  for (const line of artifact.split("\n")) {
    const separator = line.indexOf(":");
    const key = line.slice(0, separator);
    if (key === "SF") {
      file = relative(web, resolve(web, line.slice(separator + 1).trim()));
      counts = {};
    } else if (line.trim() === "end_of_record" && isApplicationSource(file ?? "")) {
      assert(!files.has(file), `Merge duplicate LCOV records before reporting ${file}`);
      files.set(file, counts);
    } else if (file && Object.values(counterKeys).flat().includes(key)) {
      const count = Number(line.slice(separator + 1));
      assert(Number.isSafeInteger(count) && count >= 0, `Invalid LCOV counter for ${file}`);
      counts[key] = count;
    }
  }
  return files;
}

function sumCounters(files, coverage, metric) {
  const [hits, total] = counterKeys[metric];
  if (!files.some((file) => total in coverage.get(file))) return null;
  return files.reduce((result, file) => ({
    covered: result.covered + (coverage.get(file)[hits] ?? 0),
    measured: result.measured + (coverage.get(file)[total] ?? 0),
  }), { covered: 0, measured: 0 });
}

export function webCoverageInventory(artifact, previousArtifact) {
  const files = readdirSync(resolve(web, "src"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(web, resolve(entry.parentPath, entry.name)))
    .filter(isApplicationSource)
    .sort();
  const coverage = readCoverage(artifact);
  const previous = previousArtifact === undefined ? null : readCoverage(previousArtifact);
  const measured = files.filter((file) => coverage.has(file));
  const common = previous && measured.filter((file) => previous.has(file));
  const summarize = (files, record) => Object.fromEntries(
    Object.keys(counterKeys).map((metric) => [metric, sumCounters(files, record, metric)]),
  );
  return {
    applicationSourceFiles: files.length,
    measuredFiles: measured.length,
    measuredCoverage: summarize(measured, coverage),
    comparableCoverage: common && {
      files: common.length,
      before: summarize(common, previous),
      after: summarize(common, coverage),
    },
    unmeasuredFiles: files.filter((file) => !coverage.has(file)),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , current, previous] = process.argv;
  assert(current && process.argv.length <= 4, "Pass current LCOV followed by optional comparable baseline LCOV");
  console.log(JSON.stringify(webCoverageInventory(
    readFileSync(current, "utf8"), previous ? readFileSync(previous, "utf8") : undefined,
  ), null, 2));
}
