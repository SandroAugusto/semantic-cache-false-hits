/**
 * Runs `work(0)`, `work(1)`, ... in order, at most `concurrency` at a time. `shouldStop` is asked
 * before each start. Work that resolves `false` gave up partway and does not count as finished.
 * Returns the length of the unbroken run of finished indexes from 0, so the indexes below the
 * returned count are all complete; work that finished after a gap is left out. After a failure
 * nothing new starts, and the first error is thrown once the running work settles.
 */
export async function runInOrder(
  total: number,
  concurrency: number,
  shouldStop: () => boolean,
  work: (index: number) => Promise<boolean | void>,
): Promise<number> {
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const finished: boolean[] = [];
  const worker = async () => {
    while (!failed && next < total && !shouldStop()) {
      const index = next++;
      try {
        finished[index] = (await work(index)) !== false;
      } catch (error) {
        if (!failed) firstError = error;
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (failed) throw firstError;
  let count = 0;
  while (finished[count]) count++;
  return count;
}
