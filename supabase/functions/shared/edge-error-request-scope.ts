/**
 * Request-scoped metadata for edge error reports. It follows each request
 * through awaits, timers and background work (AsyncLocalStorage), so a report
 * made anywhere while handling the request, even after the response, carries
 * the request's metadata and the user it affects.
 *
 * The affected user is only ever recorded from a verified identity (see
 * shared/auth.ts) and is stored by the reporter as a one-way hash only.
 */

export interface EdgeErrorRequestScope {
  functionName: string | null;
  requestId: string | null;
  client: string | null;
  /** An error or critical report was made while handling this request. */
  reportedFailure: boolean;
  /**
   * A warning that is not a degraded fallback was made: it is the report of
   * the failure this request answers with, so a returned 5xx is not reported
   * again. A thrown exception still is (only reportedFailure covers that).
   */
  reportedWarning?: boolean;
  /** The verified user of this request, if any. */
  affectedUserId: string | null;
}

interface ScopeStorage {
  run<R>(store: EdgeErrorRequestScope, callback: () => R): R;
  getStore(): EdgeErrorRequestScope | undefined;
}

// Loaded without a top-level await (test loaders compile modules as scripts);
// until it is ready, or where it is unavailable, requests run without a scope
// and reports simply carry no request metadata.
let storage: ScopeStorage | null = null;
export const edgeErrorScopesReady: Promise<void> = import("node:async_hooks")
  .then((module) => {
    storage = new module.AsyncLocalStorage<
      EdgeErrorRequestScope
    >() as ScopeStorage;
  })
  .catch(() => {});

export function currentEdgeErrorScope(): EdgeErrorRequestScope | undefined {
  return storage?.getStore();
}

/**
 * Runs the request in its own scope. With `reuseExisting`, a request already
 * inside a scope (an outer wrapper made one) keeps it.
 */
export async function runInEdgeErrorScope<R>(
  request: Request,
  functionName: string | null,
  run: () => Promise<R>,
  options: { reuseExisting?: boolean } = {},
): Promise<R> {
  await edgeErrorScopesReady;
  const scopes = storage;
  if (!scopes || (options.reuseExisting && scopes.getStore())) return run();
  return scopes.run(
    {
      functionName,
      requestId: firstHeader(request, [
        "x-request-id",
        "x-correlation-id",
        "sb-request-id",
      ]),
      client: firstHeader(request, ["x-client-info"]),
      reportedFailure: false,
      reportedWarning: false,
      affectedUserId: null,
    },
    run,
  );
}

/**
 * Records the verified user of the current request. Call only after the
 * identity was verified (a validated session or a stored owner looked up for
 * an authenticated internal caller), never from a claimed or decoded value.
 */
export function recordEdgeErrorAffectedUser(
  userId: string | null | undefined,
): void {
  const scope = currentEdgeErrorScope();
  if (scope && isUuid(userId)) scope.affectedUserId = userId;
}

export function isUuid(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 36) return false;
  for (let index = 0; index < value.length; index++) {
    const character = value[index].toLowerCase();
    const isDash = index === 8 || index === 13 || index === 18 || index === 23;
    if (isDash ? character !== "-" : !isHex(character)) return false;
  }
  return true;
}

function isHex(character: string) {
  return (
    (character >= "0" && character <= "9") ||
    (character >= "a" && character <= "f")
  );
}

function firstHeader(request: Request, names: string[]): string | null {
  for (const name of names) {
    const value = request.headers.get(name)?.trim();
    if (value) return value.length <= 80 ? value : `${value.slice(0, 77)}...`;
  }
  return null;
}
