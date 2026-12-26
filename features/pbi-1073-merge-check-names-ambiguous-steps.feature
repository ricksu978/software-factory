@pbi-1073
Feature: This repo's merge check fails on a step that two step files define, and names the step and both files
  Before the factory merges a PR that is behind its base, it has GitHub merge the PR's head into the base's tip on a
  temporary branch and reads the GitHub check its config names on the merged commit. In this repo, CI runs
  `npm run merge-check` for that check. On "main" after #578 and #579 merged, two step files defined the step "the
  owner reads the Backlog watcher row of the spec's §4". Each branch had passed CI alone, and together they left five
  scenarios ambiguous. The merge check catches that case before the merge.
  Each scenario builds a scratch tree that holds only the few files it needs: the repo's package.json with its
  `merge-check` script and the files that script runs, the one feature file and the step files the scenario names, with
  the repo's installed packages linked in. It doesn't copy the whole repo, so it runs no type check of the repo, none
  of the repo's unit tests and no dry run of the repo's scenarios, and each run takes seconds. Then it runs
  `npm run merge-check` there. The repo itself isn't changed. Today the repo has no `merge-check` script, so every
  scenario here fails until it's built.

  Rule: The merge check fails on a step that two step files define, naming the step and both files

    @ac-6
    Scenario: Two step files that define the same step make the merge check fail and name the step and both files
      Given a scratch tree with only the merge check's files, where a feature file uses the step "the owner reads the Backlog watcher row"
      And the step files "features/steps/pbi-578.steps.ts" and "features/steps/pbi-579.steps.ts" both define the step "the owner reads the Backlog watcher row"
      When "npm run merge-check" runs in the scratch tree
      Then the merge check exits with a non-zero code
      And its output names the ambiguous step "the owner reads the Backlog watcher row"
      And its output names the file "features/steps/pbi-578.steps.ts"
      And its output names the file "features/steps/pbi-579.steps.ts"
      And the merge check ran none of the scratch tree's steps, only a dry run of its scenarios

    @ac-6
    Scenario: Each ambiguous step is named with its own pair of files
      Given a scratch tree with only the merge check's files, where feature files use the steps "the owner reads the Backlog watcher row" and "the poller runs twice"
      And the step files "features/steps/pbi-578.steps.ts" and "features/steps/pbi-579.steps.ts" both define the step "the owner reads the Backlog watcher row"
      And the step files "features/steps/pbi-12.steps.ts" and "features/steps/pbi-985.steps.ts" both define the step "the poller runs twice"
      When "npm run merge-check" runs in the scratch tree
      Then the merge check exits with a non-zero code
      And its output names the ambiguous step "the owner reads the Backlog watcher row" with the files "features/steps/pbi-578.steps.ts" and "features/steps/pbi-579.steps.ts"
      And its output names the ambiguous step "the poller runs twice" with the files "features/steps/pbi-12.steps.ts" and "features/steps/pbi-985.steps.ts"
      And the merge check ran none of the scratch tree's steps, only a dry run of its scenarios

    @ac-6
    Scenario: A tree where every step has one definition passes the merge check
      Given a scratch tree with only the merge check's files, where a feature file uses the step "the owner reads the Backlog watcher row"
      And only the step file "features/steps/pbi-578.steps.ts" defines the step "the owner reads the Backlog watcher row"
      When "npm run merge-check" runs in the scratch tree
      Then the merge check exits with code 0
      And its output names no ambiguous step
      And the merge check ran none of the scratch tree's steps, only a dry run of its scenarios
