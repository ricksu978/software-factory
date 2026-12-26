@pbi-1181
Feature: Red's next attempt gets the question it asked and the owner's answer in its brief
  When Red can't go on, the item moves to Needs input with a question, and the owner answers it on the item. Since
  #1102 the first Green or PR addresser that runs after an answer gets the question and the answer in its brief. Red
  doesn't: its agent does again what it did before the question, and the answer goes to Green, which never asked.
  With this item, Red's agent gets the question and the answer. The answer counts as used once a Red attempt briefed
  with it passes, so a failed attempt leaves it for the next one, and Green isn't briefed with it after Red passes.
  The scenarios run the cell engine against a fake control plane, a fake agent, a fake repo host and a fake clock,
  and read the briefs the fake agent was given. In every scenario the item is 482, its scenarios are signed off, and
  no PR is open yet.

  Background:
    Given item 482 is at Red with its scenarios signed off

  Rule: After the owner answers Red's question, Red's agent is briefed with the question and the answer

    @ac-1
    Scenario: Red's first attempt after the answer is briefed with the question and the answer
      Given Red stopped item 482 with the question "Which clock should the invoice steps use?"
      And the owner answered Red's question with "The fake clock from the billing steps."
      When Red's agent runs in the next claim and passes on its first attempt
      Then the brief of Red's attempt 1 after the answer holds the question "Which clock should the invoice steps use?"
      And the brief of Red's attempt 1 after the answer holds the answer "The fake clock from the billing steps."

    @ac-1
    Scenario: When Red asked twice, its agent is briefed with the newer question and answer only
      Given Red stopped item 482 with the question "Which clock should the invoice steps use?"
      And the owner answered Red's question with "The fake clock from the billing steps."
      And Red then stopped item 482 again with the question "May the steps share the billing fixtures?"
      And the owner answered Red's question with "Yes, share them."
      When Red's agent runs in the next claim and passes on its first attempt
      Then the brief of Red's attempt 1 after the answer holds the question "May the steps share the billing fixtures?"
      And the brief of Red's attempt 1 after the answer holds the answer "Yes, share them."
      And the brief of Red's attempt 1 after the answer doesn't hold the answer "The fake clock from the billing steps."

  Rule: A Red attempt that fails leaves the question and the answer for Red's next attempt

    @ac-2
    Scenario: Red's retry in the same claim is briefed with the question and the answer, next to why the last attempt failed
      Given Red stopped item 482 with the question "Which clock should the invoice steps use?"
      And the owner answered Red's question with "The fake clock from the billing steps."
      When Red's agent runs in the next claim, fails on its first attempt and passes on its second
      Then the brief of Red's attempt 2 after the answer holds the question "Which clock should the invoice steps use?"
      And the brief of Red's attempt 2 after the answer holds the answer "The fake clock from the billing steps."
      And the brief of Red's attempt 2 after the answer says why attempt 1 failed

    @ac-2
    Scenario: Red's attempt fails, its claim ends before a retry, and Red's agent in a later claim is still briefed with both
      Given Red stopped item 482 with the question "Which clock should the invoice steps use?"
      And the owner answered Red's question with "The fake clock from the billing steps."
      And Red's agent ran in the next claim and failed, and that claim ended before a retry because a restart was being prepared
      When Red's agent runs again in the claim after that
      Then the brief of Red's agent in the claim after that holds the question "Which clock should the invoice steps use?"
      And the brief of Red's agent in the claim after that holds the answer "The fake clock from the billing steps."

  Rule: Once a Red attempt briefed with the answer passes, Green isn't briefed with the question or the answer

    @ac-3
    Scenario: Red passes on its first attempt after the answer, and Green runs in the same claim
      Given Red stopped item 482 with the question "Which clock should the invoice steps use?"
      And the owner answered Red's question with "The fake clock from the billing steps."
      When Red's agent passes on its first attempt in the next claim, and Green's agent runs in the same claim
      Then the brief of Green's agent after Red passed doesn't hold the question "Which clock should the invoice steps use?"
      And the brief of Green's agent after Red passed doesn't hold the answer "The fake clock from the billing steps."

    @ac-3
    Scenario: Red passes only on its retry after the answer, and Green runs in the same claim
      Given Red stopped item 482 with the question "Which clock should the invoice steps use?"
      And the owner answered Red's question with "The fake clock from the billing steps."
      When Red's agent fails once and then passes in the next claim, and Green's agent runs in the same claim
      Then the brief of Green's agent after Red passed doesn't hold the question "Which clock should the invoice steps use?"
      And the brief of Green's agent after Red passed doesn't hold the answer "The fake clock from the billing steps."

    @ac-3
    Scenario: Red passes, its claim ends, and Green runs in a later claim
      Given Red stopped item 482 with the question "Which clock should the invoice steps use?"
      And the owner answered Red's question with "The fake clock from the billing steps."
      When Red's agent passes in the next claim, that claim ends before Green, and Green's agent runs in the claim after that
      Then the brief of Green's agent after Red passed doesn't hold the question "Which clock should the invoice steps use?"
      And the brief of Green's agent after Red passed doesn't hold the answer "The fake clock from the billing steps."

  Rule: With no answered question, Red's brief has no section for one

    @ac-4 @regression
    Scenario: Red's first attempt on an item that never had a question
      Given no question was asked on item 482
      When Red's agent runs for item 482 and passes on its first attempt
      Then no brief of Red's agent has a section with an answered question

    @ac-4 @regression
    Scenario: Red's retry on an item that never had a question
      Given no question was asked on item 482
      When Red's agent runs for item 482, fails on its first attempt and passes on its second
      Then Red's agent was briefed 2 times
      And no brief of Red's agent has a section with an answered question
