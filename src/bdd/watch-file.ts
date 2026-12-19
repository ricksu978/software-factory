// The settings through which `npm run bdd` (src/bdd/run.ts) hears from the cucumber-js run it watches (#649): the file
// src/bdd/watch-plugin.ts writes the run's progress to, and features/support/watch-threads.ts each worker's thread id,
// and the process id of the `npm run bdd` that named it, so a cucumber-js a scenario starts, which inherits both,
// writes nothing there.
export const WATCH_FILE = "BDD_WATCH_FILE";
export const WATCH_PARENT = "BDD_WATCH_PARENT";
