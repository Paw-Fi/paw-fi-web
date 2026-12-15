import { resolve } from "node:path";
import { finished } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const [pattern, ...files] = process.argv.slice(2);
const tests = run({ files, testNamePatterns: pattern || undefined });
let passed = 0;
let failed = 0;
tests.on("test:pass", ({ name, file, details, skip, todo }) => {
  // Node also reports the file itself as passing if no test title matched.
  if (details.type === "test" && resolve(name) !== file && !skip && !todo) passed++;
});
tests.on("test:fail", ({ todo }) => { if (!todo) failed++; });
const output = tests.compose(spec);
output.pipe(process.stdout, { end: false });
await finished(output, { cleanup: true });
if (passed === 0 && failed === 0) console.error("No live scenarios ran.");
if (passed === 0 || failed > 0) process.exitCode = 1;
