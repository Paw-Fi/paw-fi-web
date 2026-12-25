// Removed after the release audit of 2026-12-24, and not to come back:
// - public/web3-login.html built its sign-in client from values in the link,
//   so a crafted link ran somebody else's script in a signed-in session;
// - initiate-whatsapp-binding, which no app called, gave out a linking code
//   for any phone number;
// - docs/gpt-actions-schema.json carried a key with the service_role role.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const here = "tests/retired-public-surfaces.test.mjs";
const exists = (path) => existsSync(new URL(`../${path}`, import.meta.url));

/** Every tracked text file with its content; a failure names files only. */
function trackedTexts(t) {
  let names;
  try {
    names = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0");
  } catch {
    t.skip("not a Git checkout");
    return [];
  }
  const texts = [];
  for (const name of names) {
    if (!name || name === here) continue;
    const path = `${root}/${name}`;
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 2_000_000) continue;
    texts.push([name, readFileSync(path, "latin1")]);
  }
  return texts;
}
const filesWith = (t, found) => trackedTexts(t).filter(([, text]) => found(text)).map(([name]) => name);

function carriesServiceRoleKey(text) {
  for (const [, claims] of text.matchAll(/eyJ[\w-]+\.(eyJ[\w-]+)\.[\w-]+/g)) {
    try {
      if (JSON.parse(Buffer.from(claims, "base64url").toString("utf8")).role === "service_role") return true;
    } catch {
      // Not a token after all.
    }
  }
  return false;
}

test("the wallet sign-in page is gone and nothing links to it", (t) => {
  assert.equal(exists("public/web3-login.html"), false);
  assert.deepEqual(filesWith(t, (text) => text.includes("web3-login")), []);
});

test("initiate-whatsapp-binding is gone, also from the deploy scripts", (t) => {
  assert.equal(exists("supabase/functions/initiate-whatsapp-binding"), false);
  // Only the script that deletes it from the server, and that script's test,
  // still name it.
  assert.deepEqual(filesWith(t, (text) => text.includes("initiate-whatsapp-binding")), [
    "delete-retired-functions-6.0.5.sh",
    "tests/release-deploy-scripts.test.mjs",
  ]);
});

test("no tracked file carries a key with the service_role role", (t) => {
  assert.equal(exists("docs/gpt-actions-schema.json"), false);
  assert.deepEqual(filesWith(t, carriesServiceRoleKey), []);
});
