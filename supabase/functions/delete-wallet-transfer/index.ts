import { withCors } from "../shared/cors.ts";
import { handleWalletTransferMutation } from "../shared/wallet-transfer-mutation.ts";

// Validation, authorization and the atomic write (both legs and the optional
// fee) live in shared/wallet-transfer-mutation.ts and mutate_wallet_transfer_v2.
Deno.serve(
  withCors((req: Request) => handleWalletTransferMutation(req, "delete")),
);
