@pbi-511
Feature: A server that exits on a taken port before its output says so still moves to another port
  PBI 418 gave the BFF's start step, and PBI 466 the egress proxy's, one way to start a server on a free port: pick
  a port, start the server there, and when the server exits because another program took the port, pick another
  port and start it again. The start step tells a taken port from any other exit by what the server wrote: a
  server that can't bind its port writes "EADDRINUSE". But a server's exit and its output reach the start step
  separately, and the exit can arrive first. Then the start step reads the output while it is still empty, takes
  the exit for some other failure, and fails the scenario with no output at all. That is how PBI 418's own
  scenario, whose BFF is made to exit on a taken port, turns main red now and then.
  With this item, the start step reads a server's output only once all of it has arrived. A server that exits on
  a taken port moves to another port whenever its output arrives, and a server that exits for any other reason
  fails the start step with everything it wrote, as it does today.
  In these scenarios "a server" is one the test starts through the shared start step and controls: the test
  chooses what the server writes, whether it exits, and when its exit and its output reach the start step, so the
  test can make the exit arrive before the output every time instead of now and then.
  These scenarios need only Node, so CI and cells run them.

  Rule: A server that exits on a taken port moves to another port, even when its "EADDRINUSE" reaches the start step after its exit

    @ac-1
    Scenario: The server's exit arrives before the output that says its port is taken, and the server starts again on another port
      Given the server will exit on the first port it is given, writing "Error: listen EADDRINUSE: address already in use"
      And the start step will see the server's exit 200 milliseconds before the server's output reaches it
      And the server will listen on the second port it is given
      When the start step starts the server
      Then the start step passes
      And the start step started the server twice
      And the server is up on the second port it was given

    @ac-1
    Scenario: The output that says the port is taken arrives in pieces after the exit, and the server still moves on
      Given the server will exit on the first port it is given, writing "Error: listen " and then "EADDRINUSE: address already in use"
      And the start step will see the server's exit before either piece of the server's output reaches it
      And the server will listen on the second port it is given
      When the start step starts the server
      Then the start step passes
      And the server is up on the second port it was given

    @ac-1
    Scenario: The first two ports are taken, each exit arriving before its output, and the server starts on a third
      Given the server will exit on each of the first 2 ports it is given, writing "Error: listen EADDRINUSE: address already in use"
      And the start step will see each of those exits 200 milliseconds before that try's output reaches it
      And the server will listen on the third port it is given
      When the start step starts the server
      Then the start step passes
      And the start step started the server 3 times
      And the server is up on the third port it was given

    @ac-1
    Scenario: Every port the start step tries is taken, each exit arriving before its output, so the step fails naming every port
      Given the start step tries 3 ports at most
      And the server will exit on every port it is given, writing "Error: listen EADDRINUSE: address already in use"
      And the start step will see each exit 200 milliseconds before that try's output reaches it
      When the start step starts the server
      Then the start step fails
      And the failure says every port it tried was taken
      And the failure names each of the 3 ports the server was given

  Rule: A server that exits for any other reason fails the start step with all of its output, and isn't started again

    @ac-2
    Scenario: The server's exit arrives before its output, and the failure carries the whole output
      Given the server will exit on the first port it is given, writing "the BFF can't start: BFF_SESSION_KEY is missing"
      And the start step will see the server's exit 200 milliseconds before the server's output reaches it
      When the start step starts the server
      Then the start step fails
      And the failure says the server exited before it answered
      And the failure carries "the BFF can't start: BFF_SESSION_KEY is missing"
      And the start step started the server only once

    @ac-2
    Scenario: The server's output and its error output both arrive after its exit, and the failure carries both
      Given the server will exit on the first port it is given, writing "reading the settings" to its output and "the settings can't be read" to its error output
      And the start step will see the server's exit before either output reaches it, the error output last
      When the start step starts the server
      Then the start step fails
      And the failure carries "reading the settings"
      And the failure carries "the settings can't be read"
      And the start step started the server only once

    @ac-2
    Scenario: Part of the output arrives before the exit and the rest after it, and the failure carries all of it
      Given the server will write "loading the BFF" and then exit on the first port it is given, writing "the issuer can't be reached"
      And the start step will see "loading the BFF" before the server's exit, and "the issuer can't be reached" 200 milliseconds after it
      When the start step starts the server
      Then the start step fails
      And the failure carries "loading the BFF"
      And the failure carries "the issuer can't be reached"
      And the start step started the server only once

    @ac-2 @regression
    Scenario: The server's output arrives before its exit, and the step fails with that output as it does today
      Given the server will exit on the first port it is given, writing "the BFF can't start: BFF_SESSION_KEY is missing"
      And the start step will see the server's output before the server's exit
      When the start step starts the server
      Then the start step fails
      And the failure says the server exited before it answered
      And the failure carries "the BFF can't start: BFF_SESSION_KEY is missing"
      And the start step started the server only once

  Rule: The start step's unit tests drive a server whose exit arrives before its output, and they catch the code this item fixes

    @ac-3
    Scenario: A unit test of the start step fails on the start step as it was at c65dcb4
      Given the start step's unit tests as they are on the item's branch
      When those unit tests run against the start step as it was at commit "c65dcb4"
      Then at least one of those unit tests fails
      And a test that fails is one whose server exits before its output reaches the start step

    @ac-3
    Scenario: The start step's unit tests pass on the item's branch, including one whose server exits before its output arrives
      Given the start step's unit tests as they are on the item's branch
      When those unit tests run against the start step as it is on the item's branch
      Then every one of those unit tests passes
      And one of those unit tests drives a server whose exit reaches the start step before its output does
