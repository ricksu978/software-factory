@pbi-1052
Feature: The Retro reads each stage attempt's stored transcript and the branch's base merges, so its findings agree with what happened
  Since #452 the Retro reads an item's run record by record and files a retro PBI for each mistake or inefficiency it
  finds. Each stage attempt is one of those records, named "<stage> attempt <n> transcript". Today that record holds
  only how the attempt ended, its times, what it spent and its last message. The Retro never sees the transcript
  itself. It also never learns which commits the item's branch gained between attempts, so it can't tell a base merge
  from a fix. A retro PBI can then say that an attempt did something its transcript shows it didn't do, or call a base
  merge a fix.
  With this item, an attempt whose transcript is stored has a record holding a digest of it: each agent message's text
  and each tool call's command, in order, each with its time. A digest longer than its limit keeps the transcript's
  first and last entries. An attempt with no stored transcript says so. Each commit the branch gained between two
  attempts is listed with its subject, and a base merge is called one. The Retro's brief says that a finding about
  what an attempt did must agree with that attempt's transcript digest. The worker says at startup that the Retro
  reads these.
  Every scenario builds the records from a fake store and a scratch repo, with a fake Retro agent, so no scenario
  needs a model or the network.

  Background:
    Given a PBI "Checkout redesign", issue 120 in "acme/shop", whose item branch is "factory/pbi-120-r1"

  Rule: A stage attempt whose transcript is stored has a record holding its digest

    @ac-1
    Scenario: An attempt's record holds both agent messages and the tool call, in order, each with its time
      Given "Checkout redesign" ran a Green attempt 1 whose stored transcript holds these entries:
        | at                   | kind          | text                              |
        | 2026-12-20T10:00:00Z | agent message | I'll start by running the tests.  |
        | 2026-12-20T10:00:05Z | tool call     | npm test                          |
        | 2026-12-20T10:02:00Z | agent message | All tests pass; the change is in. |
      When the Retro's records are built for "Checkout redesign"
      Then the record "Green attempt 1 transcript" holds a digest of 3 entries
      And entry 1 of that digest is the agent message "I'll start by running the tests." at "2026-12-20T10:00:00Z"
      And entry 2 of that digest is the tool call "npm test" at "2026-12-20T10:00:05Z"
      And entry 3 of that digest is the agent message "All tests pass; the change is in." at "2026-12-20T10:02:00Z"

    @ac-1
    Scenario: Each attempt's record holds its own transcript, not another attempt's
      Given "Checkout redesign" ran a Green attempt 1 whose stored transcript holds the tool call "npm test" at "2026-12-20T10:00:05Z"
      And "Checkout redesign" ran a Green attempt 2 whose stored transcript holds the tool call "npm run lint" at "2026-12-20T11:00:05Z"
      When the Retro's records are built for "Checkout redesign"
      Then the record "Green attempt 1 transcript" holds the tool call "npm test" at "2026-12-20T10:00:05Z"
      And the record "Green attempt 1 transcript" doesn't hold the tool call "npm run lint"
      And the record "Green attempt 2 transcript" holds the tool call "npm run lint" at "2026-12-20T11:00:05Z"

  Rule: A transcript longer than the digest's limit is cut to the limit and keeps its first and last entries

    @ac-2
    Scenario: A long transcript's digest is no longer than the limit and keeps its first and last entries
      Given "Checkout redesign" ran a Green attempt 1 whose stored transcript holds 2,000 agent messages, each 500 characters long
      And the first of those messages begins "FIRST ENTRY" and the last begins "LAST ENTRY"
      When the Retro's records are built for "Checkout redesign"
      Then the digest in the record "Green attempt 1 transcript" is no longer than the digest's limit
      And that digest holds the agent message beginning "FIRST ENTRY"
      And that digest holds the agent message beginning "LAST ENTRY"
      And in that digest the message beginning "FIRST ENTRY" comes before the message beginning "LAST ENTRY"

    @ac-2
    Scenario: A transcript just within the limit is kept whole
      Given "Checkout redesign" ran a Green attempt 1 whose stored transcript holds 3 agent messages, each 20 characters long
      When the Retro's records are built for "Checkout redesign"
      Then the record "Green attempt 1 transcript" holds a digest of 3 entries

  Rule: An attempt with no stored transcript says so and otherwise reads as today

    @ac-3
    Scenario: An attempt with no stored transcript says no transcript was stored
      Given "Checkout redesign" ran a Green attempt 1 that ended "succeeded", started "2026-12-20T10:00:00Z" and ended "2026-12-20T10:30:00Z", with the last message "Done."
      And no transcript is stored for that attempt
      When the Retro's records are built for "Checkout redesign"
      Then the record "Green attempt 1 transcript" says no transcript was stored
      And the record "Green attempt 1 transcript" says it ended "succeeded"
      And the record "Green attempt 1 transcript" gives the start "2026-12-20T10:00:00Z" and the end "2026-12-20T10:30:00Z"
      And the record "Green attempt 1 transcript" gives the last message "Done."
      And the record "Green attempt 1 transcript" holds no digest entries

    @ac-3
    Scenario: Only the attempt with no stored transcript says none was stored
      Given "Checkout redesign" ran a Green attempt 1 with no stored transcript
      And "Checkout redesign" ran a Green attempt 2 whose stored transcript holds the tool call "npm test" at "2026-12-20T11:00:05Z"
      When the Retro's records are built for "Checkout redesign"
      Then the record "Green attempt 1 transcript" says no transcript was stored
      And the record "Green attempt 2 transcript" doesn't say no transcript was stored

  Rule: Each commit the item branch gained between two attempts is listed with its subject, and a base merge is called one

    @ac-4
    Scenario: A base merge between two self-review attempts is listed and said to have merged the base
      Given in a scratch repo, "factory/pbi-120-r1" was at commit "a1b2c3d" when Self Review attempt 1 ended
      And "factory/pbi-120-r1" then gained only the commit "e4f5a6b" with the subject "Merge branch 'main' into factory/pbi-120-r1", merging "main" into it
      And Self Review attempt 2 started with "factory/pbi-120-r1" at commit "e4f5a6b"
      When the Retro's records are built for "Checkout redesign"
      Then a record lists the commit "e4f5a6b" with the subject "Merge branch 'main' into factory/pbi-120-r1"
      And that record says the commit "e4f5a6b" merged the base

    @ac-4
    Scenario: A base merge is told apart by what it merged, not by its subject
      Given in a scratch repo, "factory/pbi-120-r1" was at commit "a1b2c3d" when Self Review attempt 1 ended
      And "factory/pbi-120-r1" then gained only the commit "e4f5a6b" with the subject "Bring in latest", merging "main" into it
      And Self Review attempt 2 started with "factory/pbi-120-r1" at commit "e4f5a6b"
      When the Retro's records are built for "Checkout redesign"
      Then a record lists the commit "e4f5a6b" with the subject "Bring in latest"
      And that record says the commit "e4f5a6b" merged the base

    @ac-5
    Scenario: A fix commit between two attempts is listed and not called a base merge
      Given in a scratch repo, "factory/pbi-120-r1" was at commit "a1b2c3d" when Self Review attempt 1 ended
      And "factory/pbi-120-r1" then gained only the commit "c7d8e9f" with the subject "Fix rounding in VAT total", which merges nothing
      And Self Review attempt 2 started with "factory/pbi-120-r1" at commit "c7d8e9f"
      When the Retro's records are built for "Checkout redesign"
      Then a record lists the commit "c7d8e9f" with the subject "Fix rounding in VAT total"
      And no record says the commit "c7d8e9f" merged the base

    @ac-5
    Scenario: A fix commit whose subject mentions a merge is still not called a base merge
      Given in a scratch repo, "factory/pbi-120-r1" was at commit "a1b2c3d" when Green attempt 1 ended
      And "factory/pbi-120-r1" then gained only the commit "c7d8e9f" with the subject "Fix merge of cart totals", which merges nothing
      And Green attempt 2 started with "factory/pbi-120-r1" at commit "c7d8e9f"
      When the Retro's records are built for "Checkout redesign"
      Then a record lists the commit "c7d8e9f" with the subject "Fix merge of cart totals"
      And no record says the commit "c7d8e9f" merged the base

  Rule: The Retro's brief asks that a finding about what an attempt did agree with its transcript digest

    @ac-6
    Scenario: The Retro's brief says a finding about an attempt must agree with that attempt's transcript digest
      Given "Checkout redesign" ran a Green attempt 1 whose stored transcript holds the tool call "npm test" at "2026-12-20T10:00:05Z"
      When the factory builds the Retro's prompt for "Checkout redesign"
      Then the Retro's prompt says that a finding about what an attempt did must agree with that attempt's transcript digest

  Rule: The worker says at startup that the Retro reads stored transcripts and base merges

    @ac-7
    Scenario: The worker prints one line at startup saying the Retro reads stored transcripts and base merges
      Given the worker's environment sets every setting it needs
      When the worker starts
      Then the worker's output since it started has exactly one line saying the Retro reads each stage attempt's stored transcript and the branch's base merges
