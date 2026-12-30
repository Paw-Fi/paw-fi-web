/**
 * Fewer waits for the database within one request. A call to it takes a few
 * milliseconds next to the database and about 200 from the user's region, so
 * calls that don't need each other should not wait for each other.
 */

/**
 * Starts a read whose answer is checked further below. Several of them are
 * waited for once, while the checks keep their order: the first refusal stays
 * the first. A check that ends the request before leaves the read alone, so a
 * failure nobody awaits any more must not end the worker.
 */
export function startRead<T>(read: () => PromiseLike<T>): Promise<T> {
  const started = Promise.resolve().then(read);
  started.catch(() => {});
  return started;
}

/**
 * Does what the answer does not need, such as telling the other members of a
 * Space, after the answer: the platform keeps the worker alive until it is
 * done. Without that the caller waits, so the work is never cut off. A failure
 * never reaches the caller, whose request is already stored.
 */
export async function afterAnswer(
  functionName: string,
  work: () => Promise<void>,
): Promise<void> {
  const task = Promise.resolve()
    .then(work)
    .catch((error) => {
      console.error(
        `[${functionName}] Work after the answer failed (non-blocking):`,
        error,
      );
    });
  const runtime = (
    globalThis as {
      EdgeRuntime?: { waitUntil?: (task: Promise<unknown>) => void };
    }
  ).EdgeRuntime;
  if (typeof runtime?.waitUntil === "function") {
    runtime.waitUntil(task);
    return;
  }
  await task;
}
