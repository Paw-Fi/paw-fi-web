/// <reference lib="deno.ns" />

import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  AI_ANALYSIS_EVIDENCE_CONTEXT,
  isUserConfirmedMerchantSource,
  resolveMerchantInternally,
} from "../shared/merchant-resolver.ts";

// The internal resolver issues its tier reads together. These cases pin the
// unchanged precedence and error behavior the worker and analysis rely on.

type Tier =
  | "exact"
  | "structuredSuppress"
  | "structuredMap"
  | "domain"
  | "aliasExact"
  | "aliasStructured"
  | "analysis";

function fakeDb(
  answers: Partial<Record<Tier, unknown>>,
  failures: Partial<Record<Tier, "error" | "throw">> = {},
) {
  const issued: Tier[] = [];
  const supabase = {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      const tier = (): Tier => {
        if (table === "merchants") return "domain";
        if (table === "merchant_aliases") {
          return filters.normalized_pattern === "descriptor"
            ? "aliasExact"
            : "aliasStructured";
        }
        if (filters.evidence_context_key === AI_ANALYSIS_EVIDENCE_CONTEXT) {
          return "analysis";
        }
        if (filters.evidence_context_key !== "structured_merchant_name") {
          return "exact";
        }
        return filters.action === "suppress"
          ? "structuredSuppress"
          : "structuredMap";
      };
      const settle = () => {
        const current = tier();
        issued.push(current);
        if (failures[current] === "throw") {
          return Promise.reject(new Error(`${current} network failure`));
        }
        return Promise.resolve({
          data: answers[current] ?? null,
          error:
            failures[current] === "error"
              ? new Error(`${current} query error`)
              : null,
        });
      };
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => {
          filters[column] = value;
          return query;
        },
        maybeSingle: settle,
        limit: settle,
      };
      return query;
    },
  };
  return { supabase, issued };
}

const input = {
  userId: "user",
  descriptorKey: "descriptor",
  evidenceContextKey: "merchant_text",
  structuredKey: "structured",
  merchantDomain: "https://www.example.com/",
  mode: "INTERACTIVE_ANALYZE" as const,
};

const everyTierHits = {
  exact: { merchant_id: "exact-merchant", action: "map" },
  structuredSuppress: { id: "suppression" },
  structuredMap: { merchant_id: "structured-merchant" },
  domain: { id: "domain-merchant" },
  aliasExact: [{ merchant_id: "alias-exact" }],
  aliasStructured: [{ merchant_id: "alias-structured" }],
  analysis: { merchant_id: "analysis-merchant" },
};

Deno.test(
  "internal resolution keeps tier precedence when every tier answers",
  async () => {
    const cases: Array<[Partial<Record<Tier, unknown>>, unknown]> = [
      [
        everyTierHits,
        {
          merchantId: "exact-merchant",
          suppressed: false,
          source: "user_exact",
        },
      ],
      [
        { ...everyTierHits, exact: { merchant_id: null, action: "suppress" } },
        {
          merchantId: null,
          suppressed: true,
          source: "suppressed",
        },
      ],
      [
        { ...everyTierHits, exact: null },
        {
          merchantId: null,
          suppressed: true,
          source: "suppressed",
        },
      ],
      [
        { ...everyTierHits, exact: null, structuredSuppress: null },
        {
          merchantId: "structured-merchant",
          suppressed: false,
          source: "user_structured",
        },
      ],
      [
        {
          ...everyTierHits,
          exact: null,
          structuredSuppress: null,
          structuredMap: null,
        },
        { merchantId: "domain-merchant", suppressed: false, source: "domain" },
      ],
      [
        {
          aliasExact: everyTierHits.aliasExact,
          aliasStructured: everyTierHits.aliasStructured,
        },
        {
          merchantId: "alias-exact",
          suppressed: false,
          source: "trusted_exact",
        },
      ],
      [
        { aliasStructured: everyTierHits.aliasStructured },
        {
          merchantId: "alias-structured",
          suppressed: false,
          source: "trusted_structured",
        },
      ],
      // Evidence inferred by analysis is the lowest tier: it applies only
      // when no user choice, evidenced domain or trusted alias answers.
      [
        { analysis: everyTierHits.analysis },
        {
          merchantId: "analysis-merchant",
          suppressed: false,
          source: "auto_analysis",
        },
      ],
      [{}, { merchantId: null, suppressed: false, source: "unresolved" }],
    ];
    for (const [answers, expected] of cases) {
      const { supabase, issued } = fakeDb(answers);
      assertEquals(await resolveMerchantInternally(supabase, input), expected);
      assertEquals(issued.length, 7, "all tiers are read in one round trip");
    }
  },
);

Deno.test(
  "a later tier's failure cannot affect an earlier tier's answer",
  async () => {
    const { supabase } = fakeDb(everyTierHits, {
      domain: "throw",
      aliasExact: "throw",
      aliasStructured: "error",
    });
    assertEquals(await resolveMerchantInternally(supabase, input), {
      merchantId: "exact-merchant",
      suppressed: false,
      source: "user_exact",
    });
  },
);

