@pbi-719
Feature: A cell that dies without reporting its attempt leaves its exit code and last output on the attempt
  A cell that dies mid-stage never reports its attempt. When its lease runs out, the factory closes the attempt as
  stopped with a message saying only that the cell's lease ran out (#239). Docker removes a cell's container once
  it exits, so by then nothing tells the owner why the cell died.
  With this item, when the sweep closes the attempt of a cell whose container has already exited, the attempt's
  message still says the lease ran out, and it also gives the cell's exit code and holds the last 100 lines the cell
  printed. If the cell's container is still running when its lease runs out, the message says only that the lease
  ran out, as today. A cell that ends its claim and exits 0 changes no attempt's message.
  The scenarios use a fake cell launcher in place of Docker: it starts a cell that prints lines and exits with a
  given code. Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them.
  Scenarios tagged @regression check behaviour the factory already has, so they pass before this item is built.

  Rule: When a cell exited without reporting its attempt, the closed attempt's message says the lease ran out, gives the exit code and holds the cell's output

    @ac-1 @db
    Scenario: A cell that printed "boom" and exited with code 1 mid-stage leaves both on its closed attempt
      Given item "A" is running in cell "cell-a", at green attempt 1
      And cell "cell-a" prints "boom" and exits with code 1 without reporting green's attempt 1
      When cell "cell-a"'s lease runs out and the sweep runs
      Then item "A" is in state "Queued"
      And item "A"'s green attempt 1 is recorded as stopped
      And item "A"'s green attempt 1 has a message saying the cell's lease ran out
      And item "A"'s green attempt 1's message gives exit code 1
      And item "A"'s green attempt 1's message holds "boom"

    @ac-1 @db
    Scenario: A cell that was killed leaves the exit code it was killed with
      Given item "A" is running in cell "cell-a", at build attempt 2
      And cell "cell-a" prints "compiling" and exits with code 137 without reporting build's attempt 2
      When cell "cell-a"'s lease runs out and the sweep runs
      Then item "A"'s build attempt 2 is recorded as stopped
      And item "A"'s build attempt 2 has a message saying the cell's lease ran out
      And item "A"'s build attempt 2's message gives exit code 137
      And item "A"'s build attempt 2's message holds "compiling"

    @ac-1 @db
    Scenario: A cell that printed nothing before it exited still leaves its exit code
      Given item "A" is running in cell "cell-a", at green attempt 1
      And cell "cell-a" prints nothing and exits with code 1 without reporting green's attempt 1
      When cell "cell-a"'s lease runs out and the sweep runs
      Then item "A"'s green attempt 1 is recorded as stopped
      And item "A"'s green attempt 1 has a message saying the cell's lease ran out
      And item "A"'s green attempt 1's message gives exit code 1

    @ac-1 @db
    Scenario: Output the cell printed as errors is on the attempt too
      Given item "A" is running in cell "cell-a", at green attempt 1
      And cell "cell-a" prints "starting green" and then prints the error "boom", and exits with code 1 without reporting green's attempt 1
      When cell "cell-a"'s lease runs out and the sweep runs
      Then item "A"'s green attempt 1's message gives exit code 1
      And item "A"'s green attempt 1's message holds "starting green"
      And item "A"'s green attempt 1's message holds "boom"

    @ac-1 @db
    Scenario: The attempts that ended before the cell died keep the messages they had
      Given item "A" is running in cell "cell-a", at red attempt 2
      And item "A"'s red attempt 1 failed with the message "A scenario passed at Red"
      And cell "cell-a" prints "boom" and exits with code 1 without reporting red's attempt 2
      When cell "cell-a"'s lease runs out and the sweep runs
      Then item "A"'s red attempt 2 is recorded as stopped
      And item "A"'s red attempt 2's message gives exit code 1
      And item "A"'s red attempt 2's message holds "boom"
      And item "A"'s red attempt 1 is still recorded as failed, with the message "A scenario passed at Red"

    @ac-1 @db
    Scenario: Each dead cell's attempt gets its own cell's exit code and output
      Given item "A" is running in cell "cell-a", at green attempt 1
      And item "B" is running in cell "cell-b", at build attempt 1
      And cell "cell-a" prints "boom" and exits with code 1 without reporting green's attempt 1
      And cell "cell-b" prints "out of memory" and exits with code 137 without reporting build's attempt 1
      When both cells' leases run out and the sweep runs
      Then item "A"'s green attempt 1's message gives exit code 1 and holds "boom"
      And item "A"'s green attempt 1's message doesn't hold "out of memory"
      And item "B"'s build attempt 1's message gives exit code 137 and holds "out of memory"
      And item "B"'s build attempt 1's message doesn't hold "boom"

    @ac-1 @db
    Scenario: Run detail shows the exit code and output on the closed attempt
      Given the control plane is running with a fake board
      And an operator is signed in
      And item "A"'s cell printed "boom", exited with code 1 at green attempt 1, and its lease ran out
      When the operator opens item "A"'s Run detail
      Then green's attempt 1 shows as stopped
      And green's attempt 1 shows the message saying the cell's lease ran out
      And green's attempt 1's message shows exit code 1
      And green's attempt 1's message shows "boom"

  Rule: A cell whose container is still running when its lease runs out leaves only the lease message, as today

    @ac-2 @db @regression
    Scenario: A cell still running when its lease runs out leaves only the lease message on its attempt
      Given item "A" is running in cell "cell-a", at green attempt 1
      And cell "cell-a" has printed "still working" and is still running
      When cell "cell-a"'s lease runs out and the sweep runs
      Then item "A"'s green attempt 1 is recorded as stopped
      And item "A"'s green attempt 1's message says only that the cell's lease ran out
      And item "A"'s green attempt 1's message doesn't hold "still working"

  Rule: The message holds at most the last 100 lines the cell printed

    @ac-3 @db
    Scenario: A cell that printed 150 lines leaves its last 100 on the attempt
      Given item "A" is running in cell "cell-a", at green attempt 1
      And cell "cell-a" prints 150 numbered lines, "line 1" to "line 150", and exits with code 1 without reporting green's attempt 1
      When cell "cell-a"'s lease runs out and the sweep runs
      Then item "A"'s green attempt 1's message gives exit code 1
      And item "A"'s green attempt 1's message holds "line 51" to "line 150", in order
      And item "A"'s green attempt 1's message holds none of "line 1" to "line 50"

    @ac-3 @db
    Scenario: A cell that printed 101 lines leaves its last 100 and drops its first
      Given item "A" is running in cell "cell-a", at green attempt 1
      And cell "cell-a" prints 101 numbered lines, "line 1" to "line 101", and exits with code 1 without reporting green's attempt 1
      When cell "cell-a"'s lease runs out and the sweep runs
      Then item "A"'s green attempt 1's message holds "line 2" to "line 101", in order
      And item "A"'s green attempt 1's message doesn't hold "line 1"

    @ac-3 @db
    Scenario: A cell that printed exactly 100 lines leaves all of them
      Given item "A" is running in cell "cell-a", at green attempt 1
      And cell "cell-a" prints 100 numbered lines, "line 1" to "line 100", and exits with code 1 without reporting green's attempt 1
      When cell "cell-a"'s lease runs out and the sweep runs
      Then item "A"'s green attempt 1's message holds "line 1" to "line 100", in order

  Rule: A cell that ends its claim and exits 0 changes no attempt's message

    @ac-4 @db @regression
    Scenario: A cell whose run is done exits 0 and its attempts keep the messages they reported
      Given item "A" is running in cell "cell-a", at review attempt 1
      And item "A"'s green attempt 1 passed with the message "All scenarios pass"
      When cell "cell-a" reports review's attempt 1 as passed with the message "Approved", prints "done" and exits with code 0
      And the sweep runs
      Then item "A"'s review attempt 1 is still recorded as passed, with the message "Approved"
      And item "A"'s green attempt 1 is still recorded as passed, with the message "All scenarios pass"

    @ac-4 @db @regression
    Scenario: A cell that waits for the owner's sign-off exits 0 and its attempt keeps the message it reported
      Given item "A" is running in cell "cell-a", at specify attempt 1
      When cell "cell-a" reports specify's attempt 1 as passed with the message "Wrote 4 scenarios", prints "waiting" and exits with code 0
      And the sweep runs
      Then item "A"'s specify attempt 1 is still recorded as passed, with the message "Wrote 4 scenarios"
      And item "A"'s specify attempt 1's message gives no exit code
