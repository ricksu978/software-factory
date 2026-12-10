@pbi-728
Feature: The Floor reads CI for the items waiting on it all at once, so it loads in about a second, not 6 to 8
  Each time the Floor loads and each time the scheduler ticks, the factory works out which Queued items wait on CI,
  as PBI 515 has it. For each one it asks the repo host about CI on the commit the item's stage pushed. When that CI
  failed, it asks a second time for the checks on that commit, to see whether any still run. Today it asks about one
  item at a time and waits for each answer before it asks about the next. With ten items waiting and a repo host that
  takes half a second per answer, the Floor takes 6 to 8 seconds to load.
  With this item, the factory asks about every waiting item at the same time, and asks once per commit, however
  many items wait on that commit. Which items wait on CI doesn't change. An item whose read fails is still claimable,
  as today, and its failure doesn't stop the reads of the other items.
  An item "waits on CI" when it is Queued and its stage ended its claim while CI on the commit it pushed was still
  running. An item the factory holds back for CI is one the scheduler passes over and the Floor shows as waiting on
  CI. Every scenario is tagged @db, because it needs Postgres, which each test starts for itself. In these scenarios
  the repo host is a fake that counts the requests made to it and takes the time a scenario gives it to answer each
  one. Unless a scenario says otherwise, each item waits on its own commit in the repo "acme/shop", and its stage
  began waiting on that commit 5 minutes ago.

  Background:
    Given the control plane is running with a fake board

  Rule: With many items waiting on CI and a slow repo host, the factory works out which items it holds back in about the time of one answer, not one answer per item

    @ac-1 @db
    Scenario: Ten items with CI still running are worked out in under a second and a half
      Given the repo host takes 500 ms to answer each request
      And 10 items wait on CI, each on its own commit
      And the check "ci" is still running on each of those commits
      When the factory works out which items wait on CI
      Then it finishes in under 1.5 seconds
      And it holds back all 10 items

    @ac-1 @db
    Scenario: Ten items whose CI failed, each needing a second read of its checks, are still worked out in under a second and a half
      Given the repo host takes 500 ms to answer each request
      And 10 items wait on CI, each on its own commit
      And on each of those commits the check "lint" has failed and the check "ci" is still running
      When the factory works out which items wait on CI
      Then it finishes in under 1.5 seconds
      And it holds back all 10 items

    @ac-1 @db
    Scenario: A slow repo host still gives the same answer for every kind of CI result
      Given the repo host takes 500 ms to answer each request
      And these items wait on CI:
        | item | CI on its commit                                      | began waiting   |
        | 701  | the check "ci" is still running                       | 5 minutes ago   |
        | 702  | the check "ci" passed                                 | 5 minutes ago   |
        | 703  | the check "ci" failed and no other check runs         | 5 minutes ago   |
        | 704  | the check "lint" failed and the check "ci" still runs | 5 minutes ago   |
        | 705  | no checks yet                                         | 5 minutes ago   |
        | 706  | no checks yet                                         | 15 minutes ago  |
        | 707  | the check "ci" was cancelled                          | 5 minutes ago   |
        | 708  | the check "ci" is still running                       | 61 minutes ago  |
        | 709  | the check "ci" is still running                       | 30 minutes ago  |
        | 710  | the check "ci" passed                                 | 30 minutes ago  |
      When the factory works out which items wait on CI
      Then it finishes in under 1.5 seconds
      And it holds back exactly items 701, 704, 705 and 709

    @ac-1 @db @regression
    Scenario: The factory holds back the same items it holds back today for every kind of CI result
      Given these items wait on CI:
        | item | CI on its commit                                      | began waiting   |
        | 701  | the check "ci" is still running                       | 5 minutes ago   |
        | 702  | the check "ci" passed                                 | 5 minutes ago   |
        | 703  | the check "ci" failed and no other check runs         | 5 minutes ago   |
        | 704  | the check "lint" failed and the check "ci" still runs | 5 minutes ago   |
        | 705  | no checks yet                                         | 5 minutes ago   |
        | 706  | no checks yet                                         | 15 minutes ago  |
        | 707  | the check "ci" was cancelled                          | 5 minutes ago   |
        | 708  | the check "ci" is still running                       | 61 minutes ago  |
      When the factory works out which items wait on CI
      Then it holds back exactly items 701, 704 and 705

    @ac-1 @db @regression
    Scenario: With no items waiting on CI, the factory holds back nothing and asks the repo host nothing
      Given no item waits on CI
      When the factory works out which items wait on CI
      Then it holds back no item
      And the repo host was asked nothing

    @ac-1 @db
    Scenario: The Floor loads in under a second and a half with ten items waiting on CI and a slow repo host
      Given the factory runs locally for "octo"
      And "octo" is signed in to the dashboard
      And the repo host takes 500 ms to answer each request
      And 10 items wait on CI, each on its own commit
      And the check "ci" is still running on each of those commits
      When "octo" opens the Floor
      Then the Floor's data arrives in under 1.5 seconds
      And each of the 10 items' rows in "Production Line" says it is waiting on CI

  Rule: Items waiting on the same commit share one read of CI on it

    @ac-2 @db
    Scenario: Two items waiting on the same commit make one read of CI on it
      Given items 701 and 702 both wait on CI on the commit "c0ffee1"
      And the check "ci" is still running on "c0ffee1"
      When the factory works out which items wait on CI
      Then the repo host was asked about CI on "c0ffee1" once
      And it holds back exactly items 701 and 702

    @ac-2 @db
    Scenario: Two items waiting on the same failed commit make one read of the checks on it
      Given items 701 and 702 both wait on CI on the commit "c0ffee1"
      And on "c0ffee1" the check "lint" has failed and the check "ci" is still running
      When the factory works out which items wait on CI
      Then the repo host was asked about CI on "c0ffee1" once
      And the repo host was asked for the checks on "c0ffee1" once
      And it holds back exactly items 701 and 702

    @ac-2 @db
    Scenario: Items on a shared commit and on their own commits each make one read per commit
      Given items 701, 702 and 703 all wait on CI on the commit "c0ffee1"
      And item 704 waits on CI on the commit "c0ffee2"
      And the check "ci" is still running on "c0ffee1" and on "c0ffee2"
      When the factory works out which items wait on CI
      Then the repo host was asked about CI on "c0ffee1" once
      And the repo host was asked about CI on "c0ffee2" once
      And the repo host was asked 2 requests in all
      And it holds back exactly items 701, 702, 703 and 704

    @ac-2 @db
    Scenario: The same commit in two different repos is read once in each repo
      Given items 701 and 702 both wait on CI on the commit "c0ffee1" in the repo "acme/shop"
      And item 703 waits on CI on the commit "c0ffee1" in the repo "acme/admin"
      And the check "ci" is still running on "c0ffee1" in "acme/shop"
      And the check "ci" has passed on "c0ffee1" in "acme/admin"
      When the factory works out which items wait on CI
      Then the repo host was asked about CI on "c0ffee1" in "acme/shop" once
      And the repo host was asked about CI on "c0ffee1" in "acme/admin" once
      And it holds back exactly items 701 and 702

    @ac-2 @db
    Scenario: Two items on the same commit that began waiting at different times share the read but are judged on their own wait
      Given item 701 waits on CI on the commit "c0ffee1", and began waiting 5 minutes ago
      And item 702 waits on CI on the commit "c0ffee1", and began waiting 15 minutes ago
      And "c0ffee1" has no checks yet
      When the factory works out which items wait on CI
      Then the repo host was asked about CI on "c0ffee1" once
      And it holds back exactly item 701

  Rule: A read that fails for one item leaves that item claimable and doesn't fail the reads of the other items

    @ac-3 @db
    Scenario: One failed read among ten with a slow repo host leaves that item claimable and the other nine held back
      Given the repo host takes 500 ms to answer each request
      And 10 items wait on CI, each on its own commit
      And the check "ci" is still running on each of those commits
      And the repo host fails the read of CI on item 705's commit after 500 ms
      When the factory works out which items wait on CI
      Then it finishes in under 1.5 seconds
      And it holds back the 9 items other than item 705
      And it doesn't hold back item 705

    @ac-3 @db
    Scenario: A failed read of the checks on one failed commit leaves that item claimable and the others held back
      Given the repo host takes 500 ms to answer each request
      And 10 items wait on CI, each on its own commit
      And on each of those commits the check "lint" has failed and the check "ci" is still running
      And the repo host fails the read of the checks on item 705's commit after 500 ms
      When the factory works out which items wait on CI
      Then it finishes in under 1.5 seconds
      And it holds back the 9 items other than item 705
      And it doesn't hold back item 705

    @ac-3 @db
    Scenario: A failed read on a shared commit leaves every item on it claimable and the others held back
      Given the repo host takes 500 ms to answer each request
      And items 701 and 702 both wait on CI on the commit "c0ffee1"
      And items 703 to 710 each wait on CI on their own commit
      And the check "ci" is still running on every one of those commits
      And the repo host fails the read of CI on "c0ffee1" after 500 ms
      When the factory works out which items wait on CI
      Then it finishes in under 1.5 seconds
      And it holds back exactly items 703 to 710
      And it doesn't hold back items 701 or 702

    @ac-3 @db
    Scenario: The scheduler claims the item whose read failed, and passes over the others still waiting on CI
      Given the factory has 1 WIP slot
      And the repo host takes 500 ms to answer each request
      And item "A" waits on CI on the commit "c0ffee1", and is first in the claim order
      And 9 other items wait on CI, each on its own commit, and come after item "A"
      And the check "ci" is still running on every one of those commits
      And the repo host fails the read of CI on "c0ffee1" after 500 ms
      When the scheduler ticks once
      Then the scheduler's tick finishes in under 1.5 seconds
      And item "A" is "InProgress"
      And each of the 9 other items is "Queued"

    @ac-3 @db @regression
    Scenario: A failed read for one item leaves it claimable while another item stays held back
      Given item 701 waits on CI on the commit "c0ffee1"
      And item 702 waits on CI on the commit "c0ffee2"
      And the check "ci" is still running on "c0ffee1" and on "c0ffee2"
      And the repo host fails the read of CI on "c0ffee1"
      When the factory works out which items wait on CI
      Then it holds back exactly item 702
