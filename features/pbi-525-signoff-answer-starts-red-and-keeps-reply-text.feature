@pbi-525 @db
Feature: Red starts as soon as a sign-off answer arrives, and the sign-off question keeps the owner's reply word for word
  When an item's scenarios wait in SignOff, the Product Owner answers its sign-off question by commenting on the
  item's issue: "/approve" to sign the scenarios off, or "/changes" followed by a reason to send them back. Today an
  approved item waits for the scheduler's next periodic pass before a cell claims it for Red, and the question's record
  keeps only what follows the command: "/approve" leaves an empty answer, and "/changes Cover refunds too" leaves
  "Cover refunds too". With this item, an "/approve" starts a scheduling pass of its own, so a free cell claims the
  item for Red within 60 seconds of the answer without waiting for the periodic pass. When no cell is free, the item
  waits in SignOff and the first scheduling pass after a cell frees up claims it, as today. The question's record
  keeps the owner's whole reply exactly as they wrote it, with the time of the answer. An answer with empty text is
  not taken as the answer: the factory logs an error and the question stays open.

  "The answer's time" is when the owner's comment was posted. In every scenario GitHub delivers the comment at the
  moment it is posted, and the worker handles it straight away. The empty-answer rule is about replies on the item's
  issue. The dashboard's sign-off form, whose note may be empty, is outside this item.
  In each scenario item 41 "Add search" is in "acme/widgets" as issue "#41", and "pat" is its Product Owner. The board,
  GitHub, the repo, the cells and the clock are fakes. The scheduler's periodic pass runs only when a scenario says it
  does. Every scenario needs Postgres, which each test starts for itself.

  Background:
    Given the control plane is running with a fake board
    And "pat" is a product owner whose GitHub login is "pat"
    And the clock reads 10:00:00
    And item 41 "Add search" is in SignOff, with its sign-off question open since 09:30:00

  # ---------------------------------------------------------------------------------------------------------------
  # AC-1: an /approve with a free cell starts Red at once
  # ---------------------------------------------------------------------------------------------------------------
  Rule: When the owner approves and a cell is free, the item is claimed for Red within 60 seconds of the answer, without waiting for the periodic scheduling pass

    @ac-1
    Scenario: An /approve with a free cell has the item claimed for Red within 60 seconds, before the periodic pass runs
      Given one cell is free
      And the scheduler's next periodic pass is due at 10:05:00
      When GitHub delivers a comment "/approve" by "pat" on issue "#41", posted at 10:00:00
      And 60 seconds pass on the clock
      Then item 41 has been claimed by a cell
      And item 41's claim was made no later than 10:01:00
      And item 41's run resumes at "red"
      And the scheduler's periodic pass has not run

    @ac-1
    Scenario: An /approve with a note has the item claimed for Red just as quickly
      Given one cell is free
      And the scheduler's next periodic pass is due at 10:05:00
      When GitHub delivers a comment "/approve Looks good, ship it" by "pat" on issue "#41", posted at 10:00:00
      And 60 seconds pass on the clock
      Then item 41 has been claimed by a cell
      And item 41's claim was made no later than 10:01:00
      And item 41's run resumes at "red"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-2: an /approve with no free cell waits for the first pass after a cell frees up
  # ---------------------------------------------------------------------------------------------------------------
  Rule: When the owner approves and no cell is free, the item waits and is claimed for Red in the first scheduling pass after a cell frees up

    # The factory already claims an approved item in the first scheduling pass once a cell is free. These scenarios
    # keep that working alongside the new pass an /approve starts, so they pass before the build.

    @ac-2 @regression
    Scenario: An approved item with no free cell is claimed for Red in the first pass after a cell frees up
      Given every cell is busy with another item
      When GitHub delivers a comment "/approve" by "pat" on issue "#41", posted at 10:00:00
      And 60 seconds pass on the clock
      Then item 41 has not been claimed
      And item 41 is in SignOff with its sign-off approved
      When a cell frees up at 10:03:00
      And the scheduler runs one pass
      Then item 41 has been claimed by a cell
      And item 41's run resumes at "red"

    @ac-2 @regression
    Scenario: An approved item stays waiting through passes while every cell is still busy
      Given every cell is busy with another item
      When GitHub delivers a comment "/approve" by "pat" on issue "#41", posted at 10:00:00
      And the scheduler runs one pass
      And the scheduler runs one pass
      Then item 41 has not been claimed
      And item 41 is in SignOff with its sign-off approved
      When a cell frees up
      And the scheduler runs one pass
      Then item 41 has been claimed by a cell
      And item 41's run resumes at "red"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-3: an /approve is recorded word for word with its time
  # ---------------------------------------------------------------------------------------------------------------
  Rule: An /approve answer is recorded on the sign-off question exactly as the owner wrote it, with the answer's time

    @ac-3
    Scenario: The sign-off question records "/approve" and the time of the answer
      Given every cell is busy with another item
      When GitHub delivers a comment "/approve" by "pat" on issue "#41", posted at 10:00:00
      Then item 41's sign-off question records the answer text "/approve"
      And item 41's sign-off question records that it was answered at 10:00:00
      And item 41's sign-off question records that "pat" answered it

    @ac-3
    Scenario: An /approve with a note is recorded whole, the command and the note together
      Given every cell is busy with another item
      When GitHub delivers a comment "/approve Looks good, ship it" by "pat" on issue "#41", posted at 10:00:00
      Then item 41's sign-off question records the answer text "/approve Looks good, ship it"
      And item 41's sign-off question records that it was answered at 10:00:00

  # ---------------------------------------------------------------------------------------------------------------
  # AC-4: a /changes is recorded word for word, reason included, with its time
  # ---------------------------------------------------------------------------------------------------------------
  Rule: A /changes answer is recorded on the sign-off question as the owner's full reply, reason included, with the answer's time

    @ac-4
    Scenario: The sign-off question records "/changes" with its reason and the time of the answer
      When GitHub delivers a comment "/changes Cover refunds too" by "pat" on issue "#41", posted at 10:00:00
      Then item 41's sign-off question records the answer text "/changes Cover refunds too"
      And item 41's sign-off question records that it was answered at 10:00:00
      And item 41's sign-off question records that "pat" answered it

    @ac-4
    Scenario: A /changes reason over several lines is recorded whole, line breaks and all
      When GitHub delivers this comment by "pat" on issue "#41", posted at 10:00:00:
        """
        /changes Cover refunds too.

        Also cover partial refunds, and a refund after the order ships.
        """
      Then item 41's sign-off question records this answer text:
        """
        /changes Cover refunds too.

        Also cover partial refunds, and a refund after the order ships.
        """
      And item 41's sign-off question records that it was answered at 10:00:00

  # ---------------------------------------------------------------------------------------------------------------
  # AC-5: an empty answer is refused and logged
  # ---------------------------------------------------------------------------------------------------------------
  Rule: An answer with empty text is not recorded as the answer: the factory logs an error and the question stays open

    @ac-5
    Scenario: An empty reply on the item's issue is not taken as the answer, and is logged as an error
      Given one cell is free
      When GitHub delivers a comment with empty text by "pat" on issue "#41", posted at 10:00:00
      Then the log holds an error saying an answer with empty text arrived for item 41's sign-off question
      And item 41's sign-off question is still open, with no answer recorded
      And item 41 is in SignOff, waiting on the owner's sign-off of its scenarios
      And item 41 has not been claimed

    @ac-5
    Scenario: The question can still be answered after an empty reply was refused
      Given every cell is busy with another item
      And GitHub delivered a comment with empty text by "pat" on issue "#41", posted at 10:00:00
      When GitHub delivers a comment "/approve" by "pat" on issue "#41", posted at 10:02:00
      Then the log holds an error saying an answer with empty text arrived for item 41's sign-off question
      And item 41's sign-off question records the answer text "/approve"
      And item 41's sign-off question records that it was answered at 10:02:00
