// #1210: what each group of stand-ins in this directory exports, for features/steps/pbi-1210.steps.ts.

/**
 * A stand-in: a file of the repo, relative to it, and each text in its source with what replaces it, with `more` for
 * edits to other files the stand-in needs, such as one that hands the hook on to a child process the run starts.
 */
export type StandIn = { file: string; edits: [string, string][]; more?: StandIn[] };

/** One group's part of the tables the step file reads. */
export type Group = {
  /** The stand-ins the feature describes, by their text, as built so far. */
  standIns: Record<string, StandIn>;
  /** The steps, by `<item>|<behaviour>`, that check that behaviour: as the feature files have them, and as #1210 rewords them. */
  checks: Record<string, RegExp>;
  /** The tests, by `<file>|<behaviour>`, that check that behaviour, by their names. */
  tests: Record<string, RegExp>;
};
