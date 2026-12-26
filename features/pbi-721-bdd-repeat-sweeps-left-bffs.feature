@pbi-721
Feature: npm run bdd:repeat sweeps the BFFs each repeat left running, as npm run bdd does
  `npm run bdd:repeat -- --times <n> --name "<scenario name>"` runs one scenario n times, each repeat its own
  cucumber-js process. `npm run bdd` already makes sure no BFF its run started is still running once the run ends,
  however it ends (#468). bdd:repeat doesn't yet: a BFF a repeat started can outlive that repeat, keep its port, and
  still be running when the next repeat starts, so the next repeat finds the port taken or the old BFF answering.
  With this item, before each repeat after the first starts, no BFF the repeat before it started is still running
  and every port such a BFF listened on is free, whether that repeat passed, failed or had its cucumber-js killed.
  To see this, the test runs bdd:repeat against practice scenarios. A practice scenario starts a BFF the way earlier
  items' scenarios do, through the shared BFF start step, and records its process and port. The test records when
  each repeat started and ended, and which processes were running and which ports were free when each repeat began.
  "Gone" means no process with that BFF's process id is running. "Free" means the test can open a server of its own
  on that port.

  Rule: When a repeat's cucumber-js is killed, no BFF it started is left running and its port is free before the next repeat starts

    @ac-1
    Scenario: A repeat's cucumber-js is killed while its BFF runs, and the BFF is gone and its port free before the next repeat starts
      Given a practice scenario "Starts a BFF and waits" that starts a BFF, records its process and port, and then waits
      When the owner runs `npm run bdd:repeat -- --times 2 --name "Starts a BFF and waits"`
      And once repeat 1's BFF answers on its port, repeat 1's cucumber-js process is killed outright
      Then the BFF repeat 1 started was gone before repeat 2 started
      And the port repeat 1's BFF listened on was free before repeat 2 started
      And the script names run 1 as failed

    @ac-1
    Scenario: A killed repeat's BFF that ignores being asked to stop is still gone before the next repeat starts
      Given a practice scenario "Starts a stubborn BFF and waits" that starts a BFF which keeps running when it is asked to stop, records its process and port, and then waits
      When the owner runs `npm run bdd:repeat -- --times 2 --name "Starts a stubborn BFF and waits"`
      And once repeat 1's BFF answers on its port, repeat 1's cucumber-js process is killed outright
      Then the BFF repeat 1 started was gone before repeat 2 started
      And the port repeat 1's BFF listened on was free before repeat 2 started

    @ac-1
    Scenario: A killed repeat that started two BFFs leaves neither running when the next repeat starts
      Given a practice scenario "Starts two BFFs and waits" that starts two BFFs on ports of their own, records each one's process and port, and then waits
      When the owner runs `npm run bdd:repeat -- --times 2 --name "Starts two BFFs and waits"`
      And once both of repeat 1's BFFs answer on their ports, repeat 1's cucumber-js process is killed outright
      Then both BFFs repeat 1 started were gone before repeat 2 started
      And both ports repeat 1's BFFs listened on were free before repeat 2 started

    @ac-1
    Scenario: Each killed repeat's BFF is gone before the repeat after it starts, over several repeats
      Given a practice scenario "Starts a BFF and waits" that starts a BFF, records its process and port, and then waits
      When the owner runs `npm run bdd:repeat -- --times 3 --name "Starts a BFF and waits"`
      And once each repeat's BFF answers on its port, that repeat's cucumber-js process is killed outright
      Then for each of repeats 1 and 2, the BFF it started was gone before the next repeat started
      And for each of repeats 1 and 2, the port its BFF listened on was free before the next repeat started
      And once the script has ended, no BFF any repeat started is still running
      And the script reports that 0 of 3 runs passed

    @ac-1
    Scenario: A BFF started outside bdd:repeat is left running when a repeat is killed
      Given a BFF the test started itself, outside any bdd:repeat run, answering on its port
      And a practice scenario "Starts a BFF and waits" that starts a BFF, records its process and port, and then waits
      When the owner runs `npm run bdd:repeat -- --times 2 --name "Starts a BFF and waits"`
      And once repeat 1's BFF answers on its port, repeat 1's cucumber-js process is killed outright
      Then the BFF repeat 1 started was gone before repeat 2 started
      And the BFF the test started itself is still running and answering on its port

  Rule: A repeat that ends normally leaves no BFF for the next repeat to find

    @ac-2
    Scenario Outline: A repeat ends normally, and the next repeat finds no BFF from it
      Given a practice scenario "Starts a BFF" that starts a BFF, records its process and port, and then <ends>
      When the owner runs `npm run bdd:repeat -- --times 2 --name "Starts a BFF"`
      Then repeat 1 is reported as <outcome>
      And the BFF repeat 1 started was gone before repeat 2 started
      And the port repeat 1's BFF listened on was free before repeat 2 started
      And no process repeat 2 found running when it began is the BFF repeat 1 started

      Examples:
        | ends                                                       | outcome |
        | passes                                                     | passed  |
        | fails on its last step                                     | failed  |
        | runs a step that never finishes and times out              | failed  |

    @ac-2
    Scenario: A repeat whose BFF ignores being asked to stop still leaves no BFF for the next repeat
      Given a practice scenario "Starts a stubborn BFF" that starts a BFF which keeps running when it is asked to stop, records its process and port, and then passes
      When the owner runs `npm run bdd:repeat -- --times 2 --name "Starts a stubborn BFF"`
      Then the BFF repeat 1 started was gone before repeat 2 started
      And the port repeat 1's BFF listened on was free before repeat 2 started

    @ac-2
    Scenario: Every repeat after the first finds no BFF from the one before, and the script passes
      Given a practice scenario "Starts a BFF on its own port" that starts a BFF on the same fixed port every run, records its process, and then passes
      When the owner runs `npm run bdd:repeat -- --times 3 --name "Starts a BFF on its own port"`
      Then for each of repeats 2 and 3, no BFF the repeat before it started was running when it began
      And every repeat's BFF answered on the fixed port
      And the script exits with code 0
      And the script reports that 3 of 3 runs passed
