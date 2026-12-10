@pbi-568
Feature: The factory's judge-mode writers reference issues as #N, since they never load the repo's CLAUDE.md
  Some of the factory's agents write text that ends up on GitHub: the retro PBI writer, the Retro,
  the split and the readiness rewrite. They run in judge mode, so they never load the repo's
  CLAUDE.md, and that is where the rule on issue references lives. So they write "PBI 376", which
  GitHub doesn't link, or "fixes #376", which closes the issue when the change merges.
  With this item, each of these prompts carries the rule itself: reference an issue as #N, never
  as "PBI N", and put no closing word such as fix, close or resolve, in any tense, right before #N.
  The instruction is the factory's own, so it stands outside the data the prompt hands over and
  appears whatever that data says. No scenario needs a database, a board or a coding model.

  Rule: The retro PBI writer's prompt carries the issue reference rule

    @ac-1
    Scenario: The retro PBI writer is told to reference issues as #N
      Given a Retro on a closed item found a process problem
      When the factory builds the prompt for the retro PBI writer
      Then the prompt tells the agent to reference an issue as "#N"
      And the prompt tells the agent never to write "PBI N"
      And the prompt tells the agent to put no closing word right before "#N"

    @ac-1
    Scenario: The retro PBI writer is told the rule when earlier retro PBIs for the problem were closed
      Given a Retro on a closed item found a code problem
      And two earlier retro PBIs for that problem were closed
      When the factory builds the prompt for the retro PBI writer
      Then the prompt tells the agent to reference an issue as "#N"
      And the prompt tells the agent never to write "PBI N"
      And the prompt tells the agent to put no closing word right before "#N"

    @ac-1
    Scenario: The rule names fix, close and resolve in any tense as closing words
      Given a Retro on a closed item found a process problem
      When the factory builds the prompt for the retro PBI writer
      Then the prompt names "fix", "close" and "resolve" as closing words
      And the prompt says a closing word counts in any tense

    @ac-1
    Scenario: The retro PBI writer is told the rule even when the problem's own text says "PBI 376"
      Given a Retro on a closed item found a problem whose text says "PBI 376 broke again"
      When the factory builds the prompt for the retro PBI writer
      Then the prompt tells the agent to reference an issue as "#N"
      And that instruction stands in the factory's own words, outside the problem's text

  Rule: The Retro's prompt carries the issue reference rule

    @ac-2
    Scenario: The Retro is told to reference issues as #N
      Given an item the factory has just closed, with records from its run
      When the factory builds the Retro's prompt
      Then the prompt tells the agent to reference an issue as "#N"
      And the prompt tells the agent never to write "PBI N"
      And the prompt tells the agent to put no closing word right before "#N"

    @ac-2
    Scenario: The Retro is told the rule when the factory holds no records of the run
      Given an item the factory has just closed, with no records from its run
      When the factory builds the Retro's prompt
      Then the prompt tells the agent to reference an issue as "#N"
      And the prompt tells the agent never to write "PBI N"
      And the prompt tells the agent to put no closing word right before "#N"

    @ac-2
    Scenario: The Retro's rule is the same rule the retro PBI writer gets
      Given an item the factory has just closed, with records from its run
      When the factory builds the Retro's prompt
      And the factory builds the prompt for the retro PBI writer
      Then both prompts carry the same issue reference instruction, word for word

  Rule: The split prompt carries the issue reference rule

    @ac-3
    Scenario: The split is told to reference issues as #N
      Given an oversized item with three acceptance criteria
      And the team's Definition of Ready
      When the factory builds the split prompt for the item
      Then the prompt tells the agent to reference an issue as "#N"
      And the prompt tells the agent never to write "PBI N"
      And the prompt tells the agent to put no closing word right before "#N"

    @ac-3
    Scenario: The split is told the rule when no Definition of Ready is given
      Given an oversized item with three acceptance criteria
      And no Definition of Ready
      When the factory builds the split prompt for the item
      Then the prompt tells the agent to reference an issue as "#N"
      And the prompt tells the agent never to write "PBI N"
      And the prompt tells the agent to put no closing word right before "#N"

    @ac-3
    Scenario: The split's rule stands outside the item it hands over
      Given an oversized item whose body says "Follow-up to PBI 376"
      When the factory builds the split prompt for the item
      Then the prompt tells the agent to reference an issue as "#N"
      And that instruction stands in the factory's own words, outside the item's data
      And it is the same instruction the retro PBI writer gets, word for word

  Rule: The readiness rewrite prompt carries the issue reference rule

    @ac-4
    Scenario: The rewrite of a split child is told to reference issues as #N
      Given a split child that failed a criterion of the team's Definition of Ready
      When the factory builds the readiness rewrite prompt for the child
      Then the prompt tells the agent to reference an issue as "#N"
      And the prompt tells the agent never to write "PBI N"
      And the prompt tells the agent to put no closing word right before "#N"

    @ac-4
    Scenario: The rewrite of an item a person wrote is told to reference issues as #N
      Given an item a person wrote that failed a criterion of the team's Definition of Ready
      When the factory builds the readiness rewrite prompt for the item
      Then the prompt tells the agent to reference an issue as "#N"
      And the prompt tells the agent never to write "PBI N"
      And the prompt tells the agent to put no closing word right before "#N"

    @ac-4
    Scenario: The rewrite's rule stands outside the item it hands over
      Given an item a person wrote whose body says "Fixes PBI 376"
      And it failed a criterion of the team's Definition of Ready
      When the factory builds the readiness rewrite prompt for the item
      Then the prompt tells the agent to reference an issue as "#N"
      And that instruction stands in the factory's own words, outside the item's data
      And it is the same instruction the retro PBI writer gets, word for word
