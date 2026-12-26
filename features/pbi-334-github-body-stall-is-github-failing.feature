@pbi-334
Feature: A GitHub response whose body stalls past 30 seconds counts as GitHub failing
  Every request the factory makes to GitHub has a 30-second limit (PBI 259), so a GitHub that hangs
  fails in time for the cell API to answer the cell 503 and for the cell to try again. Today the limit
  only works when GitHub hangs before its answer starts. When GitHub sends the start of its answer, its
  status and headers, and then stalls partway through the body, the factory gives up reading at 30
  seconds and goes on as if GitHub had answered with nothing. The call doesn't fail. The cell API
  answers 200 with an empty answer, and the PR review reads a PR's diff as changing no lines at all,
  so it moves every finding to the review's summary.
  With this item, a response whose body doesn't finish within 30 seconds fails as GitHub failing,
  just as a GitHub that never answers does. The cell API answers 503 for it, so the cell retries it as
  it retries any GitHub outage, and reading a PR's diff never comes back as "no lines changed" when the
  diff never arrived. A response whose body finishes within the limit, however slowly it comes, reads
  as it does today. The plan's Task 7 names the module that holds the limit and says every caller
  builds its GitHub client from it.
  These scenarios run the factory's own GitHub adapter against a stand-in for GitHub that the test
  controls. The stand-in can send an answer's status and headers and then hold back the rest of the
  body, or cut it off partway. Scenarios tagged @db need Postgres, which each test starts for itself.
  The factory's limits run on a fake clock the test moves, so a scenario shows when the factory gave up by that
  clock, not by how long the machine took (#1210).

  Rule: A GitHub answer whose body stalls past 30 seconds fails as GitHub failing, and the cell API answers the cell 503

    @ac-1 @db
    Scenario Outline: GitHub starting its answer for "<call>" and then stalling gets the cell 503
      Given a fresh factory database where item "A" was claimed, so its run is in progress at lease generation 1
      And item "A"'s run has open PR 57 and a commit on its branch
      And GitHub sends the status 200 and headers of every answer to the cell API, then holds back the body
      When the cell makes the call "<call>" with its token
      Then the cell API answers 503
      And the answer says GitHub failed
      And the cell API answered before the fake clock reached the end of the cell's 90-second wait on the call

      Examples:
        | call           |
        | GET /checks    |
        | GET /ci-checks |
        | GET /context   |

    @ac-1
    Scenario Outline: The repo host asking GitHub about <question> fails as GitHub failing when the body stalls
      Given GitHub sends the status 200 and headers of its answer about <question>, then holds back the body
      When the factory asks GitHub about <question>
      Then the question fails when the fake clock reaches 30 seconds after GitHub's headers arrived, and not before
      And the factory reads the failure as GitHub failing, not as a fault of its own
      And the question gives no answer

      Examples:
        | question                    |
        | the checks on a commit      |
        | the state of PR 57          |
        | the files PR 57 changes     |

    @ac-1
    Scenario: A body that sends part of the answer and then stalls fails as GitHub failing
      Given GitHub sends the status 200, the headers and the first half of its answer about the checks on a commit
      And then holds back the rest of the body
      When the factory asks GitHub about the checks on that commit
      Then the question fails when the fake clock reaches 30 seconds after GitHub's headers arrived, and not before
      And the factory reads the failure as GitHub failing, not as a fault of its own
      And the question gives no answer, not even the half that arrived

    @ac-1 @db
    Scenario: A GitHub 404 whose body stalls is GitHub failing too, so the cell gets 503 and not 500
      Given a fresh factory database where item "A" was claimed, so its run is in progress at lease generation 1
      And item "A"'s run has open PR 57 and a commit on its branch
      And GitHub sends the status 404 and headers of its answer about checks on that commit, then holds back the body
      When the cell makes the call "GET /checks" with its token
      Then the cell API answers 503
      And the answer says GitHub failed

    @ac-1 @db
    Scenario: A stalled body behind the cell API is one the cell retries, and the stage carries on once GitHub answers whole
      Given a fresh factory database where item "A" was claimed, so its run is in progress at lease generation 1
      And item "A"'s run has open PR 57 and a commit on its branch
      And GitHub stalls the body of its first answer about checks on that commit, after sending the headers
      And answers whole after that
      When the cell asks the cell API for checks on that commit
      Then the cell API's first answer was 503
      And the cell asked again
      And the cell got the commit's checks, as GitHub gave them

  Rule: Reading a PR's diff never says the PR changes no lines when the diff didn't arrive

    @ac-2
    Scenario Outline: A compare whose body <fault> is never read as an empty diff
      Given PR 57 changes the file "src/app.ts" at the reviewed head
      And GitHub's answer comparing PR 57's base with that head starts with status 200 and its headers
      And then its body <fault>
      When the factory reads PR 57's diff at that head
      Then the factory does not answer that PR 57 changes no lines
      And it does not answer with any lines in the diff

      Examples:
        | fault                         |
        | stalls past 30 seconds        |
        | is cut off partway through    |

    @ac-2
    Scenario: A compare whose body stalls fails reading the diff as GitHub failing
      Given PR 57 changes the file "src/app.ts" at the reviewed head
      And GitHub's answer comparing PR 57's base with that head starts with status 200 and its headers
      And then its body stalls past 30 seconds
      When the factory reads PR 57's diff at that head
      Then reading the diff fails as GitHub failing

    @ac-2
    Scenario: The PR's own answer stalling, before the compare is asked, doesn't give an empty diff either
      Given PR 57 changes the file "src/app.ts" at the reviewed head
      And GitHub's answer about PR 57 itself starts with status 200 and its headers, then stalls past 30 seconds
      When the factory reads PR 57's diff at that head
      Then reading the diff fails as GitHub failing
      And the factory does not answer that PR 57 changes no lines

    @ac-2
    Scenario: The PR review posts no review that moves every finding to the summary because the diff stalled
      Given a run for item 482 at pr-review, with open PR 57
      And the reviewer finds a problem on line 12 of "src/app.ts", a line PR 57 changes
      And GitHub's answer comparing PR 57's base with the reviewed head stalls its body past 30 seconds on every try
      When the cell runs the PR review
      Then no review is posted on PR 57 that puts the finding on "src/app.ts" line 12 in its summary
      And no review is posted on PR 57 that says the finding's line isn't in the diff

  Rule: A GitHub answer whose body finishes within the limit reads as it does today

    @ac-3 @regression @db
    Scenario: Checks whose body comes slowly but finishes within the limit reach the cell as today
      Given a fresh factory database where item "A" was claimed, so its run is in progress at lease generation 1
      And item "A"'s run has open PR 57 and a commit on its branch
      And GitHub sends the headers of its answer about checks on that commit after 1 second
      And sends the body in pieces, finishing 20 seconds after the headers
      When the cell makes the call "GET /checks" with its token
      Then the cell API answers 200
      And the cell gets the commit's checks, as GitHub gave them

    @ac-3 @regression
    Scenario: A compare whose body comes slowly but finishes within the limit gives the diff's lines as today
      Given PR 57 changes lines 10 to 14 of "src/app.ts" at the reviewed head
      And GitHub sends the headers of its compare answer after 1 second
      And sends the body in pieces, finishing 20 seconds after the headers
      When the factory reads PR 57's diff at that head
      Then the diff covers lines 10 to 14 of "src/app.ts"
      And nothing else

    @ac-3 @regression
    Scenario: A compare that arrives whole and changes no files still reads as a diff with no lines
      Given PR 57's reviewed head changes no files against its base
      And GitHub answers the compare whole and at once
      When the factory reads PR 57's diff at that head
      Then the diff covers no lines

    @ac-3 @regression
    Scenario: A compare that arrives whole but past GitHub's file cap still reads as a diff the factory can't tell about
      Given PR 57 changes 300 files at the reviewed head
      And GitHub answers the compare whole and at once
      When the factory reads PR 57's diff at that head
      Then the factory answers that it can't tell which lines the diff covers

    @ac-3 @regression @db
    Scenario: A GitHub 404 that arrives whole still answers the cell 500, as today
      Given a fresh factory database where item "A" was claimed, so its run is in progress at lease generation 1
      And item "A"'s run has open PR 57 and a commit on its branch
      And GitHub answers 404 to every question the cell API asks it, whole and at once
      When the cell makes the call "GET /checks" with its token
      Then the cell API answers 500
      And the answer doesn't say GitHub failed

  Rule: The plan's Task 7 names the module that holds GitHub's time limit, and says callers build their clients from it

    @ac-4
    Scenario: Task 7's files name the time-limit module
      Given the Phase 0 plan
      When the owner reads Task 7's list of files
      Then the list names "src/adapters/github/timed.ts"

    @ac-4
    Scenario: Task 7 says callers pass the App TimedOctokit, and no longer says there's no wrapper module
      Given the Phase 0 plan
      When the owner reads how Task 7 says callers build the GitHub App
      Then Task 7 says callers pass the App "TimedOctokit"
      And Task 7 doesn't say there's no wrapper module
