export function merchantAutoResolutionValidationError(
  value: unknown,
): string | null {
  return value !== undefined && typeof value !== "boolean"
    ? "merchantAutoResolutionBlocked must be a boolean"
    : null;
}

export function merchantAutoResolutionPatch(
  value: unknown,
  userOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const error = merchantAutoResolutionValidationError(value);
  if (error) throw new TypeError(error);
  return value === true
    ? {
        merchant_id: null,
        merchant_structured_name: null,
        user_overrides: {
          ...userOverrides,
          merchant_auto_resolution_blocked: true,
        },
      }
    : {};
}

const MERCHANT_DECISION_FIELDS = new Set([
  "merchantCountry",
  "merchant_id",
  "merchant_domain",
  "merchant_structured_name",
  "merchant_resolution_source",
  "merchant_candidates",
  "merchant_logo_url",
  "merchant_auto_resolution_blocked",
]);

/**
 * `item` with the merchant decision of `decided`, which is the same
 * transaction as it was when its merchant was checked.
 */
export function withMerchantDecision(
  item: Record<string, unknown>,
  decided: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries([
    ...Object.entries(item).filter(
      ([field]) => !MERCHANT_DECISION_FIELDS.has(field),
    ),
    ...Object.entries(decided).filter(([field]) =>
      MERCHANT_DECISION_FIELDS.has(field),
    ),
  ]);
}

export function blockAnalyzedMerchantIdentity(
  item: Record<string, unknown>,
): Record<string, unknown> {
  return withMerchantDecision(item, { merchant_auto_resolution_blocked: true });
}

export function analyzedMerchantSaveFields(item: Record<string, unknown>): {
  merchantId?: string;
  merchantStructuredName?: string;
  merchantAutoResolutionBlocked?: boolean;
} {
  if (item.merchant_auto_resolution_blocked === true)
    return { merchantAutoResolutionBlocked: true };
  return {
    ...(typeof item.merchant_id === "string"
      ? { merchantId: item.merchant_id }
      : {}),
    ...(typeof item.merchant_structured_name === "string"
      ? { merchantStructuredName: item.merchant_structured_name }
      : {}),
  };
}
