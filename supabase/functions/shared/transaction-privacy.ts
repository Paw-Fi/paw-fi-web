// A Shared-Space transaction whose privacy_scope is not 'full' belongs to its
// owner (expenses.user_id) alone. Other members of the Space cannot read,
// edit, delete or split it, and no member notification describes it. A
// missing privacy_scope is not 'full': the expenses row policy hides such a
// row from other members too.

export interface PrivacyScopedTransaction {
  user_id?: string | null;
  privacy_scope?: string | null;
}

export function isRestrictedTransaction(
  privacyScope: string | null | undefined,
): boolean {
  return privacyScope !== "full";
}

/** True when the caller is not the owner of a restricted transaction. */
export function isPrivateToAnotherMember(
  transaction: PrivacyScopedTransaction,
  callerUserId: string,
): boolean {
  return (
    isRestrictedTransaction(transaction.privacy_scope) &&
    transaction.user_id !== callerUserId
  );
}

/**
 * The same rule for a service-role read of a Space's transactions, as a
 * PostgREST `or` filter: the caller's own rows plus other members' rows whose
 * privacy_scope is 'full'. Filtering in the query keeps counts and paging
 * right. `callerUserId` must be the authenticated caller's id.
 */
export function visibleToCallerFilter(callerUserId: string): string {
  return `user_id.eq.${callerUserId},privacy_scope.eq.full`;
}
