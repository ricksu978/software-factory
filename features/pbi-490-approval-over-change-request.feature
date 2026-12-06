@pbi-490 @db
Feature: A change request its reviewer has since approved over no longer sends an item back to address
  The poller sends an InReview item back to address when a trusted reviewer asks for changes on its PR. Today a
  review that requested changes with a summary counts for as long as it sits on the PR, even after the same
  reviewer approved the PR, so an item a person has signed off on goes back to address with nothing left to do.
  With this item, a trusted reviewer's newest word is what counts: a change request they approved over later
  asks for nothing, and one they made after approving still does. One reviewer's approval speaks only for that
  reviewer, so it never clears another trusted reviewer's change request. A comment in a person's thread that
  is still unresolved sends the item back whatever its author approved since, as it does today.
  When the item goes back, its "changes_requested" event names the change request that still stands.
  The board, the repo host and the readiness judge are fakes here. Every scenario needs Postgres, which each
  test starts for itself, so cells and CI both run them. Every review here was submitted after the item last
  came to InReview, and has stood longer than the two minutes a comment needs before it counts.

  Background:
    Given the factory holds an item in state "InReview" with an open PR
    And the repo's trusted bot is "factory[bot]"
    And "octo" is an allowlisted user
    And "ricksu978" is an allowlisted user
    And "mallory" is not an allowlisted user

  Rule: A trusted reviewer's change request stops counting once that reviewer approves the PR after it

    @ac-1
    Scenario: A reviewer who requests changes and then approves leaves the item in review
      Given "octo" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:00:00Z"
      And "octo" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "InReview"
      And the item's run doesn't resume from "address"
      And the item has no "changes_requested" event since it came back to InReview

    @ac-1
    Scenario: An approval with a summary of its own clears the reviewer's earlier change request too
      Given "octo" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:00:00Z"
      And "octo" approved the item's PR with the summary "Thanks, the limit is named now.", in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "InReview"
      And the item has no "changes_requested" event since it came back to InReview

    @ac-1
    Scenario: A reviewer who requested changes twice and then approved leaves the item in review
      Given "octo" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:00:00Z"
      And "octo" requested changes on the item's PR with only the summary "Add a test for the limit.", in a review submitted at "2026-12-04T09:05:00Z"
      And "octo" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "InReview"
      And the item has no "changes_requested" event since it came back to InReview

    @ac-1
    Scenario: The approval counts however the reviewer's login was stored on the allowlist
      Given the allowlisted user's login is stored as "RickSu978"
      And "ricksu978" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:00:00Z"
      And "ricksu978" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "InReview"
      And the item has no "changes_requested" event since it came back to InReview

    @ac-1
    Scenario: A change request from someone not trusted doesn't stand in for the one the trusted reviewer approved over
      Given "mallory" requested changes on the item's PR with only the summary "Rewrite all of it.", in a review submitted at "2026-12-04T08:55:00Z"
      And "octo" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:00:00Z"
      And "octo" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "InReview"
      And the item has no "changes_requested" event since it came back to InReview

    @ac-1
    Scenario: With the approved-over change request set aside, an older unresolved thread comment is named as the cause
      Given "ricksu978" opened a thread of their own, "Why not use the tax table?", on the item's PR, in a review submitted at "2026-12-04T08:55:00Z"
      And the thread "Why not use the tax table?" is still unresolved
      And "octo" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:00:00Z"
      And "octo" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "Queued"
      And the item's run resumes from "address"
      And the item's "changes_requested" event names a thread comment by "ricksu978" reading "Why not use the tax table?"
      And the item's "changes_requested" event doesn't name a review by "octo"

  Rule: A change request made after the same reviewer's approval still sends the item back, and is named as the cause

    @ac-2 @regression
    Scenario: A reviewer who approves and then requests changes sends the item back, naming that change request
      Given "octo" approved the item's PR, in a review submitted at "2026-12-04T09:00:00Z"
      And "octo" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "Queued"
      And the item's run resumes from "address"
      And the item's "changes_requested" event names a review by "octo" whose summary reads "Name the retry limit."
      And the item's "changes_requested" event names "2026-12-04T09:10:00Z" as the time that review was submitted

    @ac-2 @regression
    Scenario: A reviewer who requests changes, approves, and requests changes again sends the item back, naming the last request
      Given "octo" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:00:00Z"
      And "octo" approved the item's PR, in a review submitted at "2026-12-04T09:05:00Z"
      And "octo" requested changes on the item's PR with only the summary "Add a test for the limit.", in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "Queued"
      And the item's "changes_requested" event names a review by "octo" whose summary reads "Add a test for the limit."
      And the item's "changes_requested" event names "2026-12-04T09:10:00Z" as the time that review was submitted

    @ac-2
    Scenario: A change request made after its reviewer's approval is named, even when a newer one was approved over
      Given "octo" approved the item's PR, in a review submitted at "2026-12-04T08:50:00Z"
      And "octo" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:00:00Z"
      And "ricksu978" requested changes on the item's PR with only the summary "Add a test for the limit.", in a review submitted at "2026-12-04T09:05:00Z"
      And "ricksu978" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "Queued"
      And the item's run resumes from "address"
      And the item's "changes_requested" event names a review by "octo" whose summary reads "Name the retry limit."
      And the item's "changes_requested" event names "2026-12-04T09:00:00Z" as the time that review was submitted

  Rule: One reviewer's approval clears only that reviewer's own change request

    @ac-3
    Scenario: Of two reviewers who requested changes, the one who didn't approve is named as the cause
      Given "ricksu978" requested changes on the item's PR with only the summary "Add a test for the limit.", in a review submitted at "2026-12-04T09:00:00Z"
      And "octo" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:05:00Z"
      And "octo" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "Queued"
      And the item's run resumes from "address"
      And the item's "changes_requested" event names a review by "ricksu978" whose summary reads "Add a test for the limit."
      And the item's "changes_requested" event names "2026-12-04T09:00:00Z" as the time that review was submitted
      And the item's "changes_requested" event doesn't name a review by "octo"

    @ac-3
    Scenario: When both reviewers approve after their change requests, the item stays in review
      Given "ricksu978" requested changes on the item's PR with only the summary "Add a test for the limit.", in a review submitted at "2026-12-04T09:00:00Z"
      And "octo" requested changes on the item's PR with only the summary "Name the retry limit.", in a review submitted at "2026-12-04T09:05:00Z"
      And "ricksu978" approved the item's PR, in a review submitted at "2026-12-04T09:08:00Z"
      And "octo" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "InReview"
      And the item has no "changes_requested" event since it came back to InReview

  Rule: A comment in a person's unresolved thread sends the item back whatever its author approved since

    @ac-4 @regression
    Scenario: A reviewer's comment in their own unresolved thread sends the item back even after they approve
      Given "octo" opened a thread of their own, "Why not use the tax table?", on the item's PR, in a review requesting changes submitted at "2026-12-04T09:00:00Z"
      And the thread "Why not use the tax table?" is still unresolved
      And "octo" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      When the poller runs once
      Then the factory holds the item in state "Queued"
      And the item's run resumes from "address"
      And the item's "changes_requested" event names a thread comment by "octo" reading "Why not use the tax table?"

    @ac-4 @regression
    Scenario: A reviewer's reply in another person's unresolved thread sends the item back even after they approve
      Given "ricksu978" opened a thread of their own, "Why not use the tax table?", on the item's PR, in a review submitted at "2026-12-04T08:50:00Z"
      And "octo" replied "Not fixed, the total still skips the tax table." inside the thread "Why not use the tax table?", in a review submitted at "2026-12-04T09:00:00Z"
      And the thread "Why not use the tax table?" is still unresolved
      And "octo" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      And "ricksu978" approved the item's PR, in a review submitted at "2026-12-04T09:12:00Z"
      When the poller runs once
      Then the factory holds the item in state "Queued"
      And the item's run resumes from "address"
      And the item's "changes_requested" event names a thread comment by "octo" reading "Not fixed, the total still skips the tax table."

    @ac-4 @regression
    Scenario: A thread resolved after the approval sends nothing back
      Given "octo" opened a thread of their own, "Why not use the tax table?", on the item's PR, in a review requesting changes submitted at "2026-12-04T09:00:00Z"
      And "octo" approved the item's PR, in a review submitted at "2026-12-04T09:10:00Z"
      And "octo" resolved the thread "Why not use the tax table?"
      When the poller runs once
      Then the factory holds the item in state "InReview"
      And the item has no "changes_requested" event since it came back to InReview
