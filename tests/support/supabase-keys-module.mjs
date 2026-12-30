import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// Tests that load a function with their own table of imports hand it this
// module for `shared/supabase-keys.ts`. It is the real module, reading the
// `Deno` object the test gives its function, so the function sees the same
// settings whether it reads a key itself or through the shared module.
const compiled = ts.transpileModule(
  readFileSync(
    new URL(
      "../../supabase/functions/shared/supabase-keys.ts",
      import.meta.url,
    ),
    "utf8",
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  },
).outputText;

/** The exports of the real shared/supabase-keys.ts, reading `deno.env`. */
export function supabaseKeysModule(deno) {
  const exports = {};
  // Its only import (native-fetch.ts) is there for the deploy tool.
  runInNewContext(compiled, { exports, require: () => ({}), Deno: deno });
  return exports;
}
