import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  buildCategoryGuide,
  formatAmount,
} from "../shared/formatting-helpers.ts";

Deno.test(
  "formatting helpers: buildCategoryGuide preserves custom category label",
  () => {
    const guide = buildCategoryGuide(["custom 1", "groceries"]);

    assert(guide.includes("custom 1 ("));
    assert(guide.includes("groceries ("));
  },
);

Deno.test(
  "formatting helpers: buildCategoryGuide does not warn for custom categories",
  () => {
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((part) => String(part)).join(" "));
    };

    try {
      buildCategoryGuide(["custom 1", "custom 2"]);
    } finally {
      console.warn = originalWarn;
    }

    assertEquals(warnings.length, 0);
  },
);

Deno.test(
  "formatting helpers: buildCategoryGuide lists a custom name as stored, never as a built-in alias",
  () => {
    const guide = buildCategoryGuide(["restaurant", "unknown"]);

    // "restaurant" is the user's own category, distinct from "restaurants".
    assert(guide.includes("restaurant ("));
    assert(!guide.includes("restaurants ("));
    // A reserved placeholder is still read as other.
    assert(guide.includes("other ("));
    assert(!guide.includes("unknown ("));
  },
);

Deno.test(
  "formatting helpers: formatInvokeErrorWithResponseBody includes function response body",
  async () => {
    const { formatInvokeErrorWithResponseBody } = await import(
      "../shared/formatting-helpers.ts"
    );
    const error = {
      name: "FunctionsHttpError",
      message: "Edge Function returned a non-2xx status code",
      context: new Response(
        JSON.stringify({ error: "worker failed to boot" }),
        {
          status: 503,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };

    const formatted = await formatInvokeErrorWithResponseBody(error);

    assert(formatted.includes("status=503"));
    assert(
      formatted.includes('responseBody={"error":"worker failed to boot"}'),
    );
  },
);

Deno.test("formatting helpers: amounts use the currency's own decimals (B-52)", () => {
  assertEquals(formatAmount(1500, "JPY"), "¥1500");
  assertEquals(formatAmount(-1500, "KRW"), "₩-1500");
  assertEquals(formatAmount(50.5, "JPY"), "¥50.50");
  assertEquals(formatAmount(1500, "EUR"), "€1500.00");
});
