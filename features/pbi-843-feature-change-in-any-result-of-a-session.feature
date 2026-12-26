@pbi-843
Feature: A FEATURE CHANGE line in any of a session's results asks for the change, not only one in its last result
  A stage that runs after sign-off asks to change a locked feature file with a line in its report of the
  form "FEATURE CHANGE: <path>: <reason>". One agent session can end more than once: when the agent
  starts a test run in the background, its call ends with a result, the cell hands it the run's result
  once the run is over, and the session carries on to a later result. One agent call can also hold
  more than one result: when a background task the cell didn't take over finishes, its notification
  starts another turn in the same call, and that turn ends with its own result. Today only the
  session's last result is read for FEATURE CHANGE lines, so a request the agent made in an earlier
  result is lost, whichever of the two ways the session ended more than once:
  the locked file is restored silently and the item carries on as if nothing were asked. With this
  item, a FEATURE CHANGE line in any of the session's results asks for the change. A path named in
  more than one result is asked for once, with the reason the later result gives. A session with one
  result goes on as today. In each scenario, item 482's feature file "features/pbi-482-orders.feature"
  was locked at sign-off, and at the lock commit it holds the step "Then the order is refused". Item
  482 is InProgress. The cell engine runs against a fake control plane, agent and repo, and the board
  is a fake.

  Rule: A FEATURE CHANGE line in an earlier result of a session asks for the change

    @ac-1
    Scenario: A request in a session's first result moves the item to FeatureChangeRequest when its last result names none
      Given a run for item 482 that resumes at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent starts a test run in the background
      And the green agent's first result asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the green agent's last result, after the test run's result, asks to change no feature file
      When the cell runs
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"

    @ac-1
    Scenario Outline: A <stage> session's earlier request is asked for whatever its last result says
      Given a run for item 482 that resumes at <stage>
      And the <stage> agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the <stage> agent starts a test run in the background
      And the <stage> agent's first result asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the <stage> agent's last result, after the test run's result, asks to change no feature file
      When the cell runs
      Then item 482 moves from InProgress to FeatureChangeRequest

      Examples:
        | stage   |
        | red     |
        | green   |
        | address |

    @ac-1
    Scenario: A request in a middle result of a session is asked for
      Given a run for item 482 that resumes at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent starts two test runs in the background, one after the other
      And the green agent's first result asks to change no feature file
      And the green agent's second result asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the green agent's last result asks to change no feature file
      When the cell runs
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"

    @ac-1
    Scenario: Files asked for in different results of a session are all asked for
      Given item 482's feature files "features/pbi-482-orders.feature" and "features/pbi-482-refunds.feature" were locked at sign-off
      And a run for item 482 that resumes at green
      And the green agent edits both "features/pbi-482-orders.feature" and "features/pbi-482-refunds.feature"
      And the green agent starts a test run in the background
      And the green agent's first result asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the green agent's last result asks to change "features/pbi-482-refunds.feature" because "A refund needs the order's number"
      When the cell runs
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"
      And the request names "features/pbi-482-refunds.feature" with the reason "A refund needs the order's number"

    @ac-1
    Scenario: The locked file asked for in an earlier result is restored and the rest of the stage's work is pushed
      Given a run for item 482 that resumes at green
      And the green agent edits "features/pbi-482-orders.feature" and "src/orders.ts" in one commit
      And the green agent starts a test run in the background
      And the green agent's first result asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the green agent's last result, after the test run's result, asks to change no feature file
      When the cell runs
      Then item 482 moves from InProgress to FeatureChangeRequest
      And "features/pbi-482-orders.feature" on the pushed branch matches the lock commit
      And the green agent's change to "src/orders.ts" is on the pushed branch

    @ac-1
    Scenario: The PBI comment for a request from an earlier result names the file and its reason
      Given a run for item 482 that resumes at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent starts a test run in the background
      And the green agent's first result asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the green agent's last result, after the test run's result, asks to change no feature file
      When the cell runs and the factory handles the move
      Then item 482 on the board has one new comment for the feature change request
      And the comment names "features/pbi-482-orders.feature"
      And the comment gives the reason "An empty order is held, not refused"

    @ac-1
    Scenario: A request in an earlier result of a single agent call is asked for
      Given a run for item 482 that resumes at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent's one call ends its first turn with a result that asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And a background task the cell didn't take over then finishes, and its notification starts a second turn in the same call
      And that second turn's result asks to change no feature file
      And the call's messages are read the way a real agent call reads them
      When the cell runs
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"

  Rule: A path named in more than one result is asked for once, with the later reason

    @ac-2
    Scenario: A path named in the first two of three results is asked for once, with the second reason
      Given a run for item 482 that resumes at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent starts two test runs in the background, one after the other
      And the green agent's first result asks to change "features/pbi-482-orders.feature" because "An empty order is refused"
      And the green agent's second result asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the green agent's last result asks to change no feature file
      When the cell runs
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" exactly once
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"
      And the request does not give the reason "An empty order is refused"

    @ac-2
    Scenario: The PBI comment for a path named in two results shows it once, with the later reason
      Given a run for item 482 that resumes at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent starts two test runs in the background, one after the other
      And the green agent's first result asks to change "features/pbi-482-orders.feature" because "An empty order is refused"
      And the green agent's second result asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      And the green agent's last result asks to change no feature file
      When the cell runs and the factory handles the move
      Then item 482 on the board has one new comment for the feature change request
      And the comment names "features/pbi-482-orders.feature" exactly once
      And the comment gives the reason "An empty order is held, not refused"
      And the comment does not give the reason "An empty order is refused"

  Rule: A session with one result goes on as today

    @ac-3 @regression
    Scenario: A session whose one result asks to change a locked file moves the item to FeatureChangeRequest
      Given a run for item 482 that resumes at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      When the cell runs
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"

    @ac-3 @regression
    Scenario: A session whose one result names a path twice asks for it once, with the later reason
      Given a run for item 482 that resumes at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is refused"
      And the green agent's report asks to change "features/pbi-482-orders.feature" because "An empty order is held, not refused"
      When the cell runs
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature" exactly once
      And the request names "features/pbi-482-orders.feature" with the reason "An empty order is held, not refused"

    @ac-3 @regression
    Scenario: A session whose one result asks for nothing has its edit to a locked file undone and the item carries on
      Given a run for item 482 that resumes at green
      And the green agent changes "Then the order is refused" to "Then the order is held for review" in "features/pbi-482-orders.feature"
      And the green agent's report asks to change no feature file
      When the cell runs
      Then "features/pbi-482-orders.feature" on the branch matches the lock commit
      And item 482 is not in FeatureChangeRequest
      And the owner is asked no question

    @ac-3 @regression
    Scenario: A session's last result is still its stage's message
      Given a run for item 482 that resumes at green
      And the green agent starts a test run in the background
      And the green agent's first result says "Waiting for the tests" and asks to change no feature file
      And the green agent's last result, after the test run's result, says "The order is held for review" and asks to change no feature file
      When the cell runs
      Then the green attempt's message holds "The order is held for review"
      And the green attempt's message doesn't hold "Waiting for the tests"
