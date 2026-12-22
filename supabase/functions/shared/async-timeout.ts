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
 * Runs `operation` and, when it has not settled after `hedgeAfterMs`, one
 * identical call alongside it. The first value is used and the other call is
 * cancelled. A call that fails while the other is still running leaves the
 * outcome to that call; when both fail, the later failure is thrown. A call
 * that fails before the delay is not repeated here.
 */
export function runHedged<T>(params: {
  operation: (signal: AbortSignal) => Promise<T>;
  hedgeAfterMs: number;
  signal?: AbortSignal;
  /** Asked when the delay has passed: whether a duplicate is still useful. */
  shouldHedge?: () => boolean;
  onHedge?: (event: "sent" | "won") => void;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (params.signal?.aborted) {
      reject(params.signal.reason);
      return;
    }
    const calls: AbortController[] = [];
    let running = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void, winner?: AbortController) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      for (const call of calls) {
        if (call !== winner)
          call.abort(new Error("Hedged call no longer needed"));
      }
      settle();
    };
    const onAbort = () => finish(() => reject(params.signal?.reason));
    const start = (isHedge: boolean) => {
      const controller = new AbortController();
      calls.push(controller);
      running += 1;
      let call: Promise<T>;
      try {
        call = params.operation(controller.signal);
      } catch (error) {
        call = Promise.reject(error);
      }
      call.then(
        (value) =>
          finish(() => {
            if (isHedge) params.onHedge?.("won");
            resolve(value);
          }, controller),
        (error) => {
          running -= 1;
          if (running === 0) finish(() => reject(error));
        },
      );
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });
    start(false);
    timer = setTimeout(
      () => {
        if (settled || params.shouldHedge?.() === false) return;
        params.onHedge?.("sent");
        start(true);
      },
      Math.max(0, params.hedgeAfterMs),
    );
  });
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
