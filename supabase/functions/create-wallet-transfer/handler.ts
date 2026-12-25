import { withCors } from "../shared/cors.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { handleWalletTransferMutation } from "../shared/wallet-transfer-mutation.ts";

// Validation, authorization and the atomic write (both legs and the optional
// fee) live in shared/wallet-transfer-mutation.ts and mutate_wallet_transfer_v2.
export const handler = withEdgeErrorReporting<void>(
  "create-wallet-transfer",
  withCors((req: Request) => handleWalletTransferMutation(req, "create")),
);
