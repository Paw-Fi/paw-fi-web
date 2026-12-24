// Who may change or delete a Shared-Space expense: the member who recorded it
// (expenses.user_id), the Space owner or a Space admin. Ordinary members may
// not touch another member's expense. The expenses row policies (migration
// 20261217100000) apply the same rule to direct writes.

// Final 403 code for a member without that right.
export const SPACE_ROLE_REQUIRED_CODE = "SPACE_ROLE_REQUIRED" as const;
export const SPACE_EXPENSE_EDIT_FORBIDDEN_MESSAGE =
  "Only the person who added this expense, the Space owner or a Space admin can edit it";
export const SPACE_EXPENSE_DELETE_FORBIDDEN_MESSAGE =
  "Only the person who added this expense, the Space owner or a Space admin can delete it";

// A Space owner or admin moves another member's expense only into a Space that
// member is in (owner decision 2026-12-24): elsewhere the person who recorded
// it could no longer see or change it. Final 400, with this machine reason.
export const CREATOR_NOT_IN_TARGET_SPACE_REASON = "CREATOR_NOT_IN_TARGET_SPACE";
export const CREATOR_NOT_IN_TARGET_SPACE_MESSAGE =
  "The person who added this expense is not a member of that Space";

// Expenses that carry a recorded settlement payment cannot be deleted; the
// settlement must be reversed first (migration 20261217101000).
export const SETTLED_EXPENSE_LOCKED_CODE = "SETTLED_EXPENSE_LOCKED";
export const SETTLED_EXPENSE_LOCKED_MESSAGE =
  "This expense is part of a recorded settlement, so it can't be deleted. Contact support if that settlement needs to be reversed.";

export const SETTLED_WALLET_LOCKED_MESSAGE =
  "This wallet holds shared expenses that are part of a recorded settlement, so it can't be deleted. Contact support if that settlement needs to be reversed.";

export function isSpaceManagerRole(role: unknown): boolean {
  return role === "owner" || role === "admin";
}

export function canManageSpaceExpense(params: {
  actorUserId: string;
  expenseUserId: string | null | undefined;
  actorRole: unknown;
}): boolean {
  return (
    (!!params.expenseUserId && params.expenseUserId === params.actorUserId) ||
    isSpaceManagerRole(params.actorRole)
  );
}

// The same rule for a Shared-Space wallet (owner decision 2026-12-22): only
// its creator (accounts.user_id), the Space owner or a Space admin deletes or
// archives it. delete_wallet_hard, the accounts trigger and the accounts
// delete policy (migration 20261222101500) apply it to every other path.
export const SPACE_WALLET_DELETE_FORBIDDEN_MESSAGE =
  "Only the person who added this wallet, the Space owner or a Space admin can delete it";
export const SPACE_WALLET_ARCHIVE_FORBIDDEN_MESSAGE =
  "Only the person who added this wallet, the Space owner or a Space admin can archive it";

export function canManageSpaceWallet(params: {
  actorUserId: string;
  walletUserId: string | null | undefined;
  actorRole: unknown;
}): boolean {
  return canManageSpaceExpense({
    actorUserId: params.actorUserId,
    expenseUserId: params.walletUserId,
    actorRole: params.actorRole,
  });
}
