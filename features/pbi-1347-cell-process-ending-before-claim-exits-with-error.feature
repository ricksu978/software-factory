@pbi-1347
Feature: A cell whose process ends before its claim says so and exits with an error, instead of ending in silence with status 0
  A cell ends its claim by printing its outcome, `done` or `waiting`, and then exits. Sometimes the claim instead waits
  on something that never settles, and that thing doesn't keep the process open. Once nothing else keeps it running,
  the process just ends. Today it ends with status 0 and prints nothing about it, so the factory can't tell such a cell
  from one that finished. Whatever its run left running, such as a server a test command started, also stays running.
  With this item, a cell whose process is about to end before its claim has ended says on its error output that the
  claim hadn't ended and names the stage the claim was at. It stops what its run left running, then exits with a status
  other than 0. A cell whose claim ends normally still prints `done` or `waiting` as its last line and exits 0.
  The worker prints a startup line saying that a cell whose process ends before its claim exits with an error.
  The cell scenarios run the cell's entry point as a process of its own, as Docker does. They use a stand-in cell API, a
  stand-in agent and a practice repo. "Waits on something that never settles" means the stand-in agent's stage hands
  the cell a wait that never resolves or fails and holds no timer, server, connection or process open.
  A scenario checks a server is stopped by waiting for it to stop, for 60 seconds or more, so no check depends on how
  busy the machine is.
  Scenarios tagged @regression check what cells already do, so they pass before this item is built.

  Rule: A cell whose process ends before its claim exits with an error that names the claim's stage

    @ac-1
    Scenario Outline: A cell whose <stage> stage waits on something that never settles exits non-zero and names the stage
      Given item "A" is at its <stage> stage
      And the stand-in agent's <stage> stage waits on something that never settles
      When a cell takes item "A"
      And nothing else keeps the cell's process running
      Then the cell's process exits with a status other than 0
      And the cell's error output says the claim hadn't ended
      And the cell's error output names the stage "<stage>"
      And the cell printed neither "done" nor "waiting"

      Examples:
        | stage   |
        | specify |
        | green   |

    @ac-1
    Scenario: A cell that ends early names the stage it was at, not another stage of the run
      Given item "A" has the stages red and green left
      And the stand-in agent's red stage ends normally
      And the stand-in agent's green stage waits on something that never settles
      When a cell takes item "A"
      And nothing else keeps the cell's process running
      Then the cell's process exits with a status other than 0
      And the cell's error output names the stage "green"
      And the cell's error output doesn't name the stage "red"

    @ac-1
    Scenario: The stand-in cell API isn't told the run is done when the cell ends early
      Given item "A" is at its green stage
      And the stand-in agent's green stage waits on something that never settles
      When a cell takes item "A"
      And nothing else keeps the cell's process running
      Then the cell's process exits with a status other than 0
      And the stand-in cell API didn't record the run as done

  Rule: A cell that ends before its claim stops what its run left running

    @ac-2
    Scenario: A server the cell's test command left running is stopped when the cell ends early
      Given item "A" is at its green stage
      And the practice repo's test command starts a server that keeps running after the command ends
      And the stand-in agent's green stage runs the test command, then waits on something that never settles
      When a cell takes item "A"
      And nothing else keeps the cell's process running
      Then the cell's process exits with a status other than 0
      And the server the test command started has been stopped

    @ac-2
    Scenario: A server that ignores being asked to stop is still stopped when the cell ends early
      Given item "A" is at its green stage
      And the practice repo's test command starts a server that ignores being asked to stop and keeps running after the command ends
      And the stand-in agent's green stage runs the test command, then waits on something that never settles
      When a cell takes item "A"
      And nothing else keeps the cell's process running
      Then the cell's process exits with a status other than 0
      And the server the test command started has been stopped

  Rule: A cell whose claim ends normally still exits 0 with its outcome as its last line

    @ac-3 @regression
    Scenario: A cell whose run is done prints "done" last and exits 0 without saying the claim hadn't ended
      Given item "A" is on its last stage
      When a cell takes item "A"
      Then "done" is the last line the cell printed
      And the cell's process exits with status 0
      And the cell's error output doesn't say the claim hadn't ended

    @ac-3 @regression
    Scenario: A cell whose run is done exits 0 even though its run left a server running
      Given item "A" is on its last stage
      And the practice repo's test command starts a server that keeps running after the command ends
      When a cell takes item "A"
      Then "done" is the last line the cell printed
      And the cell's process exits with status 0
      And the cell's error output doesn't say the claim hadn't ended

    @ac-4 @regression
    Scenario: A cell that waits for the owner's sign-off prints "waiting" last and exits 0
      Given item "A" is about to be specified, and its scenarios then wait for the owner's sign-off
      When a cell takes item "A"
      Then "waiting" is the last line the cell printed
      And the cell's process exits with status 0
      And the cell's error output doesn't say the claim hadn't ended

    @ac-4 @regression
    Scenario: A cell that waits because the item's policy is blocked prints "waiting" last and exits 0
      Given item "A"'s repo has a policy file the cell can't read, so the item waits for the owner's input
      When a cell takes item "A"
      Then "waiting" is the last line the cell printed
      And the cell's process exits with status 0

  Rule: The worker says at startup that a cell whose process ends before its claim exits with an error

    @ac-5
    Scenario: One of the worker's startup lines says a cell whose process ends before its claim exits with an error
      When the worker starts
      Then exactly one line it prints as it starts says that a cell whose process ends before its claim exits with an error
