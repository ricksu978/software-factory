// #1210's stand-ins and checks for #1073's names-ambiguous-steps, #649 and src/bdd/run.test.ts.
import type { Group } from "./types.ts";

export const group: Group = {
  standIns: {
    "the merge check runs the scratch tree's steps, not only a dry run of its scenarios": {
      // The scratch tree links the merge check's files to the repo's, so the merge check loads this file from the repo.
      file: "scripts/merge-check.ts",
      edits: [['tags: "not @local", dryRun: true }', 'tags: "not @local", dryRun: false }']],
    },
  },
  checks: {
    "1073|that the merge check runs none of the scratch tree's steps": /^the merge check ran none of the scratch tree's steps\b/,
  },
  tests: {},
};
