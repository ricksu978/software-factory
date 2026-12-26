@pbi-1202
Feature: The addresser can change a PR's description when a review asks for it, and the factory keeps a person's edits to it
  A PR's description starts with a summary that Open PR's agent writes. After that come the parts the factory
  writes itself: the `Refs` line, the review rounds, the scenario table, the Definition of Done list and the
  shadow risk tier. Today the PR addresser can only change the branch or reply on a thread. A review comment that
  asks for a change to the description can't be fixed, and a thread the addresser marks fixed without a commit
  stays open. Also, when a passing PR review writes the description again, it uses the summary the factory
  stored, so it throws away any edit a person made to the summary on GitHub.
  With this item, the PR addresser can write a new summary for the description. The cell checks it the way it
  checks Open PR's summary: it must start with `## Problem` and hold every section the Definition of Done asks
  for. A summary that passes goes on the PR above the factory's own parts, and the thread the addresser marked
  fixed is resolved with no commit. A summary that fails leaves the description as it was, and the failed check
  goes back to the addresser as a finding in the same attempt. When a person has edited the summary on GitHub
  since the factory last wrote the description, a passing PR review keeps the person's summary and brings only
  the factory's own parts up to date.
  The "summary" is the part of the description before the factory's `Refs` line. The "factory's own parts" are
  everything from the `Refs` line on. Every scenario runs the cell engine against a fake control plane, a fake
  agent, a fake repo host and a fake CI, so it needs no model and no network.

  Background:
    Given a run for item 482 whose PR 57 is open at commit "c0ffee1"
    And the repo's Definition of Done has a line asking for a "Live evidence" section in the PR body
    And the run's shadow risk tier is "Medium"
    And the run's scenario "Orders are saved in batches" passed at Green
    And the factory last wrote PR 57's description with this summary:
      """
      ## Problem

      Orders over 100 items time out.

      ## Live evidence

      The worker prints `orders saved in batches`.
      """
    And CI passes on every commit

  Rule: A new summary that passes the cell's check goes on the PR, and the thread that asked for it is resolved with no commit

    Background:
      Given the run resumes at address
      And "octo"'s unresolved thread "The description should say each batch holds 50 orders." on PR 57 sent the item back to address

    @ac-1
    Scenario: The PR's description holds the new summary, and the thread is resolved
      Given the PR addresser writes this new summary, marks octo's thread fixed and makes no commit:
        """
        ## Problem

        Orders over 100 items time out. Each batch now holds 50 orders.

        ## Live evidence

        The worker prints `orders saved in batches`.
        """
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then the summary part of PR 57's description is:
        """
        ## Problem

        Orders over 100 items time out. Each batch now holds 50 orders.

        ## Live evidence

        The worker prints `orders saved in batches`.
        """
      And the factory resolved the thread "The description should say each batch holds 50 orders."
      And the item moves to InReview

    @ac-1
    Scenario: The change to the description pushes no commit
      Given the PR addresser writes a new summary that says "Each batch now holds 50 orders.", marks octo's thread fixed and makes no commit
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then PR 57's description holds "Each batch now holds 50 orders."
      And the factory resolved the thread "The description should say each batch holds 50 orders."
      And the item's branch on GitHub is still at commit "c0ffee1"

    @ac-1
    Scenario: The PR addresser's reply on the thread is posted before the thread is resolved
      Given the PR addresser writes a new summary that says "Each batch now holds 50 orders.", marks octo's thread fixed and makes no commit
      And the PR addresser replies "The description now gives the batch size." on octo's thread
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then the factory posted the reply "The description now gives the batch size." in the thread "The description should say each batch holds 50 orders."
      And the factory resolved that thread after posting the reply
      And PR 57's description holds "Each batch now holds 50 orders."

    @ac-1
    Scenario: A later passing PR review keeps the addresser's new summary
      Given the PR addresser writes a new summary that says "Each batch now holds 50 orders.", marks octo's thread fixed and makes no commit
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then the last description the factory wrote on PR 57 holds "Each batch now holds 50 orders."

  Rule: The factory's own parts of the description stay the ones the factory writes, whatever the new summary holds

    Background:
      Given the run resumes at address
      And "octo"'s unresolved thread "The description should say each batch holds 50 orders." on PR 57 sent the item back to address

    @ac-2
    Scenario: The new summary goes above the factory's own parts
      Given the PR addresser writes a new summary that says "Each batch now holds 50 orders.", marks octo's thread fixed and makes no commit
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then PR 57's description holds "Each batch now holds 50 orders." before its line "Refs #482"
      And PR 57's description has a scenario table with the row "Orders are saved in batches"
      And PR 57's description has a Definition of Done list naming the "Live evidence" line
      And PR 57's description gives the shadow risk tier as "Medium"

    @ac-2
    Scenario: A new summary that writes its own Refs line, scenario table, Definition of Done list and risk tier doesn't replace the factory's
      Given the PR addresser writes this new summary, marks octo's thread fixed and makes no commit:
        """
        ## Problem

        Orders over 100 items time out. Each batch now holds 50 orders.

        ## Live evidence

        The worker prints `orders saved in batches`.

        Refs #999

        ## Scenarios

        | Scenario | Red | Green |
        |---|---|---|
        | Orders are never saved | failed | passed |

        ## Definition of Done

        - [x] Everything is done

        ## Shadow risk tier

        **Low**. Recorded only, so a person still approves this PR.
        """
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then PR 57's description holds the line "Refs #482"
      And PR 57's description doesn't hold "Refs #999"
      And PR 57's description has a scenario table with the row "Orders are saved in batches"
      And PR 57's description doesn't hold "Orders are never saved"
      And PR 57's description doesn't hold "Everything is done"
      And PR 57's description gives the shadow risk tier as "Medium" and nowhere as "Low"
      And the factory resolved the thread "The description should say each batch holds 50 orders."

  Rule: A new summary that fails the cell's check leaves the description as it was and goes back to the addresser in the same attempt

    Background:
      Given the run resumes at address
      And "octo"'s unresolved thread "The description should say each batch holds 50 orders." on PR 57 sent the item back to address

    @ac-3
    Scenario: A new summary that doesn't start with "## Problem" leaves the description as it was, and the addresser gets the failed check
      Given the PR addresser first writes this new summary, marks octo's thread fixed and makes no commit:
        """
        ## What changes

        Each batch now holds 50 orders.

        ## Live evidence

        The worker prints `orders saved in batches`.
        """
      And given the failed check, the PR addresser writes a new summary that starts with "## Problem" and says "Each batch now holds 50 orders."
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then PR 57's description never held "## What changes"
      And the PR addresser ran 2 times in address's first attempt
      And the PR addresser's second brief says the summary must start with a "## Problem" heading
      And PR 57's description holds "Each batch now holds 50 orders."

    @ac-3
    Scenario: A new summary that lacks the section the Definition of Done asks for leaves the description as it was, and the addresser gets the failed check
      Given the PR addresser first writes this new summary, marks octo's thread fixed and makes no commit:
        """
        ## Problem

        Orders over 100 items time out. Each batch now holds 50 orders.
        """
      And given the failed check, the PR addresser writes a new summary with a "Live evidence" section that says "Each batch now holds 50 orders."
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then PR 57's description never lacked a "Live evidence" section
      And the PR addresser ran 2 times in address's first attempt
      And the PR addresser's second brief names the "Live evidence" line as a finding
      And PR 57's description holds "Each batch now holds 50 orders."

    @ac-3
    Scenario: The failed check doesn't use up an address attempt, and the thread is resolved once the summary passes
      Given the PR addresser first writes a new summary with no "Live evidence" section, marks octo's thread fixed and makes no commit
      And given the failed check, the PR addresser writes a new summary with a "Live evidence" section that says "Each batch now holds 50 orders."
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then address ran 1 attempt
      And no address attempt ended as failed
      And the factory resolved the thread "The description should say each batch holds 50 orders."

    @ac-3
    Scenario: The thread isn't resolved while the new summary still fails the check
      Given the PR addresser writes a new summary with no "Live evidence" section each time it's asked, marks octo's thread fixed and makes no commit
      When the cell runs
      Then the PR addresser's second brief names the "Live evidence" line as a finding
      And the factory didn't resolve the thread "The description should say each batch holds 50 orders."
      And the summary part of PR 57's description is still the one the factory last wrote

  Rule: A passing PR review keeps a person's edit to the summary and brings the factory's own parts up to date

    Background:
      Given the run resumes at pr-review
      And the PR reviewer finds nothing on its first review

    @ac-4
    Scenario: A person's edit to the summary survives the passing PR review
      Given "octo" edited the summary part of PR 57's description on GitHub after the factory last wrote it, to:
        """
        ## Problem

        Orders over 100 items time out, as the support desk reported.

        ## Live evidence

        The worker prints `orders saved in batches`.
        """
      When the cell runs
      Then the summary part of PR 57's description is:
        """
        ## Problem

        Orders over 100 items time out, as the support desk reported.

        ## Live evidence

        The worker prints `orders saved in batches`.
        """
      And the item moves to InReview

    @ac-4
    Scenario: The factory's own parts are brought up to date under the person's summary
      Given "octo" edited the summary part of PR 57's description on GitHub after the factory last wrote it, so it says "as the support desk reported"
      When the cell runs
      Then PR 57's description holds "as the support desk reported" before its line "Refs #482"
      And PR 57's description says "PR review took 1 round."
      And PR 57's description has a scenario table with the row "Orders are saved in batches"
      And PR 57's description gives the shadow risk tier as "Medium"

    @ac-4
    Scenario: A person's change to the factory's own parts is replaced, while their summary is kept
      Given "octo" edited PR 57's description on GitHub after the factory last wrote it, so its summary says "as the support desk reported"
      And "octo"'s edit also changed the shadow risk tier to "Low" and the line "Refs #482" to "Refs #481"
      When the cell runs
      Then PR 57's description holds "as the support desk reported"
      And PR 57's description holds the line "Refs #482"
      And PR 57's description doesn't hold "Refs #481"
      And PR 57's description gives the shadow risk tier as "Medium" and nowhere as "Low"

  Rule: When GitHub refuses the new description after the cell's retries, the thread stays open and the attempt says which write failed

    Background:
      Given the run resumes at address
      And "octo"'s unresolved thread "The description should say each batch holds 50 orders." on PR 57 sent the item back to address
      And the PR addresser writes a new summary that says "Each batch now holds 50 orders.", marks octo's thread fixed and makes no commit

    @ac-5
    Scenario: A write GitHub refuses on every try leaves the thread open and is named in the attempt's message
      Given GitHub refuses every write of PR 57's description with status 502
      When the cell runs
      Then the factory didn't resolve the thread "The description should say each batch holds 50 orders."
      And the message of address attempt 1 names the write of PR 57's description
      And the message of address attempt 1 contains "502"

    @ac-5
    Scenario: The cell tries the write again before it gives up
      Given GitHub refuses every write of PR 57's description with status 502
      When the cell runs
      Then the factory tried to write PR 57's description more than once in address attempt 1
      And the factory didn't resolve the thread "The description should say each batch holds 50 orders."

    @ac-5
    Scenario: A write GitHub refuses once and then takes goes through, and the thread is resolved
      Given GitHub refuses the first write of PR 57's description with status 502 and takes the next one
      And the PR reviewer finds nothing on its first review
      When the cell runs
      Then PR 57's description holds "Each batch now holds 50 orders."
      And the factory resolved the thread "The description should say each batch holds 50 orders."
