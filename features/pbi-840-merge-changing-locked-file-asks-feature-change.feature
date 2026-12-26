@pbi-840
Feature: A merge that changes a locked feature file to fit the base asks for the feature change
  Every claim that merges the base and hits a conflict gives the merge agent one pass, the `merge`
  attempt. Sometimes the base has changed in a way the item's signed-off scenarios must follow, such
  as a step that was renamed on the base, and the merge agent edits a locked feature file to fit.
  Today nothing checks the merge's commit against the lock. The next stage that restores locked files,
  such as open-pr, puts the file back as it was at the lock commit, so the item's own scenarios no
  longer fit the base and fail.
  With this item, a merge whose commit changes a locked feature file asks for the feature change, the
  way a stage's report can ask today. The item moves from InProgress to FeatureChangeRequest. The
  request holds, for each locked file the merge changed, its text at the lock commit and the merge's
  version. The branch keeps the signed-off files until the owner accepts the request, and the rest of
  the merge is pushed. A merge that changes no locked feature file goes on as today, and every stage
  still restores a locked file it changes, as today.
  In each scenario, item 482's base is "main", and its feature file "features/pbi-482-orders.feature"
  was locked at sign-off. At the lock commit that file holds the step "Given a customer with a basket".
  On "main" that step was renamed "Given a signed-in customer with a basket", and merging "main" into
  the branch conflicts in "src/app.ts". "pia" is the Product Owner. The cell engine runs against a
  fake control plane, agent and repo, and the board is a fake.

  Rule: A merge whose commit changes a locked feature file moves the item to FeatureChangeRequest with the request

    @ac-1
    Scenario: The merge agent edits a locked feature file to fit the base, and the item moves to FeatureChangeRequest
      Given an item 482 claim at the green stage
      And item 482 is InProgress
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent changes "Given a customer with a basket" to "Given a signed-in customer with a basket" in "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then item 482 moves from InProgress to FeatureChangeRequest
      And item 482 is not blocked

    @ac-1
    Scenario: The request holds the file's text at the lock commit and the merge's version
      Given an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent changes "Given a customer with a basket" to "Given a signed-in customer with a basket" in "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then item 482 has a feature change request
      And the request names "features/pbi-482-orders.feature"
      And the request's text before for "features/pbi-482-orders.feature" is the file as it was at the lock commit
      And the request's text after for "features/pbi-482-orders.feature" is the file as the merge's commit has it
      And the request's text after for "features/pbi-482-orders.feature" holds the step "Given a signed-in customer with a basket"

    @ac-1
    Scenario: The request's reason says the merge of the base changed the file
      Given an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent changes "Given a customer with a basket" to "Given a signed-in customer with a basket" in "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then the request's reason for "features/pbi-482-orders.feature" says the merge of "main" changed it

    @ac-1
    Scenario: A merge that changes several locked feature files puts each in the request with its own texts
      Given item 482's feature files "features/pbi-482-orders.feature" and "features/pbi-482-refunds.feature" were locked at sign-off
      And an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent edits both "features/pbi-482-orders.feature" and "features/pbi-482-refunds.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request's text before for "features/pbi-482-orders.feature" is the file as it was at the lock commit
      And the request's text after for "features/pbi-482-orders.feature" is the file as the merge's commit has it
      And the request's text before for "features/pbi-482-refunds.feature" is the file as it was at the lock commit
      And the request's text after for "features/pbi-482-refunds.feature" is the file as the merge's commit has it

    @ac-1
    Scenario: Only the locked files the merge changed are in the request
      Given item 482's feature files "features/pbi-482-orders.feature" and "features/pbi-482-refunds.feature" were locked at sign-off
      And an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent edits only "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then the request names "features/pbi-482-orders.feature"
      And the request doesn't name "features/pbi-482-refunds.feature"

    @ac-1
    Scenario: A merge at address that changes a locked feature file moves the item to FeatureChangeRequest too
      Given an item 482 claim at the address stage with PR 57 open
      And GitHub reports PR 57 as conflicting with its base
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent changes "Given a customer with a basket" to "Given a signed-in customer with a basket" in "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request's text after for "features/pbi-482-orders.feature" holds the step "Given a signed-in customer with a basket"

    @ac-1
    Scenario: A merge that deletes a locked feature file asks for that change too
      Given an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent deletes "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the request names "features/pbi-482-orders.feature"
      And the request's text before for "features/pbi-482-orders.feature" is the file as it was at the lock commit

    @ac-1
    Scenario: The merge's request goes to the owner as a feature change, not as a question about a changed lock
      Given an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent changes "Given a customer with a basket" to "Given a signed-in customer with a basket" in "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then the owner is asked no question that says a locked feature file changed since sign-off
      And the "merge" attempt's message says the merge asks to change "features/pbi-482-orders.feature"

  Rule: The branch keeps the signed-off feature files until the owner accepts, and the rest of the merge is pushed

    @ac-2
    Scenario: The pushed branch holds the signed-off feature file, not the merge's version
      Given an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent changes "Given a customer with a basket" to "Given a signed-in customer with a basket" in "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then item 482 moves from InProgress to FeatureChangeRequest
      And "features/pbi-482-orders.feature" on the pushed branch matches the lock commit
      And every push of the branch has "features/pbi-482-orders.feature" as it was at the lock commit

    @ac-2
    Scenario: The rest of the merge is pushed
      Given an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent changes "Given a customer with a basket" to "Given a signed-in customer with a basket" in "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then item 482 moves from InProgress to FeatureChangeRequest
      And the merge agent's resolution of "src/app.ts" is on the pushed branch
      And the pushed branch holds the commit of "main" the claim fetched

    @ac-2
    Scenario: An item waiting on the merge's request goes no further in its claim
      Given an item 482 claim at the open-pr stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent changes "Given a customer with a basket" to "Given a signed-in customer with a basket" in "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      Then item 482 moves from InProgress to FeatureChangeRequest
      And no agent runs for the open-pr stage
      And the PR is not opened

    @ac-2
    Scenario: Once the owner accepts the merge's request, the branch holds the merge's version and the run resumes at green
      Given an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent changes "Given a customer with a basket" to "Given a signed-in customer with a basket" in "features/pbi-482-orders.feature"
      And the merge agent commits the merge
      When the cell runs the claim
      And "pia" comments "/approve" on item 482
      Then "features/pbi-482-orders.feature" at the head of the item's branch holds the step "Given a signed-in customer with a basket"
      And "features/pbi-482-orders.feature" at the lock holds the step "Given a signed-in customer with a basket"
      And item 482 is no longer in FeatureChangeRequest
      And item 482's run resumes at green

    @ac-2 @regression
    Scenario: An owner who asks for changes leaves the branch with the signed-off feature file
      Given item 482 waits in FeatureChangeRequest on the merge's request to change "features/pbi-482-orders.feature"
      When "pia" comments "/changes Keep the old step" on item 482
      Then item 482 is no longer in FeatureChangeRequest
      And "features/pbi-482-orders.feature" at the head of the item's branch matches the lock commit

  Rule: A merge that changes no locked feature file goes on as today

    @ac-3 @regression
    Scenario: A merge that resolves a conflict outside the feature files goes on to the next stage
      Given an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent changes no feature file
      And the merge agent commits the merge
      When the cell runs the claim
      Then the "merge" attempt ends as passed
      And the run goes on to the green stage
      And item 482 is not in FeatureChangeRequest
      And the owner is asked no question

    @ac-3 @regression
    Scenario: A merge that changes another item's feature file goes on to the next stage
      Given an item 482 claim at the green stage
      And the merge agent resolves the conflict in "src/app.ts"
      And the merge agent edits "features/pbi-17-scheduler.feature", which item 482 didn't lock
      And the merge agent commits the merge
      When the cell runs the claim
      Then the "merge" attempt ends as passed
      And the run goes on to the green stage
      And item 482 is not in FeatureChangeRequest

    @ac-3 @regression
    Scenario: A base that merges with no conflict runs no merge agent and goes on to the next stage
      Given an item 482 claim at the open-pr stage
      And merging "main" into the branch conflicts nowhere
      When the cell runs the claim
      Then no "merge" attempt is recorded
      And item 482 is not in FeatureChangeRequest
      And the PR is opened

  Rule: Every stage still restores a locked feature file it changes, and carries on as today

    @ac-4 @regression
    Scenario Outline: A <stage> attempt that edits a locked feature file has it restored, and the item isn't in FeatureChangeRequest
      Given a run for item 482 that resumes at <stage>
      And the <stage> agent's first attempt edits a scenario in "features/pbi-482-orders.feature"
      And the <stage> agent's second attempt changes no locked feature file and does the stage's work
      When the cell runs
      Then the <stage> agent's second attempt starts from "features/pbi-482-orders.feature" as it was at the lock commit
      And the <stage> stage's second attempt passes
      And item 482 is not in FeatureChangeRequest
      And the owner is asked no question

      Examples:
        | stage   |
        | red     |
        | green   |
        | address |

    @ac-4 @regression
    Scenario: Self-review's fix pass edits a locked feature file, and it's restored and the PR opens
      Given a run for item 482 that resumes at self-review
      And the self-reviewer holds one finding open in its first round and approves in its second
      And the first fix pass edits a scenario in "features/pbi-482-orders.feature"
      When the cell runs
      Then the branch has a commit that restores "features/pbi-482-orders.feature" to the lock commit
      And the self-review stage passes
      And the PR is opened
      And item 482 is not in FeatureChangeRequest
      And the owner is asked no question

    @ac-4 @regression
    Scenario: Open-pr's summary pass edits a locked feature file, and the PR opens with it restored
      Given a run for item 482 that resumes at open-pr
      And the summary pass edits a scenario in "features/pbi-482-orders.feature"
      When the cell runs
      Then the branch has a commit that restores "features/pbi-482-orders.feature" to the lock commit
      And the PR is opened at a head where "features/pbi-482-orders.feature" matches the lock commit
      And item 482 is not in FeatureChangeRequest
      And the owner is asked no question
