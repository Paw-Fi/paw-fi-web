// The two operator scripts of a release, run for real against a stand-in
// `supabase` command: what they would deploy and delete, with which gateway
// setting, in which order, and what they do when the operator says no.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const functionsDir = join(root, "supabase/functions");
const DEPLOY = join(root, "deploy-release.sh");
const DELETE = join(root, "delete-retired-functions-6.0.5.sh");
const [DEV, PROD] = ["qbuynyxyemigtnvdujts", "pbopcsmrcykdzbilpilf"];

// In the repository, not part of the product (owner, 6.0.5).
const LEFT_OUT = [
  "acknowledge-goal", "add-contribution", "create-goal", "list-goals", "goal-tracker-ai",
  "associate-recurring-series", "app-store-reviews", "twilio-sms-receiver",
];
// The owner's list of functions to remove from the projects.
const RETIRED = [
  "finance-update", "process-expenses", "twilio-whatsapp-fallback", "twilio-whatsapp-webhook", "initiate-whatsapp-binding",
  "get-budget", "set-budget", "expenses-summary", "goal-tracker-ai", "goal-insights-generator", "goal-milestone-manager",
  "goal-progress-tracker", "goal-timeline-manager", "chat_stream", "chat_sessions", "chat_messages", "dashboard-views",
  "dashboard-templates", "early-access", "newsletter-subscription", "predict-user-responses", "store-course-from-ai",
  "unlock-next-lesson", "update_guest_session",
  "acknowledge-income", "check-user-claim", "feature-flags-check", "households-compute-splits", "households-send-nudge",
  "income-summary", "list-expenses", "list-income", "merchant-logo-bootstrap",
];

const repoFunctions = readdirSync(functionsDir).filter((name) => existsSync(join(functionsDir, name, "index.ts"))).sort();

/** The gateway setting of every function, as supabase/config.toml states it. */
function gatewayCheckOff() {
  const off = [];
  let name = null;
  for (const line of readFileSync(join(root, "supabase/config.toml"), "utf8").split("\n")) {
    const text = line.trim();
    if (text.startsWith("[")) {
      name = text.startsWith("[functions.") && text.endsWith("]") ? text.slice("[functions.".length, -1) : null;
    } else if (name && text.split("=", 1)[0].trim() === "verify_jwt" && text.split("=")[1].trim() === "false") {
      off.push(name);
    }
  }
  return off;
}

/** Every file a function is built from: its entry and what that imports from the functions directory. */
function sourcesOf(entry, seen = new Set()) {
  if (seen.has(entry) || !existsSync(entry)) return seen;
  seen.add(entry);
  const text = readFileSync(entry, "utf8");
  for (const quote of ['"', "'"]) {
    for (const part of text.split(quote)) {
      if ((part.startsWith("./") || part.startsWith("../")) && part.endsWith(".ts")) sourcesOf(resolve(dirname(entry), part), seen);
    }
  }
  return seen;
}

/**
 * Runs a script with stand-ins for `supabase` and `git` first on the PATH.
 * Every `supabase` call is recorded; `listing` is what `functions list` prints.
 */
