// The runs the PBI 376 steps start ahead (features/steps/pbi-376.steps.ts): one script per fault, one after another,
// while the worker that started them goes on with other scenarios. Some of those scenarios change process.env for as
// long as they run. For example, PBI 215's, 399's, 437's and 550's steps put a fake npm first on PATH. So each run
// gets the environment as it was when the runs were started, not as it is when that run's turn comes (PBI 571).

/**
 * Runs `run` for each of `order`, one after another. Each call gets a copy of process.env taken now, when inTurn is
 * called. `each` gets each result as it comes.
 */
export async function inTurn<K, R>(
  order: readonly K[],
  run: (k: K, env: NodeJS.ProcessEnv) => Promise<R>,
  each: (k: K, r: R) => void,
): Promise<void> {
  const env = { ...process.env };
  for (const k of order) each(k, await run(k, { ...env }));
}
