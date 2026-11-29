@pbi-336
Feature: PBI 227's feature narrative gives the reasons spec §8 gives for a child shown as Not in the factory
  A Split parent's Run detail lists the children its split filed, each with its state, or "Not in the factory" for
  a child the factory doesn't hold (PBI 227). The narrative of PBI 227's feature file still explains that as a child
  waiting for somebody to put the opt-in label on it. Since PBI 237 the factory files a split's children with the
  opt-in label, so that reason is out of date. Spec §8 gives the reasons that hold now: no poll has listed the child
  yet, or the child is without the opt-in label because the owner took it off or because a split of a
  factory-filed item filed it unlabelled.
  With this item, the narrative of features/pbi-227-split-parent-shown.feature gives those reasons and no longer
  says a child waits for somebody to add the label. Only the narrative changes. PBI 227's rules and scenarios stay
  as they are, and so does what Run detail and Floor show.
  The scenarios that read PBI 227's feature file and spec §8 need no database. Scenarios tagged @db need Postgres,
  which each test starts for itself, so cells and CI both run them. The board, the repo, the readiness judge and
  the coding model are fakes.

  Rule: PBI 227's narrative gives spec §8's reasons for a child shown as "Not in the factory"

    @ac-1
    Scenario: The narrative says a child no poll has listed yet shows "Not in the factory"
      When a reader reads the narrative of "features/pbi-227-split-parent-shown.feature"
      Then the narrative says a child shows "Not in the factory" when no poll has listed it yet

    @ac-1
    Scenario: The narrative says a child whose opt-in label the owner took off shows "Not in the factory"
      When a reader reads the narrative of "features/pbi-227-split-parent-shown.feature"
      Then the narrative says a child shows "Not in the factory" when it's without the opt-in label because the owner took it off

    @ac-1
    Scenario: The narrative says a child that a split of a factory-filed item filed unlabelled shows "Not in the factory"
      When a reader reads the narrative of "features/pbi-227-split-parent-shown.feature"
      Then the narrative says a child shows "Not in the factory" when it's without the opt-in label because a split of a factory-filed item filed it unlabelled

    @ac-1
    Scenario: Every reason spec §8 gives for "Not in the factory" is in the narrative
      Given a reader has read the reasons spec §8 gives for showing a child as "Not in the factory"
      When a reader reads the narrative of "features/pbi-227-split-parent-shown.feature"
      Then the narrative gives each of those reasons
      And the narrative gives no reason for "Not in the factory" that spec §8 doesn't give

    @ac-1
    Scenario: The narrative no longer says a child waits for somebody to add the opt-in label
      When a reader reads the narrative of "features/pbi-227-split-parent-shown.feature"
      Then the narrative doesn't say a child is "Not in the factory" because nobody has put the opt-in label on it yet
      And the narrative doesn't say a child waits for somebody to add the opt-in label
      And the narrative still says a child the factory holds shows its factory state

    @ac-1
    Scenario: Only the narrative of PBI 227's feature file changes
      When a reader compares "features/pbi-227-split-parent-shown.feature" with its last version before this item
      Then its narrative differs from that version
      And its tag, Background, rules and scenarios are as they were in that version

  Rule: Run detail shows "Not in the factory" for a child of a Split parent that the factory doesn't hold, and Floor leaves that child off its lists

    Background:
      Given a repo "acme/shop" whose board's backlog status is "Backlog" and whose opt-in label is "factory"
      And a parent issue "#40 Checkout redesign" in "acme/shop" on that board, carrying the label "factory"
      And the readiness judge finds the parent issue oversized
      And the coding model proposes a split of the parent issue into "Card payments", "Bank transfers" and "Payment receipts"
      And the repo files those children as issues "#41", "#42" and "#43", in that order

    @ac-2 @regression @db
    Scenario: A child no poll has listed yet shows "Not in the factory" on Run detail
      Given the factory has polled the backlog until the parent issue is Split
      And no poll has listed the children "#41", "#42" and "#43" since the factory filed them
      When a viewer opens the parent's Run detail
      Then under "Split into", children "#41 Card payments", "#42 Bank transfers" and "#43 Payment receipts" each show "Not in the factory"

    @ac-2 @regression @db
    Scenario: A child whose opt-in label the owner took off before a poll listed it shows "Not in the factory" on Run detail
      Given the factory has polled the backlog until the parent issue is Split
      And the owner has taken the label "factory" off child "#42" before any poll listed it
      When the factory polls the backlog again
      And a viewer opens the parent's Run detail
      Then under "Split into", child "#42 Bank transfers" shows "Not in the factory"
      And under "Split into", child "#41 Card payments" shows a factory state, not "Not in the factory"

    @ac-2 @regression @db
    Scenario: A child that a split of a factory-filed item filed unlabelled shows "Not in the factory" on Run detail
      Given the parent issue is itself a child the factory filed for an earlier split
      And the factory has polled the backlog until the parent issue is Split
      And children "#41", "#42" and "#43" were filed without the label "factory"
      When the factory polls the backlog again
      And a viewer opens the parent's Run detail
      Then under "Split into", children "#41 Card payments", "#42 Bank transfers" and "#43 Payment receipts" each show "Not in the factory"

    @ac-2 @regression @db
    Scenario: Floor leaves a child the factory doesn't hold off its lists, and lists a held child as part of its parent
      Given the factory has polled the backlog until the parent issue is Split
      And the owner has taken the label "factory" off child "#42" before any poll listed it
      When the factory polls the backlog again
      And a viewer opens Floor
      Then Floor doesn't list "#42 Bank transfers"
      And Floor shows "#41 Card payments" as "part of #40"
      And Floor doesn't list "#40 Checkout redesign"

    @ac-2 @regression
    Scenario: The SPA's Run detail shows "Not in the factory" for a child the factory doesn't hold
      Given the SPA's pages are rendered with react-dom/server
      And item "#40 Checkout redesign" was split into "#41 Card payments", which is Queued, and "#42 Bank transfers", which the factory doesn't hold
      When a viewer opens its Run detail in the SPA
      Then under "Split into" Run detail lists "#41 Card payments" as "Queued" and "#42 Bank transfers" as "Not in the factory"
