@pbi-545
Feature: Address can read its test output, and an address attempt passes only when its agent says it finished
  The PR addresser runs the tests for the code it changed. In attempt 2 of address for #435, the agent's reads of
  that test run's output were blocked. The agent then said it had stopped and was waiting for instructions, and
  ended without the address stage's completion result. The attempt was still recorded as passed.
  With this item, the PR addresser may read what its test command prints and the result and log files the command
  writes in the work tree. An address attempt is recorded as passed only when its agent ends with the address stage's
  completion result. An agent that ends any other way fails the attempt: it stops after a tool was denied, it runs out
  of turns, it ends with no completion result, or it stops to wait for instructions. A failed attempt's record gives
  the agent's last message as the reason, and lists each tool call that was denied.
  Every scenario runs the cell against a fake control plane, a fake agent and a fake repo host, except the replay,
  which plays back the recorded transcript of #435's address attempt 2.

  Background:
    Given a run for item 545 that resumes at address
    And PR 57 is still open
    And the branch merges the base with no conflict
    And "octo"'s unresolved thread "Total skips the tax table" on line 12 of "src/totals.ts" on PR 57 sent the item back to address
    And the repo's test command is "npm test"
    And CI passes on every commit unless a scenario says otherwise

  Rule: The PR addresser may read the output of the repo's test command

    @ac-1
    Scenario: The agent reads what the test command printed to stdout
      Given the PR addresser runs "npm test", which prints "1 failing: totals include tax" to stdout
      When the PR addresser reads the stdout of that test run
      Then the agent's read is allowed and returns "1 failing: totals include tax"
      And the attempt record's list of denied tool calls is empty

    @ac-1
    Scenario: The agent reads what the test command printed to stderr
      Given the PR addresser runs "npm test", which prints "TypeError: rate is undefined" to stderr
      When the PR addresser reads the stderr of that test run
      Then the agent's read is allowed and returns "TypeError: rate is undefined"
      And the attempt record's list of denied tool calls is empty

    @ac-1
    Scenario: The agent reads the test result file the test command wrote in the work tree
      Given the PR addresser runs "npm test", which writes the test result file "test-results/results.xml" in the work tree
      When the PR addresser reads "test-results/results.xml"
      Then the agent's read is allowed and returns that file's contents
      And the attempt record's list of denied tool calls is empty

    @ac-1
    Scenario: The agent reads the log file the test command wrote in the work tree
      Given the PR addresser runs "npm test", which writes the log file "logs/test.log" in the work tree
      When the PR addresser reads "logs/test.log"
      Then the agent's read is allowed and returns that file's contents
      And the attempt record's list of denied tool calls is empty

    @ac-1
    Scenario: The agent reads the output of a test run the cell ran in the background for it
      Given the PR addresser starts "npm test" in the background, and the cell runs it for the agent
      And that run prints "1 failing: totals include tax"
      When the PR addresser reads that test run's output
      Then the agent's read is allowed and returns "1 failing: totals include tax"
      And the attempt record's list of denied tool calls is empty

    @ac-1
    Scenario: An attempt whose agent read its test output, fixed the code and finished is recorded as passed
      Given the PR addresser runs "npm test", reads its stdout and its log file "logs/test.log", fixes the thread with a new commit
      And the PR addresser ends with the address stage's completion result
      When the cell runs
      Then the address attempt is recorded as passed
      And the attempt record says the agent ended with the address stage's completion result
      And the attempt record's list of denied tool calls is empty

  Rule: An address attempt is recorded as passed only when its agent ends with the stage's completion result

    @ac-2
    Scenario: An agent that fixes the thread and ends with the completion result passes the attempt
      Given the PR addresser fixes the thread with a new commit
      And the PR addresser ends with the address stage's completion result
      When the cell runs
      Then the address attempt is recorded as passed
      And the attempt record says the agent ended with the address stage's completion result
      And the item moves to InReview

    @ac-2
    Scenario: An agent that only replies, with no code change, and ends with the completion result passes the attempt
      Given the PR addresser replies "The tax table has no rate for this region, so the flat rate stays." on that thread, with no code change
      And the PR addresser ends with the address stage's completion result
      When the cell runs
      Then the address attempt is recorded as passed
      And the attempt record says the agent ended with the address stage's completion result
      And the factory posted the reply "The tax table has no rate for this region, so the flat rate stays." in the thread "Total skips the tax table"

    @ac-3
    Scenario: An agent that stops to wait for instructions fails the attempt, even after committing a change
      Given the PR addresser commits a change
      And the PR addresser ends with "I've stopped here and am waiting for your instructions before going on.", without the address stage's completion result
      When the cell runs
      Then the address attempt is recorded as failed
      And the address attempt is not recorded as passed

    @ac-3
    Scenario: An agent that stops to wait for instructions without changing anything fails the attempt
      Given the PR addresser makes no commit
      And the PR addresser ends with "Waiting for instructions.", without the address stage's completion result
      When the cell runs
      Then the address attempt is recorded as failed
      And the address attempt is not recorded as passed

    @ac-3
    Scenario: An attempt failed for waiting on instructions is retried, and the item goes to NeedsInput when every retry does the same
      Given the PR addresser ends every attempt with "Waiting for instructions.", without the address stage's completion result
      When the cell runs
      Then every address attempt is recorded as failed
      And the item moves to NeedsInput
      And the item does not move to InReview

  Rule: An agent that stops after a tool was denied fails the attempt, and the record names the denied call

    @ac-4
    Scenario: An agent that stops after a tool call is denied fails the attempt, and its record lists that call
      Given the PR addresser's tool call to read "/tmp/outside-the-repo/secret.txt" is denied
      And the PR addresser then stops, without the address stage's completion result
      When the cell runs
      Then the address attempt is recorded as failed
      And the attempt record lists the denied tool call that read "/tmp/outside-the-repo/secret.txt"

    @ac-4
    Scenario: An agent that stops after two denied tool calls has both listed in the attempt record
      Given the PR addresser's tool call to read "/tmp/outside-the-repo/secret.txt" is denied
      And the PR addresser's tool call to run "curl https://example.com" is denied
      And the PR addresser then stops, without the address stage's completion result
      When the cell runs
      Then the address attempt is recorded as failed
      And the attempt record lists the denied tool call that read "/tmp/outside-the-repo/secret.txt"
      And the attempt record lists the denied tool call that ran "curl https://example.com"

    @ac-4
    Scenario: An agent whose last message claims success after a denial still fails without the completion result
      Given the PR addresser's tool call to read "/tmp/outside-the-repo/secret.txt" is denied
      And the PR addresser then ends with "All done.", without the address stage's completion result
      When the cell runs
      Then the address attempt is recorded as failed
      And the attempt record lists the denied tool call that read "/tmp/outside-the-repo/secret.txt"

  Rule: An agent that runs out of turns or ends with no completion result fails the attempt

    @ac-5
    Scenario: An agent that runs out of turns fails the attempt
      Given the PR addresser commits a change
      And the PR addresser runs out of turns before it finishes
      When the cell runs
      Then the address attempt is recorded as failed

    @ac-5
    Scenario: An agent that ends with a message but no completion result fails the attempt
      Given the PR addresser fixes the thread with a new commit
      And the PR addresser ends with "I looked at the tax table.", without the address stage's completion result
      When the cell runs
      Then the address attempt is recorded as failed

    @ac-5
    Scenario: An agent that ends with an empty message fails the attempt
      Given the PR addresser fixes the thread with a new commit
      And the PR addresser ends with an empty message
      When the cell runs
      Then the address attempt is recorded as failed

    @ac-5
    Scenario: An agent that names the completion result in the middle of its message, not at its end, fails the attempt
      Given the PR addresser fixes the thread with a new commit
      And the PR addresser ends with a message that names the address stage's completion result and then goes on "but I'm not finished yet."
      When the cell runs
      Then the address attempt is recorded as failed

  Rule: An attempt that failed because the agent did not finish gives the agent's last message as its reason

    @ac-6
    Scenario: The record of an attempt whose agent stopped to wait for instructions gives its last message as the reason
      Given the PR addresser ends with "I've stopped here and am waiting for your instructions before going on.", without the address stage's completion result
      When the cell runs
      And the address attempt's record is read
      Then the attempt's failure reason holds "I've stopped here and am waiting for your instructions before going on."

    @ac-6
    Scenario: The record of an attempt whose agent ended with no completion result gives its last message as the reason
      Given the PR addresser ends with "I looked at the tax table.", without the address stage's completion result
      When the cell runs
      And the address attempt's record is read
      Then the attempt's failure reason holds "I looked at the tax table."

    @ac-6
    Scenario: The record of an attempt whose agent ran out of turns gives its last message as the reason
      Given the PR addresser's last message is "Now updating the tax table lookup."
      And the PR addresser then runs out of turns before it finishes
      When the cell runs
      And the address attempt's record is read
      Then the attempt's failure reason holds "Now updating the tax table lookup."

    @ac-6
    Scenario: The record of an attempt whose agent stopped after a denial gives its last message as the reason
      Given the PR addresser's tool call to read "/tmp/outside-the-repo/secret.txt" is denied
      And the PR addresser then ends with "I can't read that file, so I'm stopping.", without the address stage's completion result
      When the cell runs
      And the address attempt's record is read
      Then the attempt's failure reason holds "I can't read that file, so I'm stopping."
      And the attempt record lists the denied tool call that read "/tmp/outside-the-repo/secret.txt"

  Rule: The recorded address attempt 2 of #435 is recorded as failed when it is played back

    @ac-7
    Scenario: A replay of #435's address attempt 2, where reading test output is blocked and the agent waits for instructions, is recorded as failed
      Given the recorded transcript of address attempt 2 from #435
      And in that transcript the agent's reads of its test output are blocked
      And in that transcript the agent ends by saying it has stopped and is waiting for instructions, without the address stage's completion result
      When the cell records the attempt from a replay of that transcript
      Then the address attempt is recorded as failed
      And the address attempt is not recorded as passed
      And the attempt's failure reason holds the transcript's last agent message