Deno.test(
  "a domain query error still fails once evaluation reaches the domain tier",
  async () => {
    for (const failure of ["error", "throw"] as const) {
      const { supabase } = fakeDb({}, { domain: failure });
      await assertRejects(() => resolveMerchantInternally(supabase, input));
    }
  },
);

Deno.test(
  "absent keys and domains issue no reads for those tiers",
  async () => {
    const { supabase, issued } = fakeDb({});
    assertEquals(
      await resolveMerchantInternally(supabase, {
        userId: "user",
        evidenceContextKey: "merchant_text",
        descriptorKey: "descriptor",
        structuredKey: null,
        mode: "INTERNAL_ONLY",
      }),
      { merchantId: null, suppressed: false, source: "unresolved" },
    );
    assertEquals(issued.sort(), ["aliasExact", "analysis", "exact"]);
  },
);

Deno.test(
  "automatic evidence is never reported or ranked as the user's own choice",
  async () => {
    // Analysis evidence loses to every user tier, a suppression included.
    for (
      const [answers, source] of [
        [{ exact: { merchant_id: "mine", action: "map" } }, "user_exact"],
        [{ exact: { merchant_id: null, action: "suppress" } }, "suppressed"],
        [{ structuredSuppress: { id: "suppression" } }, "suppressed"],
        [{ structuredMap: { merchant_id: "mine" } }, "user_structured"],
        [{ domain: { id: "domain-merchant" } }, "domain"],
        [{ aliasExact: [{ merchant_id: "alias" }] }, "trusted_exact"],
        [{ aliasStructured: [{ merchant_id: "alias" }] }, "trusted_structured"],
      ] as const
    ) {
      const { supabase } = fakeDb({
        ...answers,
        analysis: { merchant_id: "analysis-merchant" },
      });
      const resolution = await resolveMerchantInternally(supabase, input);
      assertEquals(resolution.source, source);
      assertEquals(resolution.merchantId === "analysis-merchant", false);
    }
    // Automatically recorded rows in a user context keep their place but
    // lose the user label, so they are verified like any other evidence.
    for (
      const [answers, source] of [
        [{
          exact: {
            merchant_id: "auto",
            action: "map",
            evidence_type: "automatic_evidenced_domain",
          },
        }, "auto_exact"],
        [{
          exact: {
            merchant_id: "mine",
            action: "map",
            evidence_type: "user_confirmed_transaction",
          },
        }, "user_exact"],
        [{
          structuredMap: {
            merchant_id: "auto",
            evidence_type: "automatic_logo_dev_structured",
          },
        }, "auto_structured"],
        [{
          structuredMap: {
            merchant_id: "mine",
            evidence_type: "user_confirmed_structured_merchant",
          },
        }, "user_structured"],
      ] as const
    ) {
      const { supabase } = fakeDb(answers);
      const resolution = await resolveMerchantInternally(supabase, {
        ...input,
        merchantDomain: null,
      });
      assertEquals(resolution.source, source);
      assertEquals(
        isUserConfirmedMerchantSource(resolution.source),
        source.startsWith("user_"),
      );
    }
    for (
      const source of [
        "auto_exact",
        "auto_structured",
        "auto_analysis",
        "domain",
        "trusted_exact",
        "trusted_structured",
        "suppressed",
        "unresolved",
      ] as const
    ) {
      assertEquals(isUserConfirmedMerchantSource(source), false);
    }
  },
);

Deno.test(
  "analysis evidence is read only from its own context, never a transaction's",
  async () => {
    const contexts: unknown[] = [];
    const supabase = {
      from(table: string) {
        const filters: Record<string, unknown> = {};
        const settle = () => {
          if (table === "merchant_user_overrides") {
            contexts.push(filters.evidence_context_key);
          }
          return Promise.resolve({ data: null, error: null });
        };
        const query = {
          select: () => query,
          eq: (column: string, value: unknown) => {
            filters[column] = value;
            return query;
          },
          maybeSingle: settle,
          limit: settle,
        };
        return query;
      },
    };
    await resolveMerchantInternally(supabase, input);
    assertEquals(contexts.sort(), [
      AI_ANALYSIS_EVIDENCE_CONTEXT,
      "merchant_text",
      "structured_merchant_name",
      "structured_merchant_name",
    ]);
    // The contexts a saved transaction can carry never include it.
    for (const context of ["merchant_text", "merchant_absent", "structured_merchant_name"]) {
      assertEquals(context === AI_ANALYSIS_EVIDENCE_CONTEXT, false);
    }
  },
);

Deno.test(
  "analysis evidence applies to typed merchant text only, never a bank or raw-text descriptor",
  async () => {
    for (const evidenceContextKey of ["merchant_absent", "structured_merchant_name"]) {
      const { supabase, issued } = fakeDb({
        analysis: { merchant_id: "analysis-merchant" },
      });
      assertEquals(
        await resolveMerchantInternally(supabase, {
          userId: "user",
          descriptorKey: "descriptor",
          evidenceContextKey,
          structuredKey: null,
          mode: "INTERNAL_ONLY",
        }),
        { merchantId: null, suppressed: false, source: "unresolved" },
      );
      assertEquals(issued.includes("analysis"), false);
    }
  },
);
