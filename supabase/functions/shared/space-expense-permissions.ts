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
