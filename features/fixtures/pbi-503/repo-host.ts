// PBI 503: the stand-in for src/adapters/github/repo-host.ts's cellRepoHost, swapped in by preload.ts. The practice
// PR is open and has never merged, every write succeeds, and nothing is on the PR but what the run's context carries.
// PBI503_REVIEWS=1 gives it the PR review's calls, so the run's PR review stage runs after address.
export function cellRepoHost(_token: () => Promise<string>) {
  const host: Record<string, unknown> = {
    openOrUpdatePr: async () => ({ number: 7, url: "https://github.com/practice/repo/pull/7" }),
    requestReviewers: async () => {},
    replyToThread: async () => {},
    commentOnPr: async () => {},
    prState: async () => ({ merged: false, closed: false, mergeSha: null }),
  };
  if (process.env.PBI503_REVIEWS === "1") {
    Object.assign(host, {
      postReview: async () => ({ threads: [] }),
      resolveThread: async () => {},
      diffLines: async () => null,
      openReviewComments: async () => [],
      prReviews: async () => [],
    });
  }
  return host;
}
