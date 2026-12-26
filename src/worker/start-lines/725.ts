// #725: an item reaching address while something on its PR's head is unfinished is rare, so the worker prints this as
// it starts.
export const line = "worker: an item waiting for address isn't claimed while a check on its PR's head commit is unfinished, up to the repo's ci_pending_minutes (#725)";
