@pbi-614
Feature: A stage never rewrites a commit already on the item's branch, so the engine's push can't be rejected
  The engine pushes a stage's work to the item's branch without force. Today, when a stage's agent
  rewords, amends or squashes a commit that is already on the branch on GitHub, its history no longer
  contains the branch's tip there, GitHub rejects the push and the attempt fails with the stage's work
  unpushed.
  With this item, every stage's brief says commits already on the branch on GitHub are never
  rewritten. When an agent rewrites one anyway, the engine puts the agent's work back on top of the
  branch's tip on GitHub when the agent's session ends, with the files exactly as the agent left them.
  The push is then a fast-forward, and the attempt's message names the commits that were rewritten.
  An agent that only adds commits has its branch left as it is.
  All these scenarios run the cell engine against a fake control plane, agent and repo. In each one,
  item 482's branch on GitHub already holds the commits "Add order scenarios" and "Add failing order tests".

  Rule: Work whose agent rewrote a commit already on GitHub is put back on top of the branch's tip there, unchanged, and pushed as a fast-forward

    @ac-1
    Scenario: The green stage's agent rewords a commit already on GitHub
      Given a run for item 482 that resumes at green
      And green's agent rewords the commit "Add failing order tests" to "Add failing tests for orders"
      And green's agent commits "Make order tests pass"
      When green's agent session ends
      Then the branch's tip on GitHub is an ancestor of the cell's HEAD
      And the files at the cell's HEAD are exactly the files green's agent left
      And the green stage's push is a fast-forward
      And the green stage's work is on the branch on GitHub

    @ac-1
    Scenario: The agent squashes several commits already on GitHub into one
      Given a run for item 482 that resumes at green
      And green's agent squashes "Add order scenarios" and "Add failing order tests" into one commit
      When green's agent session ends
      Then the branch's tip on GitHub is an ancestor of the cell's HEAD
      And the files at the cell's HEAD are exactly the files green's agent left
      And the green stage's push is a fast-forward

    @ac-1
    Scenario: The agent rewords a commit already on GitHub and changes nothing else
      Given a run for item 482 that resumes at green
      And green's agent rewords the commit "Add failing order tests" to "Add failing tests for orders"
      And green's agent makes no other change
      When green's agent session ends
      Then the branch's tip on GitHub is an ancestor of the cell's HEAD
      And the files at the cell's HEAD are exactly the files on the branch on GitHub
      And the green stage's push is not rejected

    @ac-1
    Scenario: Self-review's fix pass amends a commit already on GitHub
      Given a run for item 482 that resumes at self-review
      And the self-reviewer holds one finding open in its first round and approves in its second
      And the first fix pass amends the commit "Add failing order tests" with its fix
      When the fix pass's agent session ends
      Then the branch's tip on GitHub is an ancestor of the cell's HEAD
      And the files at the cell's HEAD are exactly the files the fix pass's agent left
      And the fix pass's push is a fast-forward
      And the self-review stage passes

  Rule: An agent that only adds commits has the branch left exactly as it made it

    @ac-2 @regression
    Scenario: The agent adds commits on top of the branch's tip
      Given a run for item 482 that resumes at green
      And green's agent commits "Make order tests pass" and "Tidy order totals"
      When green's agent session ends
      Then the cell's HEAD is green's agent's last commit, unchanged
      And the branch holds no commit the engine made for this
      And the attempt's message names no rewritten commit

    @ac-2 @regression
    Scenario: The agent amends a commit of its own that was never pushed
      Given a run for item 482 that resumes at green
      And green's agent commits "Make order tests pass" and then amends that commit
      When green's agent session ends
      Then the cell's HEAD is green's agent's amended commit, unchanged
      And the branch holds no commit the engine made for this
      And the attempt's message names no rewritten commit

    @ac-2 @regression
    Scenario: The agent makes no commit
      Given a run for item 482 that resumes at green
      And green's agent makes no commit
      When green's agent session ends
      Then the cell's HEAD is the branch's tip on GitHub

  Rule: The attempt's message names the commits the engine put back on top of the branch's tip on GitHub

    @ac-3
    Scenario: The message names the one reworded commit
      Given a run for item 482 that resumes at green
      And green's agent rewords the commit "Add failing order tests" to "Add failing tests for orders"
      When the green attempt ends
      Then the attempt's message names the commit "Add failing order tests" as rewritten
      And the attempt's message says the work was put back on top of the branch's tip on GitHub

    @ac-3
    Scenario: The message names every commit a squash rewrote
      Given a run for item 482 that resumes at green
      And green's agent squashes "Add order scenarios" and "Add failing order tests" into one commit
      When the green attempt ends
      Then the attempt's message names the commit "Add order scenarios" as rewritten
      And the attempt's message names the commit "Add failing order tests" as rewritten

  Rule: Every stage that commits is told that commits already on the branch on GitHub are never rewritten

    @ac-4
    Scenario Outline: The <stage> stage's brief forbids rewriting commits already on GitHub
      Given a run for item 482 that resumes at <stage>
      When the engine builds the <stage> stage's brief
      Then the brief says commits already on the branch on GitHub are never rewritten

      Examples:
        | stage   |
        | specify |
        | red     |
        | green   |
        | open-pr |
        | address |

    @ac-4
    Scenario: Self-review's fix pass is told that commits already on GitHub are never rewritten
      Given a run for item 482 that resumes at self-review
      And the self-reviewer holds one finding open in its first round
      When the cell runs
      Then the fix pass's brief says commits already on the branch on GitHub are never rewritten
