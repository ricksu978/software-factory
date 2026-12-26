@pbi-503
Feature: A cell exits once its claim ends, so a finished cell stops using CPU
  A cell ends its claim by printing its outcome, `done` or `waiting`. Today the cell's process can carry on after
  that line. Something the run left open keeps it alive: a timer, a server, a connection, the agent's Claude Code
  process, or a process a command started, such as the BFF server or the Postgres server a BDD run starts. The cell
  then sits in Docker using CPU and holding its place, though its claim is over. With this item, once a cell prints
  `done` or `waiting` its process exits without waiting for whatever its run left behind, and Docker removes its
  container, since the factory starts every cell to be removed once it exits. A finished cell exits with status 0.
  A cell that fails still exits non-zero, as it does today.
  The scenarios that aren't tagged @local run the cell's entry point as a process of its own, as Docker does. They use
  a stand-in cell API, a stand-in agent and a practice repo, so cells and CI both run them. In the Given steps the
  practice repo's commands or the stand-in agent leave things running. Scenarios tagged @db start a real Postgres
  server, which each test starts for itself. The @local scenarios start real cells from the cell image in the owner's
  Docker, and the owner records their results on the PR.
  Scenarios tagged @regression check behaviour cells already have, so they pass before this item is built.
  A scenario keeps what the cell's run left open running until it has seen the cell's process exit, so the scenario
  shows the cell didn't wait for it without timing the exit against the real clock (#1210).

  Rule: Once a cell prints its outcome, its process exits without waiting for what its run left open in it

    @ac-1
    Scenario: A cell whose run is done exits even though its process still has a repeating timer
      Given item "A" is on its last stage
      And the cell's process holds a repeating timer that nothing in the run ever stops
      When a cell takes item "A"
      Then the cell prints "done"
      And the cell's process exits after printing "done", while what its run left open is still open
      And the cell's process exits with status 0

    @ac-1
    Scenario: A cell that waits for the owner's sign-off exits even though its process still has a server listening
      Given item "A" is about to be specified, and its scenarios then wait for the owner's sign-off
      And the stand-in agent starts a server inside the cell's process that keeps listening after the stage ends
      When a cell takes item "A"
      Then the cell prints "waiting"
      And the cell's process exits after printing "waiting", while what its run left open is still open
      And the cell's process exits with status 0

    @ac-1
    Scenario: A cell whose run is done exits even though the agent's Claude Code process is still running
      Given item "A" is on its last stage
      And the stand-in agent leaves its Claude Code process running after the stage ends
      When a cell takes item "A"
      Then the cell prints "done"
      And the cell's process exits after printing "done", while what its run left open is still open
      And the cell's process exits with status 0

    @ac-1
    Scenario: A cell exits even though a connection its run opened is still open and never closes
      Given item "A" is on its last stage
      And the cell's run opens a connection to a server and leaves it open, and the server never closes it
      When a cell takes item "A"
      Then the cell prints "done"
      And the cell's process exits after printing "done", while what its run left open is still open

    @ac-1
    Scenario: A cell exits without waiting for something it left open that takes 60 seconds to close
      Given item "A" is on its last stage
      And the cell's process holds a server that takes 60 seconds to close once it is asked to
      When a cell takes item "A"
      Then the cell prints "done"
      And the cell's process exits after printing "done", while what its run left open is still open

    @ac-1
    Scenario: A cell that waits at once because the item's policy is blocked exits even though its process still has a timer
      Given item "A"'s repo has a policy file the cell can't read, so the item waits for the owner's input
      And the cell's process holds a repeating timer that nothing in the run ever stops
      When a cell takes item "A"
      Then the cell prints "waiting"
      And the cell's process exits after printing "waiting", while what its run left open is still open
      And the cell's process exits with status 0

    @ac-1
    Scenario: A cell that waits at once because the image's SOP lacks the run's next stage exits even though its process still has a timer
      Given item "A"'s run is pinned to an older SOP whose next stage the cell image's SOP doesn't have
      And the cell's process holds a repeating timer that nothing in the run ever stops
      When a cell takes item "A"
      Then the cell prints "waiting"
      And the cell's process exits after printing "waiting", while what its run left open is still open
      And the cell's process exits with status 0

    @ac-1
    Scenario: The outcome is still the last thing the cell prints, and the claim is ended before the cell exits
      Given item "A" is on its last stage
      And the cell's process holds a repeating timer that nothing in the run ever stops
      When a cell takes item "A"
      Then the cell's process exits after printing "done", while what its run left open is still open
      And "done" is the last line the cell printed
      And the stand-in cell API recorded the run as done before the cell's process exited

    @ac-1 @local
    Scenario: A real cell whose run is done exits, and Docker no longer lists its container
      Given the factory runs in the owner's Docker
      And item "A" is on its last stage
      When the factory starts a cell for item "A"
      Then the cell's log shows "done"
      And after the cell prints "done", Docker no longer lists the cell's container, though what its run left open never ended by itself

    @ac-1 @local
    Scenario: A real cell that waits for the owner's sign-off exits, and Docker no longer lists its container
      Given the factory runs in the owner's Docker
      And item "A" is about to be specified, and its scenarios then wait for the owner's sign-off
      When the factory starts a cell for item "A"
      Then the cell's log shows "waiting"
      And after the cell prints "waiting", Docker no longer lists the cell's container, though what its run left open never ended by itself

  Rule: Processes a cell's runs left behind don't keep the cell running

    @ac-2
    Scenario: A cell exits though its BDD run left a BFF server running
      Given item "A" is on its last stage
      And the practice repo's BDD run starts a BFF server that keeps running after the run ends
      When a cell takes item "A"
      Then the cell prints "done"
      And the cell's process exits after printing "done", while what its run left open is still open
      And the cell's process exits with status 0

    @ac-2 @db
    Scenario: A cell exits though its BDD run left a Postgres server running
      Given item "A" is on its last stage
      And the practice repo's BDD run starts a Postgres server that keeps running after the run ends
      When a cell takes item "A"
      Then the cell prints "done"
      And the cell's process exits after printing "done", while what its run left open is still open
      And the cell's process exits with status 0

    @ac-2
    Scenario: A cell that waits for the owner's sign-off exits though its run left a server running
      Given item "A" is about to be specified, and its scenarios then wait for the owner's sign-off
      And the stand-in agent's test run starts a server that keeps running after the run ends
      When a cell takes item "A"
      Then the cell prints "waiting"
      And the cell's process exits after printing "waiting", while what its run left open is still open
      And the cell's process exits with status 0

    @ac-2
    Scenario: A cell exits though a process its run left behind ignores being asked to stop
      Given item "A" is on its last stage
      And the practice repo's test command starts a process that ignores being asked to stop and keeps running after the command ends
      When a cell takes item "A"
      Then the cell prints "done"
      And the cell's process exits after printing "done", while what its run left open is still open

    @ac-2
    Scenario: A cell exits though a process its run left behind moved out of the command's process group
      Given item "A" is on its last stage
      And the practice repo's test command starts a process in a session of its own that keeps running after the command ends
      When a cell takes item "A"
      Then the cell prints "done"
      And the cell's process exits after printing "done", while what its run left open is still open

    @ac-2
    Scenario: A cell exits though a process its run left behind still holds the cell's output open
      Given item "A" is on its last stage
      And the practice repo's test command starts a process that keeps writing to the command's output after the command ends
      When a cell takes item "A"
      Then the cell prints "done"
      And the cell's process exits after printing "done", while what its run left open is still open

    @ac-2
    Scenario: A cell exits though several runs each left a process behind
      Given item "A" has two stages left
      And each stage's test run starts a server that keeps running after the run ends
      When a cell takes item "A"
      Then the cell prints "done"
      And the cell's process exits after printing "done", while what its run left open is still open

    @ac-2 @local
    Scenario: A real cell whose BDD run left a BFF server and a Postgres server running exits, and its container is gone with them
      Given the factory runs in the owner's Docker
      And item "A" is on its last stage
      And the practice repo's BDD run starts a BFF server and a Postgres server that keep running after the run ends
      When the factory starts a cell for item "A"
      Then the cell's log shows "done"
      And after the cell prints "done", Docker no longer lists the cell's container, though what its run left open never ended by itself
      And no process the cell's run started is still running on the owner's machine

  Rule: A cell that fails still exits non-zero, as today

    @ac-3 @regression
    Scenario: A cell whose cell API refuses its run exits non-zero and says why
      Given the stand-in cell API refuses the cell's run token
      When a cell takes item "A"
      Then the cell's process exits with a status other than 0
      And the cell's error output says why it failed

    @ac-3 @regression
    Scenario: A cell that can't clone its repo exits non-zero
      Given item "A"'s repo can't be cloned
      When a cell takes item "A"
      Then the cell's process exits with a status other than 0

    @ac-3 @regression
    Scenario: A cell that fails after its run left a server running still exits non-zero
      Given item "A" is on its last stage
      And the practice repo's test command starts a server that keeps running after the command ends
      And the stand-in cell API fails every call after that stage's command ends
      When a cell takes item "A"
      Then the cell's process exits with a status other than 0
      And the cell's process exits after failing, while the server its run left running is still running

    @ac-3 @local @regression
    Scenario: A real cell that fails exits non-zero, and Docker no longer lists its container
      Given the factory runs in the owner's Docker
      And item "A"'s repo can't be cloned
      When the factory starts a cell for item "A"
      Then the cell's container exits with a status other than 0
      And Docker no longer lists the cell's container
