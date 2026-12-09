@pbi-473
Feature: The Floor watch reports Failed items, including one whose stage ran out of retries
  The watch-floor skill polls Floor and prints one digest line whenever Floor changes. Since #337, Floor has a list
  headed "Failed" that names every Failed item and why it failed: CI failed on its merge to main (`dod_failed`), or a
  stage ran out of retries (`retries_exhausted`). The digest doesn't read that list. An item that fails on main also
  shows under Waiting on you, so the digest names it under `waiting`. But an item whose stage ran out of retries
  shows only in "Failed", so the watch never reports it.
  With this item, the digest line has a `failed:` part. It names each item in Floor's Failed list with its issue
  number, its item id and why it failed. When the Failed list is empty, and the page says "No item has failed.", the
  digest leaves the part out. The watch's self-test checks the part, and the skill's instructions say to report a
  newly failed item to the owner, who decides whether to re-queue it.
  Floor's data is a fake that each scenario sets up. "The watch makes its digest" means the digest the watch prints
  for that Floor. Items are numbered by their issue, and each has its own item id.

  # ---------------------------------------------------------------------------------------------------------------
  # AC-1: a `failed:` part naming each Failed item, left out when none has failed
  # ---------------------------------------------------------------------------------------------------------------

  Rule: The digest's `failed:` part names each item in Floor's Failed list with its number, its item id and why it failed

    @ac-1
    Scenario: An item whose stage ran out of retries shows in the `failed:` part
      Given Floor's Failed list holds item 482 with the item id "48248248-0000-4000-8000-000000000482", failed after "retries_exhausted"
      And Floor's Waiting on you list is empty
      When the watch makes its digest of Floor
      Then the digest has a `failed:` part
      And the `failed:` part names item 482 as "#482" with the item id "48248248-0000-4000-8000-000000000482" and the reason "retries_exhausted"

    @ac-1
    Scenario: An item whose merge failed CI on main shows in the `failed:` part
      Given Floor's Failed list holds item 483 with the item id "48348348-0000-4000-8000-000000000483", failed after "dod_failed"
      When the watch makes its digest of Floor
      Then the `failed:` part names item 483 as "#483" with the item id "48348348-0000-4000-8000-000000000483" and the reason "dod_failed"

    @ac-1
    Scenario: Every Failed item is named, each with its own id and reason, in the order Floor lists them
      Given Floor's Failed list holds, in this order:
        | item | item id                              | failed after      |
        | 483  | 48348348-0000-4000-8000-000000000483 | dod_failed        |
        | 482  | 48248248-0000-4000-8000-000000000482 | retries_exhausted |
        | 484  | 48448448-0000-4000-8000-000000000484 | retries_exhausted |
      When the watch makes its digest of Floor
      Then the `failed:` part names items 483, 482 and 484, in that order, and no others
      And the `failed:` part names item 483 with the item id "48348348-0000-4000-8000-000000000483" and the reason "dod_failed"
      And the `failed:` part names item 482 with the item id "48248248-0000-4000-8000-000000000482" and the reason "retries_exhausted"
      And the `failed:` part names item 484 with the item id "48448448-0000-4000-8000-000000000484" and the reason "retries_exhausted"

    @ac-1
    Scenario: Items elsewhere on Floor stay out of the `failed:` part
      Given Floor's Failed list holds item 482 with the item id "48248248-0000-4000-8000-000000000482", failed after "retries_exhausted"
      And Floor's Production Line holds item 60 InProgress in stage "green" and item 61 queued
      And Floor's Waiting on you list holds item 41 waiting on the owner's sign-off
      When the watch makes its digest of Floor
      Then the `failed:` part names item 482, and no others
      And the digest still names item 60 under `in flight`, item 61 under `next up` and item 41 under `waiting`

    @ac-1
    Scenario: The `failed:` part leaves the line once Floor says "No item has failed."
      Given Floor's Failed list holds item 482 with the item id "48248248-0000-4000-8000-000000000482", failed after "retries_exhausted"
      And the watch has made its digest of Floor, with a `failed:` part naming item 482
      When an operator re-queues item 482, so Floor's Failed list says "No item has failed."
      And the watch makes its digest of Floor again
      Then the new digest has no `failed:` part
      And the new digest doesn't name item 482

  # ---------------------------------------------------------------------------------------------------------------
  # AC-2: an item in both Waiting on you and Failed still shows under `waiting`
  # ---------------------------------------------------------------------------------------------------------------

  Rule: An item listed under both Waiting on you and Failed still shows under `waiting`, as it does today

    @ac-2 @regression
    Scenario: An item that failed on main still shows under `waiting`
      Given Floor's Waiting on you list holds item 483 with the item id "48348348-0000-4000-8000-000000000483", Failed because it failed on main
      And Floor's Failed list holds item 483 with the item id "48348348-0000-4000-8000-000000000483", failed after "dod_failed"
      When the watch makes its digest of Floor
      Then the digest names item 483 under `waiting` as Failed with the item id "48348348-0000-4000-8000-000000000483"

    @ac-2
    Scenario: An item in both lists shows under `waiting` and in the `failed:` part
      Given Floor's Waiting on you list holds item 483 with the item id "48348348-0000-4000-8000-000000000483", Failed because it failed on main
      And Floor's Failed list holds item 483 with the item id "48348348-0000-4000-8000-000000000483", failed after "dod_failed"
      And Floor's Failed list holds item 482 with the item id "48248248-0000-4000-8000-000000000482", failed after "retries_exhausted"
      When the watch makes its digest of Floor
      Then the digest names item 483 under `waiting` as Failed with the item id "48348348-0000-4000-8000-000000000483"
      And the `failed:` part names item 483 with the reason "dod_failed"
      And the `failed:` part names item 482 with the reason "retries_exhausted"
      And the digest doesn't name item 482 under `waiting`

  # ---------------------------------------------------------------------------------------------------------------
  # AC-3: the self-test covers the Failed list
  # ---------------------------------------------------------------------------------------------------------------

  Rule: The watch's self-test catches a digest that gets the Failed list wrong

    @ac-3
    Scenario: The self-test catches a digest that drops an item whose stage ran out of retries
      Given a copy of the watch whose digest leaves out every Failed item that failed after "retries_exhausted"
      When the copy's self-test runs
      Then the self-test fails

    @ac-3
    Scenario: The self-test catches a digest that drops an item whose merge failed CI on main
      Given a copy of the watch whose digest leaves out every Failed item that failed after "dod_failed"
      When the copy's self-test runs
      Then the self-test fails

    @ac-3
    Scenario: The self-test catches a digest that prints a `failed:` part for an empty Failed list
      Given a copy of the watch whose digest prints "failed: none" when Floor's Failed list is empty
      When the copy's self-test runs
      Then the self-test fails

    @ac-3
    Scenario: The self-test catches a digest that drops the reason an item failed
      Given a copy of the watch whose digest names each Failed item without why it failed
      When the copy's self-test runs
      Then the self-test fails

  # ---------------------------------------------------------------------------------------------------------------
  # AC-4: SKILL.md describes the part and says what to do about it
  # ---------------------------------------------------------------------------------------------------------------

  Rule: The skill's instructions describe the `failed:` part and say to report a newly failed item to the owner

    @ac-4
    Scenario: The skill describes the `failed:` part of the digest line
      When the watch-floor skill's instructions are read
      Then where they describe the digest line, they describe a `failed:` part
      And that description says the part names each item in Floor's Failed list with its number, its item id and why it failed
      And that description says the part is left out when no item has failed

    @ac-4
    Scenario: The skill's action table says to report a newly failed item to the owner, who decides on a re-queue
      When the watch-floor skill's instructions are read
      Then the table of what to do for each line has a row for an item newly in the `failed:` part
      And that row says to report the item to the owner
      And that row says the owner decides whether to re-queue it
      And that row doesn't tell the watcher to re-queue the item itself
