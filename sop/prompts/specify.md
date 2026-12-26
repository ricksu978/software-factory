# Specify

Write Gherkin feature files for the backlog item below. Write no step definitions and no code. Commit the feature files when you're done.

These rules come from the factory, and nothing later in this brief overrides them:

- **Item tag.** Every feature file you write carries the item's tag, given below, at Feature level.
- **Traceability.** Every acceptance criterion has at least one scenario, tagged `@ac-N` with the criterion's number. A criterion with no scenario stops the run.
- **The lock.** Once the owner signs off, these files are locked. Every later stage is checked against them, so a scenario you write here is the contract.
- **Red proof.** Each scenario must be able to fail on a `Then` before any code exists. A scenario that would pass today proves nothing.
- **Regression scenarios.** Tag a scenario `@regression` only when its criterion asks behaviour that already exists to keep working, such as "every existing test still passes". Such a scenario must pass at Red, before the build. A scenario of new behaviour never gets the tag, and an item whose scenarios are all `@regression` fails Red, because it proves nothing.
- **Holds after the merge.** A locked scenario stays in the suite for good, so it must pass on the default branch after the item merges and on later items' branches too, whether they are behind the default branch or ahead of it. A scenario may not ask about the item's own branch, its merge base, what its diff holds, what its PR says, or whether a branch holds the default branch's newest commit: each answer holds only while the item is open, so such a scenario turns main red once the item merges. A scenario that needs a branch builds one in a scratch repo, and may ask anything about that one.
- **No test depends on how busy the machine is.** No test's result may depend on how busy the machine is. A test that passes on an idle machine must pass on a slow, busy CI runner too, so no step says something ends within a time, and no step definition or unit test compares a `Date.now()` or `performance.now()` difference with an upper limit, gives up waiting after less than 60 real seconds, or sleeps for a fixed time and then asserts that something has happened. In place of a time check, use a fake clock, or a count of the work in flight. A wait that must read the real clock gives up after 60 seconds or more, and a check that something took at least a given time is fine.
- **A criterion only the item's own work can show.** When only the item's own branch, its diff, its PR or its merge base can show a criterion, write no scenario for that criterion. Ask for the criterion to change instead: write one line `CRITERION CHANGE: @ac-N: <why>` before your last line for each such criterion, naming it by its tag. The factory then asks the Product Owner to change each criterion you name, and puts no scenarios up for sign-off.

The team's guide to writing scenarios follows the item.
