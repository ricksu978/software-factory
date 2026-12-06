@pbi-445
Feature: A change on main to a CI workflow or a top-level dotfile needs no restart, so it no longer holds back the cell image
  The worker keeps the cell image current with `main` (PBI 210). When `main`'s new commits change only files
  that a cell runs, or files that no process runs, such as `docs/`, it rebuilds the cell image from `main`'s
  newest commit with no restart. When they change code the control plane or the worker runs, it builds
  nothing, Floor says a restart is needed, and the worker log names the files that hold the rebuild back.
  Today a change to a CI workflow under `.github/`, or to a top-level dotfile such as `.gitignore`, counts as
  code the control plane runs. Neither process runs these files, but a change to one still holds back the cell
  image until someone restarts the factory.
  With this item, files under `.github/` and top-level dotfiles count as files no process runs, the same as
  `docs/`. A change to code the control plane or the worker runs still needs a restart, as today. That covers
  a file under `src/` outside `src/cell/`, `sop/default.yml` and `src/cell/sop-move.ts`. When a commit
  changes both kinds of file, the worker log names the code file that needs the restart.
  These scenarios run the worker against a fake `main` and a fake image builder, so cells and CI both run them.

  Background:
    Given the cell image "factory-cell:local" was built from commit "aaa111"
    And the factory last saw `main` at commit "aaa111"

  Rule: A change on main to a file under .github/ needs no restart, and the cell image is rebuilt from main's newest commit

    @ac-1
    Scenario: A change to a CI workflow rebuilds the cell image with no restart
      Given `main` gains commit "bbb222" that changes only ".github/workflows/ci.yml"
      When the factory polls once
      Then the cell image "factory-cell:local" has been rebuilt from commit "bbb222"
      And Floor doesn't say a restart is needed
      And the control plane has not restarted
      And the worker has not restarted

    @ac-1
    Scenario: A change to a file under .github/ that isn't a workflow needs no restart either
      Given `main` gains commit "bbb222" that changes only ".github/CODEOWNERS"
      When the factory polls once
      Then the cell image "factory-cell:local" has been rebuilt from commit "bbb222"
      And Floor doesn't say a restart is needed

    @ac-1
    Scenario: A workflow change is treated the same as a docs change
      Given `main` gains commit "bbb222" that changes ".github/workflows/deploy.yml" and "docs/README.md"
      When the factory polls once
      Then the cell image "factory-cell:local" has been rebuilt from commit "bbb222"
      And Floor doesn't say a restart is needed

    @ac-1
    Scenario: A workflow change alongside a cell-side change rebuilds the cell image
      Given `main` gains commit "bbb222" that changes ".github/workflows/ci.yml" and "sop/sop.yml"
      When the factory polls once
      Then the cell image "factory-cell:local" has been rebuilt from commit "bbb222"
      And Floor doesn't say a restart is needed

    @ac-1
    Scenario: After a workflow commit and a later cell-side commit, the cell image is rebuilt once, from the newest commit
      Given `main` gains commit "bbb222" that changes only ".github/workflows/prose.yml"
      And `main` then gains commit "ccc333" that changes only "sop/sop.yml"
      When the factory polls once
      Then the cell image has been built exactly once
      And the cell image "factory-cell:local" has been rebuilt from commit "ccc333"
      And Floor doesn't say a restart is needed

    @ac-1
    Scenario: A worker that starts while main is ahead by a workflow change builds the cell image from main
      Given `main` gains commit "bbb222" that changes only ".github/workflows/ci.yml"
      When the worker starts
      Then the cell image "factory-cell:local" has been built from commit "bbb222"
      And Floor doesn't say a restart is needed

  Rule: A change on main to a top-level dotfile needs no restart

    @ac-2
    Scenario Outline: A change to a top-level dotfile rebuilds the cell image with no restart
      Given `main` gains commit "bbb222" that changes only "<dotfile>"
      When the factory polls once
      Then the cell image "factory-cell:local" has been rebuilt from commit "bbb222"
      And Floor doesn't say a restart is needed

      Examples:
        | dotfile        |
        | .gitignore     |
        | .gitattributes |
        | .editorconfig  |
        | .dockerignore  |

    @ac-2
    Scenario: A dotfile change and a workflow change in the same commit need no restart
      Given `main` gains commit "bbb222" that changes ".gitignore" and ".github/workflows/ci.yml"
      When the factory polls once
      Then the cell image "factory-cell:local" has been rebuilt from commit "bbb222"
      And Floor doesn't say a restart is needed

    @ac-2
    Scenario: A worker that starts while main is ahead by a dotfile change builds the cell image from main
      Given `main` gains commit "bbb222" that changes only ".editorconfig"
      When the worker starts
      Then the cell image "factory-cell:local" has been built from commit "bbb222"
      And Floor doesn't say a restart is needed

  Rule: A change to code the control plane or the worker runs still needs a restart, as today

    @ac-3 @regression
    Scenario Outline: A change to code the control plane or the worker runs holds the rebuild and Floor asks for a restart
      Given `main` gains commit "bbb222" that changes "<file>"
      When the factory polls once
      Then the cell image has not been built
      And the cell image "factory-cell:local" was built from commit "aaa111"
      And Floor says a restart is needed to pick up commit "bbb222"

      Examples:
        | file                       |
        | src/scheduler/scheduler.ts |
        | src/worker/cell-image.ts   |
        | src/control/cell-api.ts    |
        | src/core/states.ts         |
        | sop/default.yml            |
        | src/cell/sop-move.ts       |

    @ac-3 @regression
    Scenario: A dotfile inside src/ is still code the control plane may run, so it needs a restart
      Given `main` gains commit "bbb222" that changes "src/scheduler/.eslintrc"
      When the factory polls once
      Then the cell image has not been built
      And Floor says a restart is needed to pick up commit "bbb222"

    @ac-3 @regression
    Scenario: A worker that starts while main is ahead by a change to the shared SOP asks for a restart
      Given `main` gains commit "bbb222" that changes "sop/default.yml"
      When the worker starts
      Then the cell image has not been built
      And Floor says a restart is needed to pick up commit "bbb222"

  Rule: When a commit changes both a workflow and code the control plane runs, the restart is still needed and the worker log names the code file

    @ac-4
    Scenario: A commit that changes a workflow and the scheduler needs a restart, and the log names only the scheduler file
      Given `main` gains commit "bbb222" that changes ".github/workflows/ci.yml" and "src/scheduler/scheduler.ts"
      When the factory polls once
      Then the cell image has not been built
      And Floor says a restart is needed to pick up commit "bbb222"
      And the worker log says commit "bbb222" needs a restart because of "src/scheduler/scheduler.ts"
      And the worker log doesn't name ".github/workflows/ci.yml" as a reason for the restart

    @ac-4
    Scenario: The log names the code file even when the commit changes many workflow files
      Given `main` gains commit "bbb222" that changes these files:
        | file                          |
        | .github/workflows/a.yml       |
        | .github/workflows/b.yml       |
        | .github/workflows/c.yml       |
        | .github/workflows/d.yml       |
        | .github/workflows/e.yml       |
        | .github/workflows/f.yml       |
        | src/worker/main.ts            |
      When the factory polls once
      Then the cell image has not been built
      And Floor says a restart is needed to pick up commit "bbb222"
      And the worker log says commit "bbb222" needs a restart because of "src/worker/main.ts"

    @ac-4
    Scenario: A commit that changes a dotfile and the shared SOP needs a restart, and the log names the SOP
      Given `main` gains commit "bbb222" that changes ".gitignore" and "sop/default.yml"
      When the factory polls once
      Then the cell image has not been built
      And Floor says a restart is needed to pick up commit "bbb222"
      And the worker log says commit "bbb222" needs a restart because of "sop/default.yml"
      And the worker log doesn't name ".gitignore" as a reason for the restart

    @ac-4
    Scenario: A workflow commit after a code commit still waits for the restart, which picks up the newest commit
      Given `main` gains commit "bbb222" that changes "src/control/cell-api.ts"
      And `main` then gains commit "ccc333" that changes only ".github/workflows/ci.yml"
      When the factory polls once
      Then the cell image has not been built
      And Floor says a restart is needed to pick up commit "ccc333"
      And the worker log says commit "ccc333" needs a restart because of "src/control/cell-api.ts"
      And the worker log doesn't name ".github/workflows/ci.yml" as a reason for the restart
