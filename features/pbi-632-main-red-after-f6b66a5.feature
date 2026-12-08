@pbi-632
Feature: main is red: commit f6b66a5 broke it, so the tests its CI run named pass every time, even on a busy machine
  CI failed on `main` for merge commit f6b66a5, the merge of #613 for item #515. Only the BDD step of the `ci` check
  failed. Typecheck, the build, the AppHost checks, the unit tests and the `lint` check all passed. The same commit
  passed when the run was retried, so the tests failed now and then rather than every time. The failed run named three
  tests:
  - PBI 157's "When the working worker loses its lock connection, the standby takes over within 30 seconds"
  - PBI 435's "The standby takes over within 30 seconds when the first worker hears of its lost lock 1.2 seconds late"
  - the practice scenario "Counts to three", which PBI 376's and PBI 390's scenarios run through the BDD runner
  #515 added many scenarios, so CI's BDD step runs more of them side by side. The machine is busier, and a test that
  counts on real time or a nested run finishing in time fails on such a machine now and then. This item makes those
  tests pass every time on a machine that busy, keeps them able to fail when the behaviour they check is really
  broken, and keeps every other check on `main` passing.
  "Every CPU is kept busy" means the test runs, beside the scenario it repeats, twice as many busy-looping processes as
  the machine has CPUs, until the repeat ends. That is at least as busy as CI's BDD step running its scenarios side by
  side. `npm run bdd:repeat` is PBI 376's script, which runs one scenario n times back to back and exits 0 only when
  every run passes.
  Scenarios tagged @db need Postgres, which each test starts for itself, so cells and CI both run them.

  Rule: The tests the failed run named pass on every run while every CPU is kept busy

    @ac-1 @db
    Scenario: PBI 157's standby takeover scenario passes on each of 5 runs back to back on a busy machine
      Given every CPU is kept busy
      When the owner runs bdd:repeat 5 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with code 0
      And the script reports that 5 of 5 runs passed

    @ac-1 @db
    Scenario: PBI 435's late takeover scenario passes on each of 5 runs back to back on a busy machine
      Given every CPU is kept busy
      When the owner runs bdd:repeat 5 times on "The standby takes over within 30 seconds when the first worker hears of its lost lock 1.2 seconds late"
      Then the script exits with code 0
      And the script reports that 5 of 5 runs passed

    @ac-1
    Scenario: PBI 376's scenarios that repeat the practice scenario "Counts to three" pass on a busy machine
      Given every CPU is kept busy
      When the owner runs every PBI 376 scenario whose steps name the practice scenario "Counts to three"
      Then every one of those scenarios passes

    @ac-1
    Scenario: PBI 390's scenarios that run the practice scenario "Counts to three" pass on a busy machine
      Given every CPU is kept busy
      When the owner runs every PBI 390 scenario whose steps name the practice scenario "Counts to three"
      Then every one of those scenarios passes

  Rule: The takeover scenarios still fail when the standby really doesn't take over

    @ac-1 @db @regression
    Scenario: PBI 157's takeover scenario fails on every run when the standby never takes the lock
      Given the standby is kept from ever taking the worker lock
      When the owner runs bdd:repeat 3 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with a non-zero code
      And the script names runs 1, 2 and 3 as failed

    @ac-1 @db @regression
    Scenario: PBI 157's takeover scenario fails on every run when the standby takes the lock only after 45 seconds
      Given the standby takes the worker lock only 45 seconds after the first worker loses it
      When the owner runs bdd:repeat 3 times on "When the working worker loses its lock connection, the standby takes over within 30 seconds"
      Then the script exits with a non-zero code
      And the script names runs 1, 2 and 3 as failed

  Rule: Every other check CI runs on `main` keeps passing

    @ac-1 @regression
    Scenario: The checks that passed on f6b66a5 still pass
      When the owner runs the typecheck, the unit tests and the prose lint on every tracked Markdown and HTML file
      Then each of them exits with code 0
