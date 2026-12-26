// #1322: Open PR sends an item back to Green when no PR body on its commit can meet the "Live evidence" line. It happens
// at most once in a run, and in a cell, so the worker says so as it starts.
export const line =
  "worker: Live evidence that only a change to the branch can meet sends an item from Open PR back to Green, once in a run (#1322)";
