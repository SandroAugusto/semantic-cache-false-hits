/**
 * Runs `work(0)`, `work(1)`, ... in order, at most `concurrency` at a time, and returns how many
 * finished. `shouldStop` is asked before each start; work already started always finishes, so the
 * finished indexes are exactly 0 to the returned count - 1. After a failure nothing new starts,
 * and the first error is thrown once the running work settles.
 */
export async function runInOrder(
  total: number,
  concurrency: number,
  shouldStop: () => boolean,
  work: (index: number) => Promise<void>,
): Promise<number> {
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async () => {
    while (!failed && next < total && !shouldStop()) {
      const index = next++;
      try {
        await work(index);
      } catch (error) {
        if (!failed) firstError = error;
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (failed) throw firstError;
  return next;
}
