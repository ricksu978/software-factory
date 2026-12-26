// #962: a stage that asks to change a locked feature file has its push checked as any other: at address and PR review
// the Definition of Done lines that name no CI check run at the PR addresser's commit first, and a failed feature-change
// push ends the claim at once through attempt_failed. It happens only on a feature change, so the worker says so as it
// starts.
export const line =
  "worker: a feature-change push runs the Definition of Done lines that name no CI check first at address and PR review, and a failed one ends the claim at once through attempt_failed (#962)";