function run(script, args, { input = "", listing = "", failList = false, failOn = null, dirty = false } = {}) {
  const bin = mkdtempSync(join(tmpdir(), "moneko-release-scripts-"));
  const log = join(bin, "calls.log");
  writeFileSync(join(bin, "listing.txt"), listing);
  writeFileSync(join(bin, "supabase"), `#!/bin/bash
echo "$*" >> "${log}"
if [[ "$1 $2" == "functions list" ]]; then
  ${failList ? "echo 'not logged in' >&2; exit 1" : `cat "${join(bin, "listing.txt")}"; exit 0`}
fi
if [[ -n "${failOn ?? ""}" && "$3" == "${failOn ?? ""}" ]]; then echo "deploy failed" >&2; exit 1; fi
exit 0
`);
  writeFileSync(join(bin, "git"), `#!/bin/bash
if [[ "$1" == "status" ]]; then ${dirty ? "echo ' M supabase/functions/save-expense/index.ts'" : "true"}; exit 0; fi
if [[ "$1" == "rev-parse" ]]; then echo "release"; exit 0; fi
exit 0
`);
  for (const name of ["supabase", "git"]) chmodSync(join(bin, name), 0o755);
  try {
    const result = spawnSync("/bin/bash", [script, ...args], {
      input, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
    return { status: result.status, out: result.stdout + result.stderr, calls };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

const deployCalls = (calls) => calls.filter((call) => call.startsWith("functions deploy "))
  .map((call) => call.split(" ")).map((words) => ({ name: words[2], ref: words[4], gatewayCheckOff: words.includes("--no-verify-jwt"), words }));

test("the deploy script deploys every function of the release once, and none that is left out or retired", () => {
  const { status, calls } = run(DEPLOY, ["--dev"]);
  assert.equal(status, 0);
  const deployed = deployCalls(calls);
  assert.equal(calls.length, deployed.length, "the script runs nothing but deploys");
  const expected = repoFunctions.filter((name) => !LEFT_OUT.includes(name));
  assert.deepEqual(deployed.map(({ name }) => name).sort(), expected);
  for (const { name, ref, words } of deployed) {
    assert.equal(ref, DEV, name);
    assert.deepEqual(words.slice(0, 5), ["functions", "deploy", name, "--project-ref", DEV]);
    assert(!RETIRED.includes(name), `${name} is retired`);
  }
  for (const name of LEFT_OUT) assert(repoFunctions.includes(name), `${name} is gone from the repository: remove it from this list`);
});

test("each function is deployed with the gateway setting of supabase/config.toml", () => {
  const deployed = deployCalls(run(DEPLOY, ["--dev"]).calls);
  const off = gatewayCheckOff();
  for (const name of off) assert(repoFunctions.includes(name), `config.toml names ${name}, which is not a function`);
  assert.deepEqual(
    deployed.filter(({ gatewayCheckOff: flag }) => flag).map(({ name }) => name).sort(),
    off.filter((name) => !LEFT_OUT.includes(name)).sort(),
  );
});

test("a function that sends the internal key to other functions is deployed after the ones it can call", () => {
  const order = deployCalls(run(DEPLOY, ["--dev"]).calls).map(({ name }) => name);
  // Callers build their request headers with buildInternalInvokeHeaders (shared/auth.ts defines it).
  const callers = order.filter((name) => [...sourcesOf(join(functionsDir, name, "index.ts"))]
    .some((file) => !file.endsWith(join("shared", "auth.ts")) && readFileSync(file, "utf8").includes("buildInternalInvokeHeaders(")));
  assert(callers.includes("telegram-ai-bot") && callers.includes("classify-notification-capture"), "the callers are found");
  const firstCaller = Math.min(...callers.map((name) => order.indexOf(name)));
  assert.deepEqual(order.slice(firstCaller).sort(), [...callers].sort(), "nothing but callers follows the first caller");
  // The one caller that another caller calls.
  assert(order.indexOf("bank-sync-processor") < order.indexOf("plaid-exchange-public-token"));
});

test("Production is deployed only after the operator typed the word, Dev without a question", () => {
  const refused = run(DEPLOY, ["--prod"], { input: "yes\n" });
  assert.equal(refused.status, 1);
  assert.deepEqual(refused.calls, []);

  const confirmed = run(DEPLOY, ["--prod"], { input: "deploy\n" });
  assert.equal(confirmed.status, 0, confirmed.out);
  assert(deployCalls(confirmed.calls).every(({ ref }) => ref === PROD));
  assert.equal(deployCalls(confirmed.calls).length, repoFunctions.length - LEFT_OUT.length);
});

test("a dry run, uncommitted functions, a missing or unknown argument deploy nothing", () => {
  const dry = run(DEPLOY, ["--prod", "--dry-run"]);
  assert.deepEqual([dry.status, dry.calls], [0, []]);
  assert(dry.out.includes("supabase functions deploy save-expense --project-ref pbopcsmrcykdzbilpilf --no-verify-jwt"));
  assert(dry.out.includes("supabase functions deploy get-subscription --project-ref pbopcsmrcykdzbilpilf\n"));

  const dirty = run(DEPLOY, ["--dev"], { dirty: true });
  assert.deepEqual([dirty.status, dirty.calls], [1, []]);
  assert.deepEqual([run(DEPLOY, []).status, run(DEPLOY, []).calls], [2, []]);
  assert.deepEqual([run(DEPLOY, ["--dev", "--force"]).status, run(DEPLOY, ["--dev", "--force"]).calls], [2, []]);
});

test("a deploy that fails stops the script at that function", () => {
  const { status, calls, out } = run(DEPLOY, ["--dev"], { failOn: "create-wallet-transfer" });
  assert.notEqual(status, 0);
  assert.equal(deployCalls(calls).at(-1).name, "create-wallet-transfer");
  assert(!out.includes("functions deployed. Next"));
});

// As the CLI prints it, with the columns in any order and some functions that stay.
const listing = (names) => ["ID | NAME | SLUG | STATUS | VERSION", ...["send-email", "save-expense", "twilio-whatsapp-ai-bot", ...names]
  .map((name, index) => `  ${index}c0ffee-${index} | ${name} | ${name} | ACTIVE | ${index + 1}`)].join("\n");
const deleteCalls = (calls) => calls.filter((call) => call.startsWith("functions delete ")).map((call) => call.split(" "));

test("the delete script names exactly the retired functions, and none of them is deployed by the release", () => {
  const { status, out, calls } = run(DELETE, ["--prod", "--dry-run"], { listing: listing(RETIRED) });
  assert.equal(status, 0, out);
  assert.deepEqual(calls, [`functions list --project-ref ${PROD}`], "a dry run only reads");
  for (const name of RETIRED) assert(out.includes(`${name} `.padEnd(37) + "deployed: will be deleted"), name);
  const stillDeployed = deployCalls(run(DEPLOY, ["--dev"]).calls).map(({ name }) => name);
  for (const name of RETIRED) assert(!stillDeployed.includes(name), `${name} is retired and still deployed`);
});

test("after one confirmation it deletes the retired functions that are deployed, skips the ones that are gone, and touches nothing else", () => {
  const present = ["get-budget", "chat_stream", "goal-tracker-ai", "update_guest_session"];
  // chat_stream_v2 and my-get-budget only look alike.
  const { status, out, calls } = run(DELETE, ["--dev"], { listing: listing([...present, "chat_stream_v2", "my-get-budget"]), input: "delete\n" });
  assert.equal(status, 0, out);
  assert.deepEqual(deleteCalls(calls).map((words) => words[2]).sort(), [...present].sort());
  for (const words of deleteCalls(calls)) assert.deepEqual(words, ["functions", "delete", words[2], "--project-ref", DEV]);
  assert.equal(calls.length, present.length + 1, "one listing, then only deletes");
  assert(out.includes("set-budget".padEnd(37) + "already gone: skipped"));
  assert(out.includes("4 functions deleted."));
});

test("twilio-whatsapp-webhook is deleted only after its own confirmation; without it the others still go", () => {
  const present = ["twilio-whatsapp-webhook", "twilio-whatsapp-fallback", "finance-update"];
  const kept = run(DELETE, ["--prod"], { listing: listing(present), input: "delete\nyes\n" });
  assert.equal(kept.status, 0, kept.out);
  assert.deepEqual(deleteCalls(kept.calls).map((words) => words[2]).sort(), ["finance-update", "twilio-whatsapp-fallback"]);
  assert(kept.out.includes("kept twilio-whatsapp-webhook"));

  const gone = run(DELETE, ["--prod"], { listing: listing(present), input: "delete\nno twilio number\n" });
  assert.equal(gone.status, 0, gone.out);
  assert.deepEqual(deleteCalls(gone.calls).map((words) => words[2]).sort(), [...present].sort());
  assert(deleteCalls(gone.calls).every((words) => words[4] === PROD));
});

test("nothing is deleted without the confirmation, when the listing cannot be read or is not this project's, or when all are gone", () => {
  const all = { listing: listing(RETIRED) };
  for (const input of ["", "yes\n", "DELETE\n"]) {
    const { status, calls } = run(DELETE, ["--prod"], { ...all, input });
    assert.equal(status, 1, JSON.stringify(input));
    assert.deepEqual(deleteCalls(calls), []);
  }
  const unreadable = run(DELETE, ["--prod"], { failList: true, input: "delete\n" });
  assert.deepEqual([unreadable.status, deleteCalls(unreadable.calls)], [1, []]);
  // An empty or foreign listing must not read as "everything is already gone".
  const foreign = run(DELETE, ["--prod"], { listing: "ID | NAME\n 1 | hello-world", input: "delete\n" });
  assert.deepEqual([foreign.status, deleteCalls(foreign.calls)], [1, []]);

  const nothing = run(DELETE, ["--prod"], { listing: listing([]), input: "delete\n" });
  assert.deepEqual([nothing.status, deleteCalls(nothing.calls)], [0, []]);
  assert(nothing.out.includes("Nothing to delete."));
  assert.deepEqual([run(DELETE, []).status, run(DELETE, ["--everything"]).status], [2, 2]);
});

test("no deploy script of the repository names a function that does not exist", () => {
  for (const file of readdirSync(root).filter((name) => name.startsWith("deploy-") && name.endsWith(".sh"))) {
    let list = null; // inside FUNCTIONS=( … ), CALLERS=( … ) or NO_VERIFY_JWT=( … )
    for (const line of readFileSync(join(root, file), "utf8").split("\n")) {
      const entry = line.trim();
      if (["FUNCTIONS=(", "CALLERS=(", "NO_VERIFY_JWT=("].includes(entry)) list = entry;
      else if (entry === ")") list = null;
      else if (list && entry && !entry.startsWith("#")) {
        assert(repoFunctions.includes(entry), `${file} lists ${entry} in ${list.slice(0, -2)}, which is not in supabase/functions`);
      }
      const words = line.trim().split(" ").filter(Boolean);
      const at = words.indexOf("deploy");
      if (words[0] !== "supabase" || words[1] !== "functions" || at !== 2) continue;
      const name = words[3]?.split('"').join("");
      if (!name || name.startsWith("$")) continue; // a loop variable; the release script's lists are checked above
      assert(repoFunctions.includes(name), `${file} deploys ${name}, which is not in supabase/functions`);
    }
  }
});
