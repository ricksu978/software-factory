@pbi-718 @db
Feature: A reviewer's reply made while address waits on CI still sends the item back to address once it reaches InReview
  The review clock is the time after which a trusted person's review or open-thread comment counts: one
  newer than the clock sends an InReview item back to address on the next poll. The claim that starts an
  address run moves the clock, since that run reads the PR's threads and answers what it finds.
  Since PBI 515, address that pushes a commit while CI on it is still running ends its claim, and the item
  goes back to Queued at address. Once CI finishes, the item is claimed again at address, and that claim
  goes on from where address stopped without the PR addresser reading the threads again. Today that
  second claim moves the clock too. A person who replied while address waited on CI is then treated as
  answered, though no address run ever read the reply, and the item stays InReview with the reply unanswered.
  With this item, only the claim whose address run reads the threads moves the clock. A trusted reply made
  while address waited on CI sends the item back to address on the first poll after it reaches InReview,
  and the "changes_requested" event names that reply as its cause. With no comment made during the wait,
  the item stays InReview, and a comment address already read and answered still doesn't send it back.
  The board, the repo host and the cells are fakes here. Every scenario needs Postgres, which each test
  starts for itself, so cells and CI both run them. The times are one day's wall clock. A comment counts
  only once it has stood two minutes, and every poll here comes more than two minutes after the newest
  comment.

  Background:
    Given the repo's trusted bot is "factory[bot]"
    And "octo" is an allowlisted user
    And "ricksu978" is an allowlisted user
    And the factory holds an item in state "InReview" with an open PR
    And "octo" opened a thread of their own, "Why not use the tax table?", on line 12 of "src/totals.ts" in the item's PR at 09:00
    And the poller sent the item back to address at 09:05

  Rule: A trusted reply made while address waits on CI sends the item back to address once it reaches InReview, naming that reply

    @ac-1
    Scenario: A reply in the thread address answered, made while address waited on CI, sends the item back on the next poll
      Given the address run claimed the item at 10:00 and read its threads
      And the factory replied "Now uses the tax table." inside the thread "Why not use the tax table?" at 10:03
      And address pushed the commit "m3rge01" and ended its claim at 10:05 while CI on it was still running
      And "octo" replied "Not fixed, the export total still skips the tax table." inside the thread "Why not use the tax table?" at 10:10
      And the thread "Why not use the tax table?" is still unresolved
      And CI passed on "m3rge01" at 10:20
      And the item was claimed again at address at 10:25 and went on without the PR addresser running
      And the item reached InReview at 10:30
      When the poller runs once at 10:35
      Then the factory holds the item in state "Queued"
      And the item's run resumes from "address"
      And the item's "changes_requested" event names a thread comment by "octo" reading "Not fixed, the export total still skips the tax table."

    @ac-1
    Scenario: The address run that reply starts is handed the reply
      Given the address run claimed the item at 10:00 and read its threads
      And the factory replied "Now uses the tax table." inside the thread "Why not use the tax table?" at 10:03
      And address pushed the commit "m3rge01" and ended its claim at 10:05 while CI on it was still running
      And "octo" replied "Not fixed, the export total still skips the tax table." inside the thread "Why not use the tax table?" at 10:10
      And CI passed on "m3rge01" at 10:20
      And the item was claimed again at address at 10:25 and went on without the PR addresser running
      And the item reached InReview at 10:30
      When the poller runs once at 10:35
      And the address run claims the item at 10:40 and asks for its context
      Then its trusted comments hold "Not fixed, the export total still skips the tax table." by "octo"

    @ac-1
    Scenario: A new thread a trusted person opened while address waited on CI sends the item back, naming that thread
      Given the address run claimed the item at 10:00 and read its threads
      And address pushed the commit "m3rge01" and ended its claim at 10:05 while CI on it was still running
      And "ricksu978" opened a thread of their own, "Name the retry limit.", on line 30 of "src/totals.ts" in the item's PR at 10:12
      And CI passed on "m3rge01" at 10:20
      And the item was claimed again at address at 10:25 and went on without the PR addresser running
      And the item reached InReview at 10:30
      When the poller runs once at 10:35
      Then the factory holds the item in state "Queued"
      And the item's run resumes from "address"
      And the item's "changes_requested" event names a thread comment by "ricksu978" reading "Name the retry limit."

    @ac-1
    Scenario: A review requesting changes submitted while address waited on CI sends the item back, naming that review
      Given the address run claimed the item at 10:00 and read its threads
      And address pushed the commit "m3rge01" and ended its claim at 10:05 while CI on it was still running
      And "octo" submitted a review requesting changes, "Please also cover the export path.", on the item's PR at 10:12
      And CI passed on "m3rge01" at 10:20
      And the item was claimed again at address at 10:25 and went on without the PR addresser running
      And the item reached InReview at 10:30
      When the poller runs once at 10:35
      Then the factory holds the item in state "Queued"
      And the item's run resumes from "address"
      And the item's "changes_requested" event names a review by "octo" whose summary reads "Please also cover the export path."

    @ac-1
    Scenario: A reply made just before the claim after CI, while the item still waited in Queued, sends the item back
      Given the address run claimed the item at 10:00 and read its threads
      And address pushed the commit "m3rge01" and ended its claim at 10:05 while CI on it was still running
      And CI passed on "m3rge01" at 10:20
      And "octo" replied "Not fixed, the export total still skips the tax table." inside the thread "Why not use the tax table?" at 10:24
      And the item was claimed again at address at 10:25 and went on without the PR addresser running
      And the item reached InReview at 10:30
      When the poller runs once at 10:35
      Then the factory holds the item in state "Queued"
      And the item's run resumes from "address"
      And the item's "changes_requested" event names a thread comment by "octo" reading "Not fixed, the export total still skips the tax table."

  Rule: With no comment made while address waited on CI, the item stays InReview, as today

    @ac-2 @regression
    Scenario: The item that resumed after CI with no new comment stays InReview
      Given the address run claimed the item at 10:00 and read its threads
      And the factory replied "Now uses the tax table." inside the thread "Why not use the tax table?" at 10:03
      And address pushed the commit "m3rge01" and ended its claim at 10:05 while CI on it was still running
      And CI passed on "m3rge01" at 10:20
      And the item was claimed again at address at 10:25 and went on without the PR addresser running
      And the item reached InReview at 10:30
      When the poller runs once at 10:35
      Then the factory holds the item in state "InReview"
      And the item's run doesn't resume from "address"
      And the item has no "changes_requested" event since it came back to InReview

    @ac-2 @regression
    Scenario: Later polls with still no new comment leave the item InReview
      Given the address run claimed the item at 10:00 and read its threads
      And address pushed the commit "m3rge01" and ended its claim at 10:05 while CI on it was still running
      And CI passed on "m3rge01" at 10:20
      And the item was claimed again at address at 10:25 and went on without the PR addresser running
      And the item reached InReview at 10:30
      When the poller runs once at 10:35
      And the poller runs once at 11:35
      Then the factory holds the item in state "InReview"
      And the item has no "changes_requested" event since it came back to InReview

  Rule: A trusted comment address read and answered before it waited on CI doesn't send the item back, as today

    @ac-3 @regression
    Scenario: The person's thread address answered before it waited on CI doesn't send the item back
      Given the address run claimed the item at 10:00 and read its threads
      And the factory replied "Now uses the tax table." inside the thread "Why not use the tax table?" at 10:03
      And address pushed the commit "m3rge01" and ended its claim at 10:05 while CI on it was still running
      And the thread "Why not use the tax table?" is still unresolved
      And CI passed on "m3rge01" at 10:20
      And the item was claimed again at address at 10:25 and went on without the PR addresser running
      And the item reached InReview at 10:30
      When the poller runs once at 10:35
      Then the factory holds the item in state "InReview"
      And the item's run doesn't resume from "address"
      And the item has no "changes_requested" event since it came back to InReview

    @ac-3 @regression
    Scenario: A reply in that thread made before address first read it doesn't send the item back either
      Given "octo" replied "And the export path too, please." inside the thread "Why not use the tax table?" at 09:30
      And the address run claimed the item at 10:00 and read its threads
      And the factory replied "Now uses the tax table on both paths." inside the thread "Why not use the tax table?" at 10:03
      And address pushed the commit "m3rge01" and ended its claim at 10:05 while CI on it was still running
      And the thread "Why not use the tax table?" is still unresolved
      And CI passed on "m3rge01" at 10:20
      And the item was claimed again at address at 10:25 and went on without the PR addresser running
      And the item reached InReview at 10:30
      When the poller runs once at 10:35
      Then the factory holds the item in state "InReview"
      And the item has no "changes_requested" event since it came back to InReview
