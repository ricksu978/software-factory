// PATH as a scenario found it (#874). Some scenarios put a fake npm first on PATH in the cucumber worker's own process,
// and one that never took it off again left it for the next scenario in that worker, which then ran the fake in place
// of the real npm. features/support/path.ts keeps PATH before each scenario and puts it back once it has ended.

/** Notes `env`'s PATH now, and gives back what puts it back as it was, unset when it was unset. */
export function keepPath(env: NodeJS.ProcessEnv): () => void {
  const path = env.PATH;
  return () => {
    if (path === undefined) delete env.PATH;
    else env.PATH = path;
  };
}
