// The fixed values of Apple's App Store Server API that Moneko reads. Apple's
// library has them too, but loading it brings 1.9 MB of signing code nothing
// here uses, while someone waits for their purchase to be confirmed.
// _tests/app_store_values_test.ts compares them with the library.
import type {
  Environment as AppleEnvironment,
} from "https://esm.sh/@apple/app-store-server-library@2.0.0?target=deno";

export type Environment = AppleEnvironment;
export const Environment = {
  SANDBOX: "Sandbox",
  PRODUCTION: "Production",
} as unknown as Pick<typeof AppleEnvironment, "SANDBOX" | "PRODUCTION">;

export const Status = {
  ACTIVE: 1,
  EXPIRED: 2,
  BILLING_RETRY: 3,
  BILLING_GRACE_PERIOD: 4,
  REVOKED: 5,
} as const;

export const GetTransactionHistoryVersion = { V2: "v2" } as const;

export const Order = { DESCENDING: "DESCENDING" } as const;

export const ProductType = {
  AUTO_RENEWABLE: "AUTO_RENEWABLE",
  NON_CONSUMABLE: "NON_CONSUMABLE",
} as const;
