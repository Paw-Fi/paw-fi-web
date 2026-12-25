// The website was sent without any security header: the file that lists them
// was used by nothing, so any site could show Moneko's pages inside its own
// (audit S-W1). This reads what vite.config.ts tells the server to send.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { senderVerificationPage } from "../src/server/sender-verification-page.ts";

const root = new URL("../", import.meta.url);

/** Runs a production file with the given modules in place of its imports. */
function load(path, modules = {}) {
  const compiled = ts
    .transpileModule(readFileSync(new URL(path, root), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    })
    .outputText.replaceAll("import.meta.url", JSON.stringify(root.href));
  const exports = {};
  runInNewContext(compiled, {
    exports,
    require: (name) =>
      modules[name] ??
      new Proxy(
        {},
        { get: (_target, key) => (key === "__esModule" ? true : () => ({})) },
      ),
  });
  return exports;
}

/** The headers the server adds to every page and file. */
function sentWithEverything() {
  let options;
  const config = load("vite.config.ts", {
    "nitro/vite": { nitro: (given) => ({ options: (options = given) }) },
    "./src/middleware/security-headers": load(
      "src/middleware/security-headers.ts",
    ),
    path: { resolve: (...parts) => parts.join("/"), dirname: () => "." },
    url: { fileURLToPath: (url) => url },
    vite: { defineConfig: (make) => make },
  }).default;
  config({ command: "build", isSsrBuild: true });
  return new Headers({ ...options.config.routeRules?.["/**"]?.headers });
}

test("every page and file is sent with the security headers", () => {
  assert.deepEqual(Object.fromEntries(sentWithEverything()), {
    "strict-transport-security": "max-age=31536000",
    "x-content-type-options": "nosniff",
    "x-frame-options": "SAMEORIGIN",
  });
});

test("a page that sets a header itself keeps its own value", async () => {
  // The server's headers replace those of the page (Nitro route rules).
  const page = await senderVerificationPage("https://project.example.test");
  for (const [name, value] of sentWithEverything())
    assert.equal(page.headers.get(name) ?? value, value, name);
});
