/**
 * Independent AI work for one import (document chunks, classification
 * batches) runs a few requests at a time instead of one after another.
 * Small enough to stay inside provider rate limits, with each request
 * keeping its own retry and fallback handling.
 */
export const IMPORT_AI_CONCURRENCY = 3;

/**
 * Maps `items` with at most `limit` workers running at once. Results keep
 * the input order. Items are started strictly in order, and once `canStart`
 * returns false no further item is started, so the started items are always
 * a prefix and every item not started is `undefined`. The first failure
 * rejects, as a sequential loop would.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  canStart: () => boolean = () => true,
): Promise<Array<R | undefined>> {
  const results: Array<R | undefined> = items.map(() => undefined);
  let next = 0;
  let stopped = false;
  const run = async () => {
    while (!stopped && next < items.length) {
      if (!canStart()) {
        stopped = true;
        return;
      }
      const index = next++;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.max(1, Math.min(Math.trunc(limit) || 1, items.length)) },
      run,
    ),
  );
  return results;
}
