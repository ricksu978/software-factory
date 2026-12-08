@pbi-461 @db
Feature: A dashboard route answers 404 to an id that isn't a uuid, in place of a 500
  Every item the factory knows has a uuid for its id, such as "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b". The dashboard's
  routes take an item's id in two places: in the address (the item's Run detail, its decision forms and its stored
  transcript and report files) and in the body of the override forms an operator sends for an item (hold, unhold,
  stop the run, re-queue, start now, move up, move down, unlock scenarios).
  An id can look like an item's id without being a uuid: 36 characters, each a hex digit or a dash, with the dashes in
  the wrong places or missing altogether. The factory's database only takes a uuid, so such an id must never reach
  it, or the request fails with a 500. Today some routes answer such an id with 404, as they answer an unknown item.
  The override forms answer it with 400.
  With this item, every route and form that names an item answers such an id with 404, the same status that route
  gives an unknown item. The factory never looks the id up in its database and changes nothing.
  A well-formed uuid the factory doesn't know answers 404 as it does today, and a known item's id works as today.
  The id's 36 characters are what "looks like an item's id" means here. These scenarios make no promise about an id of
  any other length or with other characters.
  Every scenario needs Postgres, which each test starts for itself, so cells and CI both run them. The board and the
  blob store are fakes. The person signed in is the owner, who is also a product owner and so may send every form,
  and each form is filled in correctly in every way except, where a scenario says so, the item's id.
  "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b" is an item the factory knows. "0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a" is a
  well-formed uuid that no item has.

  Background:
    Given the control plane is running with a fake board
    And the owner, who is also a product owner, is signed in to the dashboard
    And the factory knows item "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b", which has a finished Build stage with a stored transcript and report

  Rule: A route that names an item answers an id that looks like an item's but isn't a uuid with 404, as it answers an unknown item, and never takes it to the database

    @ac-1
    Scenario Outline: Every route that names an item answers 404 to "<id>" and never looks it up
      When the owner calls each of these dashboard routes for the item "<id>":
        | route                                 |
        | the item's Run detail                 |
        | the item's Build transcript file      |
        | the item's Build report file          |
        | the sign-off and answer form          |
        | the rule change approval form         |
        | the rewrite acceptance form           |
        | the feature change decision form      |
        | the hold override                     |
        | the unhold override                   |
        | the stop the run override             |
        | the re-queue override                 |
        | the start now override                |
        | the move up override                  |
        | the move down override                |
        | the unlock scenarios override         |
      Then every one of those routes answers 404
      And each route's answer has the same status it gives the unknown item "0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a"
      And no route answered 400 or 500
      And the factory's database was never asked about "<id>"

      Examples:
        | id                                   | what's wrong with it               |
        | ------------------------------------ | it's all dashes                    |
        | 0123456789abcdef0123456789abcdef0123 | it has no dashes                   |
        | 0123456789ab-cdef-0123-4567-89abcdef | its dashes are in the wrong places |

    @ac-1
    Scenario: An override for an id that isn't a uuid is answered as not found, not as a badly filled form
      When the owner sends a hold override for the item "0123456789ab-cdef-0123-4567-89abcdef" with the reason "waiting on design"
      Then the dashboard answers 404, saying there's no such item
      And the dashboard doesn't say the override's kind or reason is wrong

  Rule: A form sent for an id that looks like an item's but isn't a uuid answers 404 and changes nothing

    @ac-2
    Scenario Outline: Every item form sent for "<id>" answers 404 and leaves the factory as it was
      When the owner sends each of these forms for the item "<id>":
        | form                                  |
        | sign off the scenarios                |
        | ask for changes to the scenarios      |
        | answer the item's question            |
        | approve the item's rule changes       |
        | accept the item's proposed rewrite    |
        | approve a feature change request      |
        | turn down a feature change request    |
        | hold                                  |
        | unhold                                |
        | stop the run                          |
        | re-queue                              |
        | start now                             |
        | move up                               |
        | move down                             |
        | unlock scenarios                      |
      Then every one of those forms answers 404
      And no override, decision or answer has been recorded
      And no comment or board change is waiting to go to the board
      And no item's state or place in the queue has changed
      And item "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b" is just as it was

      Examples:
        | id                                   |
        | ------------------------------------ |
        | 0123456789abcdef0123456789abcdef0123 |
        | 0123456789ab-cdef-0123-4567-89abcdef |

    @ac-2
    Scenario: A hold sent for an id that isn't a uuid holds no item, and the scheduler goes on as before
      Given item "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b" is Queued and not held
      When the owner sends a hold override for the item "------------------------------------" with the reason "pause it"
      Then the dashboard answers 404
      And item "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b" is not held
      And the factory's override history has no entry for "------------------------------------"

  Rule: A well-formed id the factory doesn't know answers 404 as it does today, and a known item's id works as today

    @ac-3 @regression
    Scenario: Every route and form answers 404 to a well-formed uuid the factory doesn't know, and changes nothing
      When the owner calls every dashboard route and sends every form that names an item, for the item "0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a"
      Then every one of them answers 404
      And no override, decision or answer has been recorded
      And no comment or board change is waiting to go to the board

    @ac-3 @regression
    Scenario: A known item's Run detail, transcript and report are shown as today
      When the owner opens the Run detail of item "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b"
      Then the dashboard answers 200 with the item's Run detail
      And the item's Build transcript file and Build report file are each served with 200

    @ac-3 @regression
    Scenario: A hold on a known item is recorded as today
      Given item "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b" is Queued and not held
      When the owner sends a hold override for the item "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b" with the reason "waiting on design"
      Then the dashboard answers 201
      And item "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b" is held with the reason "waiting on design"

    @ac-3 @regression
    Scenario: A known item waiting for sign-off is signed off from the dashboard as today
      Given item "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b" is waiting for the owner's sign-off of its scenarios
      When the owner sends the sign off the scenarios form for item "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b"
      Then the dashboard answers 200
      And the item's sign-off question is answered with "approve"
