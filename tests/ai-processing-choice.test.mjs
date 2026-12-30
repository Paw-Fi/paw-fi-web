// The user decides whether AI may process their data (20261229110500,
// functions/shared/ai-processing-choice.ts). These tests read the code: no
// function can reach AI without asking what the user has decided, and no bank
// sync can reach AI at all. What each function answers with AI turned off is
// tested where that function is tested.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { LOCALES } from "../src/i18n/locales.ts";
import { translations } from "./support/i18n.mjs";
import { AI_PROCESSING_OFF, readAiProcessingChoice } from "../supabase/functions/shared/ai-processing-choice.ts";
import { bankPaymentForAi, withoutPersonalNumbers } from "../supabase/functions/sort-bank-payments/ai-payload.ts";

const root = fileURLToPath(new URL("../supabase/functions/", import.meta.url));
// Goals is abandoned: its code is neither released nor kept up.
const functions = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "index.ts")))
  .map((entry) => entry.name)
  .filter((name) => name !== "goal-tracker-ai");

const importsOf = new Map();
/** The local files a file loads, at start or later. */
function imports(file) {
  if (!importsOf.has(file)) {
    const found = [];
    const visit = (node) => {
      if (
        (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) ||
        (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly)
      ) {
        found.push(node.moduleSpecifier.text);
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        assert.ok(ts.isStringLiteral(node.arguments[0]), `${file} loads a file this test cannot follow`);
        found.push(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true));
    importsOf.set(file, found.filter((name) => name.startsWith(".")).map((name) => join(dirname(file), name)));
  }
  return importsOf.get(file);
}

function filesOf(name) {
  const files = new Set([join(root, name, "index.ts")]);
  for (const file of files) {
    if (file.endsWith(".ts")) for (const loaded of imports(file)) files.add(loaded);
  }
  return new Set([...files].map((file) => relative(root, file)));
}

test("every function that can reach AI asks first whether the user lets it", () => {
  const reaching = functions.filter((name) => filesOf(name).has("shared/vertex-ai-chat.ts"));
  assert.ok(reaching.length >= 10, reaching.join(", "));
  // It shares one check of texts with the analysis and creates no model.
  const withoutModel = ["email-import-review-submit"];
  for (const name of withoutModel) {
    assert.doesNotMatch(readFileSync(join(root, name, "index.ts"), "utf8"), /VertexAi|VertexGenerativeAI|runEnriched/);
  }
  assert.deepEqual(
    reaching.filter((name) => !filesOf(name).has("shared/ai-processing-choice.ts")),
    withoutModel,
  );
});

test("syncing a bank never needs AI and never reaches it", () => {
  const banking = functions.filter((name) => name.startsWith("plaid-") || name.startsWith("bank-"));
  assert.ok(banking.includes("plaid-sync-transactions") && banking.includes("bank-sync-processor"), banking.join(", "));
  for (const name of banking) {
    const files = filesOf(name);
    for (const file of ["shared/vertex-ai-chat.ts", "shared/ai-processing-choice.ts"]) {
      assert.equal(files.has(file), false, `${name} loads ${file}`);
    }
  }
});

test("only one file talks to Google's models, and one more reads scanned documents for the analysis", () => {
  const named = readdirSync(root, { recursive: true })
    .filter((file) => file.endsWith(".ts") && !file.startsWith("_") && !file.startsWith("goal-tracker-ai/"))
    .filter((file) => {
      const text = readFileSync(join(root, file), "utf8");
      return ["aiplatform.googleapis.com", "generativelanguage.googleapis.com", "documentai.googleapis.com", "@google/generative-ai"]
        .some((host) => text.includes(host));
    });
  assert.deepEqual(named.sort(), ["shared/import/pdf.ts", "shared/vertex-ai-chat.ts"]);
  const scanning = functions.filter((name) => filesOf(name).has("shared/import/pdf.ts"));
  assert.deepEqual(scanning.filter((name) => !filesOf(name).has("shared/vertex-ai-chat.ts")), []);
});

test("a choice that cannot be read is not taken for a yes", async () => {
  const client = (answer) => {
    const query = { select: () => query, eq: () => query, maybeSingle: async () => answer };
    return { from: () => query };
  };
  assert.equal(await readAiProcessingChoice(client({ data: { is_allowed: true }, error: null }), "user"), true);
  assert.equal(await readAiProcessingChoice(client({ data: { is_allowed: false }, error: null }), "user"), false);
  assert.equal(await readAiProcessingChoice(client({ data: null, error: null }), "user"), null, "never asked");
  await assert.rejects(readAiProcessingChoice(client({ data: null, error: new Error("offline") }), "user"), /offline/);
});

test("both apps know the code that says AI is off", () => {
  assert.equal(AI_PROCESSING_OFF, "AI_PROCESSING_OFF");
  for (const app of ["../../moneko-mobile/lib/features/privacy", "../../moneko-desktop/src/features/privacy"]) {
    const folder = fileURLToPath(new URL(app, import.meta.url));
    if (!existsSync(folder)) continue;
    const text = readdirSync(folder, { recursive: true })
      .filter((file) => file.endsWith(".dart") || file.endsWith(".ts"))
      .map((file) => readFileSync(join(folder, file), "utf8")).join("\n");
    assert.ok(text.includes(AI_PROCESSING_OFF), folder);
  }
});

test("the privacy policy names the switch as both apps do, in every language", () => {
  const says = translations["privacy-policy.moneko_uses_google_gemini_for_selected_ai"];
  for (const catalogs of ["../../moneko-mobile/lib/l10n/app_*.arb", "../../moneko-desktop/src/locales/*.json"]) {
    for (const { code } of LOCALES) {
      const file = fileURLToPath(new URL(catalogs.replace("*", code), import.meta.url));
      if (!existsSync(file)) continue;
      const { aiProcessingTitle } = JSON.parse(readFileSync(file, "utf8"));
      assert.ok(aiProcessingTitle && says[code].includes(aiProcessingTitle), `${file}: ${aiProcessingTitle}`);
    }
  }
});

// ── What AI is told about a bank payment ────────────────────────────────────

test("AI is told the payee, the bank's text, the direction and the currency, and nothing else", () => {
  const payee = {
    type: "expense", merchant: "Pekárna U Anděla", raw_text: "PEKÁRNA U ANDĚLA 0412 PRAHA", currency: "CZK",
    // What the database knows about it as well stays here.
    expense_ids: ["11111111-1111-4111-8111-111111111111"], household_id: "22222222-2222-4222-8222-222222222222",
    amount_cents: 4500, date: "2026-12-01",
  };
  assert.deepEqual(bankPaymentForAi(payee), {
    type: "expense", merchant: "Pekárna U Anděla", description: "PEKÁRNA U ANDĚLA 0412 PRAHA", currency: "CZK",
  });
  assert.deepEqual(bankPaymentForAi({ type: "income", merchant: null, raw_text: "ООО Ромашка", currency: "RUB" }), {
    type: "income", description: "ООО Ромашка", currency: "RUB",
  });
  assert.deepEqual(bankPaymentForAi({ type: "expense", merchant: "ร้านสมชาย", raw_text: "ร้านสมชาย", currency: "THB" }), {
    type: "expense", merchant: "ร้านสมชาย", description: "ร้านสมชาย", currency: "THB",
  });
  assert.deepEqual(bankPaymentForAi({ type: "expense", merchant: null, raw_text: null, currency: "EUR" }), {
    type: "expense", description: "", currency: "EUR",
  });
});

test("numbers that can belong to a person are left out, in every script; names of shops stay whole", () => {
  for (const [text, sent] of [
    // Accounts, cards, phones, references
    ["SEPA DE89 3704 0044 0532 0130 00 Miete", "SEPA DE… Miete"],
    ["CARD 4111-1111-1111-1111 KIOSK", "CARD … KIOSK"],
    ["Interac e-Transfer 416.555.0199", "Interac e-Transfer …"],
    ["Überweisung an anna.schmidt@example.com", "Überweisung an …"],
    ["تحويل ٠١٢٣٤٥٦٧٨٩ أحمد", "تحويل … أحمد"],
    ["โอนเงิน ๐๘๑-๒๓๔-๕๖๗๘", "โอนเงิน …"],
    ["振込 ０１２３４５６７ ヤマダ", "振込 … ヤマダ"],
    ["भुगतान ९८७६५४३२१०", "भुगतान …"],
    ["REF#2026-12-01/99812", "REF#…"],
    // However a bank groups them, also with a day, a time or an amount
    ["ACC 1234  5678  9012 3456", "ACC …"],
    ["A/C 12_34_56_78 J SMITH", "A/C … J SMITH"],
    ["tel 416–555–0199", "tel …"],
    ["টাকা ১২৩৪৫৬৭৮ রহিম", "টাকা … রহিম"],
    ["POS 03/12 14:22 USD 45.00 ACME", "POS … USD 45.00 ACME"],
    ["AMZN 1.234,56 EUR", "AMZN … EUR"],
    // Payment addresses
    ["UPI/jane.doe@okaxis/Rent", "UPI/…/Rent"],
    ["PIX (ana@banco) aluguel", "PIX (…) aluguel"],
    // Shops
    ["7-ELEVEN 2241", "7-ELEVEN 2241"],
    ["SYNTHETIC BAKERY 0412", "SYNTHETIC BAKERY 0412"],
    ["Rossmann 24/7", "Rossmann 24/7"],
    ["Kaufland @ Mall", "Kaufland @ Mall"],
    ["1-800-FLOWERS", "1-800-FLOWERS"],
    ["三菱 七十七銀行", "三菱 七十七銀行"],
    ["نادي النور", "نادي النور"],
    ["", ""],
  ]) assert.equal(withoutPersonalNumbers(text), sent, text);
});
