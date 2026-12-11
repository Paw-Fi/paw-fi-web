/** Internal request scope; never sourced from a transaction payload. */
export interface AnalysisExecutionOptions {
  deadlineAt?: number;
  signal?: AbortSignal;
}

export async function runWithTimeout<T>(params: {
  operation: (signal: AbortSignal) => Promise<T>;
  timeoutMs: number;
  timeoutMessage: string;
  signal?: AbortSignal;
}): Promise<T> {
  if (params.signal?.aborted) throw params.signal.reason;
  if (params.timeoutMs <= 0) throw new Error(params.timeoutMessage);
  const controller = new AbortController();
  let timeoutId: number | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    onAbort = () => {
      controller.abort(params.signal?.reason);
      reject(params.signal?.reason);
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });
    timeoutId = setTimeout(() => {
      const error = new Error(params.timeoutMessage);
      controller.abort(error);
      reject(error);
    }, params.timeoutMs);
  });
  try {
    return await Promise.race([params.operation(controller.signal), timeout]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (onAbort) params.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Waits at most `timeoutMs` for an operation without cancelling it, so the
 * caller can decide whether to keep waiting, continue it in the background,
 * or start other work. The operation must handle its own rejection.
 */
export async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ settled: false }>((resolve) => {
    timer = setTimeout(
      () => resolve({ settled: false }),
      Math.max(0, timeoutMs),
    );
  });
  try {
    return await Promise.race([
      promise.then((value) => ({ settled: true as const, value })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
