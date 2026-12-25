// The local backend run includes Mobile's contract tests. Mobile bundles two
// files that Git ignores; in a fresh checkout Flutter then stops with "No file
// or variants found for asset" and no word on what to do. The runner now says
// it before it starts Flutter.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mobileBuildInputs, missingMobileBuildInputs } from "../supabase/tests/local/mobile-build-inputs.mjs";

const runner = readFileSync(new URL("../supabase/tests/local/local-backend.mjs", import.meta.url), "utf8");
const mobile = new URL("../../moneko-mobile/", import.meta.url);

test("a Mobile checkout without its ignored build inputs gets a message that names them and the remedy", () => {
  const root = mkdtempSync(join(tmpdir(), "moneko-mobile-inputs-"));
  try {
    const none = missingMobileBuildInputs(root);
    for (const name of mobileBuildInputs) assert(none.includes(`moneko-mobile/${name}`), name);
    assert(none.includes(".env.example"));

    writeFileSync(join(root, mobileBuildInputs[0]), "");
    const one = missingMobileBuildInputs(root);
    assert(!one.includes(`moneko-mobile/${mobileBuildInputs[0]} `) && one.includes(`moneko-mobile/${mobileBuildInputs[1]}`));

    for (const name of mobileBuildInputs) writeFileSync(join(root, name), "");
    assert.equal(missingMobileBuildInputs(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the runner checks them before it starts Mobile's contract tests, and reports the message as that check's failure", () => {
  const start = runner.indexOf('check("Mobile client contract"');
  const flutter = runner.indexOf('run("flutter", ["test", "--no-pub", "tool/local_backend"]', start);
  const guard = runner.indexOf("if (missing) throw new Error(missing);", start);
  assert(start > 0 && guard > start && flutter > guard, "the check comes first, inside the Mobile contract step");
});

test("the names are the ones Mobile bundles and Git ignores", { skip: !existsSync(new URL("pubspec.yaml", mobile)) && "moneko-mobile checkout absent" }, () => {
  const lines = (file) => readFileSync(new URL(file, mobile), "utf8").split("\n").map((line) => line.trim());
  for (const name of mobileBuildInputs) {
    assert(lines("pubspec.yaml").includes(`- ${name}`), `${name} is an asset in pubspec.yaml`);
    assert(lines(".gitignore").includes(name), `${name} is ignored by Git`);
  }
  assert(existsSync(new URL(".env.example", mobile)), "the template the message names exists");
});
