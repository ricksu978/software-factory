@pbi-412
Feature: An approved feature change adds one commit, even when the decision is handled again after its transaction rolled back
  When the Product Owner approves a feature change request (PBI 365), the factory commits the proposed
  feature files to the item's branch and moves the lock to that commit, inside the transaction that
  records the decision. The commit goes to the repo before that transaction ends. If the transaction then
  fails, the decision is rolled back and the item still waits in FeatureChangeRequest, but the commit
  stays on the branch. Today, when the factory handles the same decision again, it commits the same files
  a second time, so the branch holds two approval commits, and the second changes nothing.
  With this item, committing feature files that the branch's head already holds exactly as given adds
  no commit, and the head itself is the commit the files are at. So an /approve whose proposed files are
  already on the branch adds nothing and moves the lock to the branch's head, and a decision handled
  again after a rollback leaves the branch with the one approval commit it made the first time.
  In each scenario, item 482's feature file "features/pbi-482-orders.feature" was locked at sign-off, and
  at the lock commit it holds the step "Then the order is refused". The green stage asked to change that
  step to "Then the order is held for review", and item 482 waits in FeatureChangeRequest. "pia" is the
  Product Owner. The board, the repo and the agents are fakes.

  Rule: An /approve whose proposed files the branch's head already holds adds no commit, and the lock moves to the head

    @ac-1
    Scenario: The branch's head already holds the proposed feature file, so /approve adds no commit
      Given the head of item 482's branch already holds "features/pbi-482-orders.feature" as the green stage proposed it
      When "pia" comments "/approve" on item 482
      Then the item's branch has no new commit
      And the lock of item 482 is the head of the item's branch
      And "features/pbi-482-orders.feature" at the lock holds the step "Then the order is held for review"

    @ac-1
    Scenario: The item resumes at the stage that asked, though nothing was committed
      Given the head of item 482's branch already holds "features/pbi-482-orders.feature" as the green stage proposed it
      When "pia" comments "/approve" on item 482
      Then the item's branch has no new commit
      And item 482 is no longer in FeatureChangeRequest
      And item 482's run resumes at green
      And the feature change request on item 482 is recorded as approved by "pia"

    @ac-1
    Scenario: The proposed file was committed earlier and the stage's later work sits on top, so the lock moves to the head
      Given an earlier commit on item 482's branch holds "features/pbi-482-orders.feature" as the green stage proposed it
      And the green stage then pushed its change to "src/orders.ts" on top of that commit
      When "pia" comments "/approve" on item 482
      Then the item's branch has no new commit
      And the lock of item 482 is the head of the item's branch
      And the green stage's change to "src/orders.ts" is still on the item's branch

    @ac-1
    Scenario: A request for several feature files that the head already holds adds no commit
      Given item 482's feature files "features/pbi-482-orders.feature" and "features/pbi-482-refunds.feature" were locked at sign-off
      And the green stage asked to change both files
      And the head of item 482's branch already holds both files as the green stage proposed them
      When "pia" comments "/approve" on item 482
      Then the item's branch has no new commit
      And the lock of item 482 is the head of the item's branch

    @ac-1
    Scenario: Approve on the item page, with the proposed file already on the head, adds no commit
      Given the head of item 482's branch already holds "features/pbi-482-orders.feature" as the green stage proposed it
      And "pia" is signed in
      When "pia" presses "Approve" next to the feature change request on item 482's page
      Then the item's branch has no new commit
      And the lock of item 482 is the head of the item's branch

  Rule: A decision handled again after its transaction rolled back leaves one approval commit, with the lock on it

    @ac-2
    Scenario: The same /approve handled again after its transaction failed leaves one approval commit
      Given the factory's record of the next decision on item 482 fails after the approval commit is made
      And "pia" has commented "/approve" on item 482
      When the factory handles that comment a second time
      Then the item's branch has exactly one new commit
      And at that commit "features/pbi-482-orders.feature" holds the step "Then the order is held for review"
      And the lock of item 482 is that commit

    @ac-2
    Scenario: After the retry, the item resumes at the stage that asked and the approval is recorded once
      Given the factory's record of the next decision on item 482 fails after the approval commit is made
      And "pia" has commented "/approve" on item 482
      When the factory handles that comment a second time
      Then the item's branch has exactly one new commit
      And item 482's run resumes at green
      And the feature change request on item 482 is recorded as approved by "pia" once

    @ac-2
    Scenario: A failed transaction leaves the approval commit on the branch, and the retry adds no second one
      Given the factory's record of the next decision on item 482 fails after the approval commit is made
      And "pia" has commented "/approve" on item 482
      And item 482 is still in FeatureChangeRequest
      And the lock of item 482 is still the sign-off commit
      When the factory handles that comment a second time
      Then the item's branch has exactly one new commit
      And the lock of item 482 is the head of the item's branch

    @ac-2
    Scenario: Approve pressed again on the item page after its transaction failed leaves one approval commit
      Given the factory's record of the next decision on item 482 fails after the approval commit is made
      And "pia" is signed in
      And "pia" has pressed "Approve" next to the feature change request on item 482's page
      When "pia" presses "Approve" next to the feature change request on item 482's page again
      Then the item's branch has exactly one new commit
      And the lock of item 482 is that commit

    @ac-2
    Scenario: A request for several feature files handled again after a rollback leaves one approval commit holding both
      Given item 482's feature files "features/pbi-482-orders.feature" and "features/pbi-482-refunds.feature" were locked at sign-off
      And the green stage asked to change both files
      And the factory's record of the next decision on item 482 fails after the approval commit is made
      And "pia" has commented "/approve" on item 482
      When the factory handles that comment a second time
      Then the item's branch has exactly one new commit
      And at that commit both files hold the versions the green stage proposed
      And the lock of item 482 is that commit

  Rule: The fake repo adds no commit when every file it's given already reads the same on the branch's head

    @ac-3
    Scenario: Files the head already holds as given add no commit, and the head is returned
      Given a fake repo whose branch "factory/pbi-482-r1" has "features/pbi-482-orders.feature" at its head reading "Then the order is held for review"
      When the factory commits "features/pbi-482-orders.feature" reading "Then the order is held for review" to "factory/pbi-482-r1"
      Then "factory/pbi-482-r1" has no new commit
      And the commit returned is the head of "factory/pbi-482-r1"

    @ac-3
    Scenario: The same files committed twice add one commit
      Given a fake repo whose branch "factory/pbi-482-r1" has "features/pbi-482-orders.feature" at its head reading "Then the order is refused"
      When the factory commits "features/pbi-482-orders.feature" reading "Then the order is held for review" to "factory/pbi-482-r1"
      And the factory commits "features/pbi-482-orders.feature" reading "Then the order is held for review" to "factory/pbi-482-r1" again
      Then "factory/pbi-482-r1" has exactly one new commit
      And both commits returned are that new commit

    @ac-3
    Scenario: A file that a commit below the head changed, and that reads the same at the head, adds no commit
      Given a fake repo whose branch "factory/pbi-482-r1" has "features/pbi-482-orders.feature" reading "Then the order is held for review" in a commit below its head
      And the head of "factory/pbi-482-r1" changes only "src/orders.ts"
      When the factory commits "features/pbi-482-orders.feature" reading "Then the order is held for review" to "factory/pbi-482-r1"
      Then "factory/pbi-482-r1" has no new commit
      And the commit returned is the head of "factory/pbi-482-r1"

    @ac-3
    Scenario: One file that differs among several still adds one commit, and committing them all again adds none
      Given a fake repo whose branch "factory/pbi-482-r1" has at its head "features/pbi-482-orders.feature" reading "Then the order is held for review" and "features/pbi-482-refunds.feature" reading "Then the refund is refused"
      When the factory commits "features/pbi-482-orders.feature" reading "Then the order is held for review" and "features/pbi-482-refunds.feature" reading "Then the refund needs the order's number" to "factory/pbi-482-r1"
      And the factory commits the same two files to "factory/pbi-482-r1" again
      Then "factory/pbi-482-r1" has exactly one new commit
      And at that commit "features/pbi-482-refunds.feature" reads "Then the refund needs the order's number"
