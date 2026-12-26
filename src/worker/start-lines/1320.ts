// #1320: a stage whose push GitHub's rate limit refuses on every try waits for the reset, an hour at most, keeping its
// lease and reporting progress, then pushes the same commit. It happens only once an installation's limit is reached,
// so the worker says so as it starts.
export const line =
  "worker: a stage push refused for GitHub's rate limit waits for the reset, an hour at most, keeping its lease, then pushes the same commit again (#1320)";
