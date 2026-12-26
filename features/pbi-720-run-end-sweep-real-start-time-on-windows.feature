@pbi-720
Feature: The BDD run-end sweep reads a real start time on Windows, so it never kills a process that reused a listed BFF's pid
  When `npm run bdd` ends, however it ends, it sweeps up the processes its scenarios started, such as a BFF, that
  are still running (#468). The run lists each such process by its process id, with the time it started, so that
  the sweep kills only a process that is still the one it listed, and never another process that has since been
  given the same id.
  Today the start time comes only from Linux's process details. On Windows there are none, so the run lists no
  start time, finds none again at the sweep, and takes the two blanks for a match. The sweep then kills whatever
  process holds a listed id, even one that has nothing to do with the run.
  With this item, the run reads a real start time on Windows as well. The sweep kills a listed process only when
  it is still the process the run listed. A listed process whose start time can't be read is left running, and
  the sweep's output names it, so nobody has to guess why it is still there. On Linux the sweep works as today.
  In these scenarios the test plays the run's part: it lists processes the way a run's scenarios list them, then
  runs the run-end sweep and looks at which processes are still running and what the sweep wrote. "On Windows"
  means the sweep and the listing read process details the way they do on a Windows machine. "Gone" means no
  process with that process id is running. A "bystander" is a process the test started itself, outside any run.

  Rule: On Windows, the sweep never kills a process that has taken a listed BFF's process id

    @ac-1
    Scenario: A listed BFF has exited and a bystander now holds its process id, so the bystander keeps running
      Given a run on Windows that started a BFF and listed it
      And the BFF has exited without the run taking it off its list
      And a bystander is running with the process id the run listed for the BFF
      When the run-end sweep runs
      Then the bystander is still running

    @ac-1
    Scenario: One listed BFF is still running and another's process id now belongs to a bystander
      Given a run on Windows that started two BFFs and listed both
      And the first BFF has exited without the run taking it off its list
      And a bystander is running with the process id the run listed for the first BFF
      And the second BFF is still running
      When the run-end sweep runs
      Then the bystander is still running
      And the second BFF is gone

  Rule: On Windows, the sweep kills a listed BFF that is still the process the run listed, as it does on Linux

    @ac-2
    Scenario: A listed BFF still running is killed, and the run had noted when it started
      Given a run on Windows that started a BFF and listed it
      And the BFF is still running
      When the run-end sweep runs
      Then the run's list gave the time the BFF started, as Windows reports it
      And the BFF is gone
      And the sweep's output names no process as left running

    @ac-2
    Scenario: A listed BFF that ignores being asked to stop is still killed
      Given a run on Windows that started a BFF which keeps running when it is asked to stop, and listed it
      When the run-end sweep runs
      Then the run's list gave the time the BFF started, as Windows reports it
      And the BFF is gone

  Rule: A listed process whose start time can't be read is left running, and the sweep says so

    @ac-3
    Scenario Outline: The sweep can't read a listed process's start time when it runs, so it leaves the process running and names it
      Given a run on <platform> that started a BFF and listed it with the time it started
      And the BFF is still running
      And the BFF's start time can't be read
      When the run-end sweep runs
      Then the BFF is still running
      And the sweep's output names the BFF's process id as left running because its start time couldn't be read

      Examples:
        | platform |
        | Windows  |
        | Linux    |

    @ac-3
    Scenario Outline: The run couldn't read a process's start time when it listed it, so the sweep leaves it running and names it
      Given a run on <platform> that started a BFF whose start time couldn't be read when the run listed it
      And the BFF is still running
      When the run-end sweep runs
      Then the BFF is still running
      And the sweep's output names the BFF's process id as left running because its start time couldn't be read

      Examples:
        | platform |
        | Windows  |
        | Linux    |

    @ac-3
    Scenario: A process whose start time can't be read is left alone, while the other listed BFFs are still killed
      Given a run on Windows that started two BFFs and listed both
      And both BFFs are still running
      And the first BFF's start time can't be read
      When the run-end sweep runs
      Then the first BFF is still running
      And the second BFF is gone
      And the sweep's output names the first BFF's process id, and not the second's

  Rule: On Linux the sweep works as it does today

    @ac-4 @regression
    Scenario: On Linux, a listed BFF still running is killed
      Given a run on Linux that started a BFF and listed it
      And the BFF is still running
      When the run-end sweep runs
      Then the BFF is gone

    @ac-4 @regression
    Scenario: On Linux, a bystander that now holds a listed BFF's process id keeps running
      Given a run on Linux that started a BFF and listed it
      And the BFF has exited without the run taking it off its list
      And a bystander is running with the process id the run listed for the BFF
      When the run-end sweep runs
      Then the bystander is still running

    @ac-4 @regression
    Scenario: On Linux, a bystander the run never listed keeps running
      Given a bystander is running
      And a run on Linux that started a BFF and listed it
      And the BFF is still running
      When the run-end sweep runs
      Then the BFF is gone
      And the bystander is still running
