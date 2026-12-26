@pbi-850
Feature: A resumed Green passes without running its agent when the branch head already passed Green's gate, and its resume brief names the factory as the source of the stop
  A Green attempt can be cut short after its gate already passed. A drain, a Prepare restart, a pause, an operator's
  stop or a lost lease can end it, and its work in progress is pushed. The next claim resumes Green and runs its agent
  again on a commit whose suite already passed. That repeats work that was already done and spends tokens.
  With this item, a resumed Green claim looks at the head of the run's branch first. Suppose an earlier attempt's gate
  run passed at that commit and was reported to the cell API, or the CI check the Definition of Done's `ci:` line names
  passed on it. Then Green goes straight to the Definition of Done check at that commit, with no agent call. When that
  check passes, Green passes. A Definition of Done line that fails at that commit sends Green to its agent, with that
  line's failure in its brief. A gate pass at any commit other than the head stands in for nothing, so Green runs its
  agent as it did before.
  An attempt that passed this way says in its message, on Run detail, which commit and which gate run or CI check it
  relied on.
  A resumed Green also gets a new brief. Today's resume brief says only that an earlier attempt "was stopped". An agent
  can read that as its reader asking it to stop, and wait for a go-ahead. With this item, the brief says the factory
  stopped the earlier attempt and why. It tells the agent to carry on without waiting for a go-ahead. It has no wording
  that presents the stop as the reader's request, such as "[Request interrupted by user]", "you asked", "as you
  requested" or "your request to stop".
  The scenarios run the cell engine against a fake control plane, a fake agent, a fake repo host and a fake clock. The
  repo's commands leave a mark in the checkout when they run, so a scenario can tell which commands the cell ran.

  Background:
    Given a run for item 482 whose scenarios were signed off
    And the repo's "bdd.run" is "npm run bdd -- --tags \"not @local\""
    And the repo's "commands.test" is "npm test"
    And the repo's "commands.lint" is "npm run lint"

  Rule: A resumed Green whose branch head passed Green's gate in an earlier attempt checks the Definition of Done there and passes, with no agent call

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test`"
      And the repo's Definition of Done names no CI check

    @ac-1
    Scenario: A Green claim resumed after a drain passes on the earlier gate run with no agent call
      Given Green attempt 1's gate passed at "c0ffee1" and the attempt reported that gate run to the cell API
      And a drain then stopped Green attempt 1 before it finished, and its work in progress was pushed
      And the run's branch is at "c0ffee1"
      When the next claim's cell runs from green
      Then in the next claim Green's agent ran 0 times
      And in the next claim Green checked the Definition of Done at "c0ffee1"
      And Definition of Done line 1 passes
      And the green attempt in the next claim passes

    @ac-1
    Scenario: The Green attempt that passed on the earlier gate run records no agent tokens
      Given Green attempt 1's gate passed at "c0ffee1" and the attempt reported that gate run to the cell API
      And a Prepare restart then stopped Green attempt 1 before it finished, and its work in progress was pushed
      And the run's branch is at "c0ffee1"
      When the next claim's cell runs from green
      Then the green attempt in the next claim records 0 input tokens and 0 output tokens
      And the green attempt in the next claim records no agent call

    @ac-1
    Scenario: The resumed Green passes on the latest of several gate runs when that one is at the head
      Given Green attempt 1's gate passed at "c0ffee1" and the attempt reported that gate run to the cell API
      And Green attempt 2's gate passed at "c0ffee2" and the attempt reported that gate run to the cell API
      And a drain then stopped Green attempt 2 before it finished, and its work in progress was pushed
      And the run's branch is at "c0ffee2"
      When the next claim's cell runs from green
      Then in the next claim Green's agent ran 0 times
      And in the next claim Green checked the Definition of Done at "c0ffee2"
      And the green attempt in the next claim passes

  Rule: A resumed Green whose branch head passed the Definition of Done's CI check passes on that check, with no agent call

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"

    @ac-2
    Scenario: A Green claim resumed after a drain passes on the CI check at the head with no agent call
      Given a drain stopped Green attempt 1 before it finished, and its work in progress was pushed as "c0ffee1"
      And CI has since reported the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      And the run's branch is at "c0ffee1"
      When the next claim's cell runs from green
      Then in the next claim Green's agent ran 0 times
      And in the next claim Green checked the Definition of Done at "c0ffee1"
      And the green attempt in the next claim passes

    @ac-2
    Scenario: Each of the gate's lines names the CI check and its run's URL as its reason
      Given a drain stopped Green attempt 1 before it finished, and its work in progress was pushed as "c0ffee1"
      And CI has since reported the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      And the run's branch is at "c0ffee1"
      When the next claim's cell runs from green
      Then Green's gate line for "bdd.run" passes, with a reason naming the check "ci" and "https://github.com/acme/widgets/actions/runs/7001"
      And Green's gate line for "commands.test" passes, with a reason naming the check "ci" and "https://github.com/acme/widgets/actions/runs/7001"
      And Green's gate line for "commands.lint" passes, with a reason naming the check "ci" and "https://github.com/acme/widgets/actions/runs/7001"

    @ac-2
    Scenario: A Green claim resumed after an operator's stop passes on the CI check at the head with no agent call
      Given an operator's stop ended Green attempt 1 before it finished, and its work in progress was pushed as "c0ffee1"
      And the item was queued again
      And CI has since reported the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      And the run's branch is at "c0ffee1"
      When the next claim's cell runs from green
      Then in the next claim Green's agent ran 0 times
      And the green attempt in the next claim records 0 input tokens and 0 output tokens

  Rule: A gate pass at any commit other than the branch head stands in for nothing, so Green runs its agent as before

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test`"
      And the repo's Definition of Done names no CI check

    @ac-3 @regression
    Scenario: A gate pass at an earlier commit, with work in progress pushed on top, leaves Green running its agent
      Given Green attempt 1's gate passed at "c0ffee1" and the attempt reported that gate run to the cell API
      And Green attempt 1's agent then committed "c0ffee2"
      And a drain then stopped Green attempt 1 before it finished, and its work in progress was pushed
      And the run's branch is at "c0ffee2"
      When the next claim's cell runs from green
      Then in the next claim Green's agent ran 1 time
      And in the next claim Green didn't check the Definition of Done at "c0ffee2" before its agent ran

    @ac-3 @regression
    Scenario: A gate pass at a commit the branch no longer holds leaves Green running its agent
      Given Green attempt 1's gate passed at "c0ffee1" and the attempt reported that gate run to the cell API
      And a drain then stopped Green attempt 1 before it finished
      And the run's branch is at "beef002", which doesn't hold "c0ffee1"
      When the next claim's cell runs from green
      Then in the next claim Green's agent ran 1 time

  Rule: An attempt that passed on an earlier gate pass says in its message which commit and which gate run or CI check it relied on

    @ac-4
    Scenario: Run detail shows the attempt that passed on an earlier gate run naming the commit and that gate run
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test`"
      And the repo's Definition of Done names no CI check
      And Green attempt 1's gate passed at "c0ffee1" and the attempt reported that gate run to the cell API
      And a drain then stopped Green attempt 1 before it finished, and its work in progress was pushed
      And the run's branch is at "c0ffee1"
      And the next claim's cell has run from green
      When a viewer opens the item's Run detail
      Then Run detail shows green attempt 2 with a message naming the commit "c0ffee1"
      And green attempt 2's message on Run detail names Green attempt 1's gate run
      And green attempt 2's message on Run detail says Green's agent didn't run

    @ac-4
    Scenario: Run detail shows the attempt that passed on a CI check naming the commit, the check and its run's URL
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"
      And a drain stopped Green attempt 1 before it finished, and its work in progress was pushed as "c0ffee1"
      And CI has since reported the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      And the run's branch is at "c0ffee1"
      And the next claim's cell has run from green
      When a viewer opens the item's Run detail
      Then Run detail shows green attempt 2 with a message naming the commit "c0ffee1"
      And green attempt 2's message on Run detail names the check "ci"
      And green attempt 2's message on Run detail names "https://github.com/acme/widgets/actions/runs/7001"
      And green attempt 2's message on Run detail says Green's agent didn't run

  Rule: A resumed Green's brief names the factory as the source of the stop, with its reason, and tells the agent to carry on without waiting for a go-ahead

    Background:
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test`"
      And the repo's Definition of Done names no CI check
      And no gate run or CI check passed at the head of the run's branch

    @ac-5
    Scenario Outline: A Green attempt stopped by <stop> is resumed with a brief that names the factory and the stop's reason
      Given <cause> stopped Green attempt 1 before it finished
      And Green attempt 1's work in progress was pushed
      When the next claim's cell runs from green
      Then in the next claim Green's agent ran 1 time
      And Green's brief says the factory stopped the earlier attempt
      And Green's brief gives the stop's reason as <reason>
      And Green's brief tells the agent to carry on without waiting for a go-ahead
      And Green's brief doesn't present the stop as a request from its reader

      Examples:
        | stop               | cause                                                               | reason                               |
        | a drain            | an operator draining the factory with the reason "upgrading Docker" | a drain, for "upgrading Docker"      |
        | a restart          | an operator preparing a restart                                     | a restart of the factory             |
        | a pause            | an operator pausing the factory with the reason "quiet hour"        | a pause, for "quiet hour"            |
        | an operator's stop | an operator stopping the item's run, which was then queued again    | an operator's stop of the item's run |
        | a lost lease       | the cell losing its lease after it pushed its work in progress      | the cell's lease being lost          |

    @ac-5
    Scenario: The resumed brief has none of the wording that reads a stop as the reader's request
      Given an operator draining the factory with the reason "upgrading Docker" stopped Green attempt 1 before it finished
      And Green attempt 1's work in progress was pushed
      When the next claim's cell runs from green
      Then Green's brief doesn't say "[Request interrupted by user]"
      And Green's brief doesn't say "you asked"
      And Green's brief doesn't say "as you requested"
      And Green's brief doesn't say "your request to stop"
      And Green's brief tells the agent to carry on without waiting for a go-ahead

  Rule: A Definition of Done line that fails at the head keeps Green from passing on an earlier gate pass, and Green runs its agent with that line's failure

    @ac-6
    Scenario: A passing gate run at the head with a failing Definition of Done line sends Green to its agent with the failure
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test`"
      And the repo's Definition of Done line 2 is "Prose rules hold. `run: npm run lint:prose`"
      And the repo's Definition of Done names no CI check
      And "npm run lint:prose" exits 1 at "c0ffee1", printing "docs/guide.md: line 4 uses a banned word"
      And Green attempt 1's gate passed at "c0ffee1" and the attempt reported that gate run to the cell API
      And a drain then stopped Green attempt 1 before it finished, and its work in progress was pushed
      And the run's branch is at "c0ffee1"
      When the next claim's cell runs from green
      Then in the next claim Green didn't pass before its agent ran
      And in the next claim Green's agent ran 1 time
      And Green's brief names Definition of Done line 2 as failing at "c0ffee1"
      And Green's brief includes "docs/guide.md: line 4 uses a banned word"

    @ac-6
    Scenario: A passed CI check at the head with a failing Definition of Done line sends Green to its agent with the failure
      Given the repo's Definition of Done line 1 is "Tests pass. `run: npm test` `ci: ci`"
      And the repo's Definition of Done line 2 is "Prose rules hold. `run: npm run lint:prose`"
      And "npm run lint:prose" exits 1 at "c0ffee1", printing "docs/guide.md: line 4 uses a banned word"
      And a drain stopped Green attempt 1 before it finished, and its work in progress was pushed as "c0ffee1"
      And CI has since reported the check "ci" passed on "c0ffee1" at "https://github.com/acme/widgets/actions/runs/7001"
      And the run's branch is at "c0ffee1"
      When the next claim's cell runs from green
      Then in the next claim Green didn't pass before its agent ran
      And in the next claim Green's agent ran 1 time
      And Green's brief names Definition of Done line 2 as failing at "c0ffee1"
      And Green's brief includes "docs/guide.md: line 4 uses a banned word"

