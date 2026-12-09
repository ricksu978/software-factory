@pbi-466
Feature: The egress proxy's start step keeps the port it picked, so another worker's server can't answer in the proxy's place
  PBI 223's egress proxy scenario starts the real egress proxy with one step. That step picks a free port, starts
  the proxy on it, and waits until something answers there. The suite runs in parallel workers (PBI 390), so in
  the gap between the pick and the proxy binding the port, another worker's server can take the same port. Then
  the proxy can't bind, and exits. The start step still sees an answer on the port, from the other server, and
  counts the proxy as up. Every later step of the scenario then sends the cell's requests to the wrong server,
  and the scenario fails on something that has nothing to do with the proxy. PBI 418 closed the same gap for the
  BFF's start step, and its notes name the egress proxy as the one other step with it.
  With this item, when the picked port is taken before the proxy binds it, the start step starts the proxy on
  another free port, and the rest of the scenario sends its requests to that port. The start step counts the
  proxy as up only when the proxy it started is the program answering on the port. A proxy that exits for any
  other reason fails the start step with what the proxy wrote, so whoever reads the failure sees why it exited.
  In these scenarios "another program" is a server the test starts for itself. It takes a port the scenario
  picked for its egress proxy at the moment the test chooses, and it records every call it gets, so the test can
  see whether the scenario ever talked to it in the proxy's place.
  These scenarios need only Node, so CI and cells run them.

  Background:
    Given the dashboard answers on port 7400, the cell API on port 7401 and the API on port 7402
    And the worker's environment points cells at "http://host.docker.internal:7401"

  Rule: When another program takes the picked port before the proxy binds it, the start step starts the proxy on another free port, and the rest of the scenario uses that port

    @ac-1
    Scenario: The picked port is taken just before the proxy binds it, so the proxy starts on another free port
      Given another program will take the port the scenario picks for its egress proxy, after the pick and before the proxy binds it
      When the scenario starts its egress proxy with the allowlist the worker builds for cells, widened to name ports 7400 and 7402 as well
      Then the start step passes
      And the egress proxy the scenario started is running
      And the egress proxy the scenario started answers on a port other than the one the other program took

    @ac-1
    Scenario: The first two ports picked are both taken, so the proxy starts on a third
      Given another program will take each of the first 2 ports the scenario picks for its egress proxy, after each pick and before the proxy binds it
      When the scenario starts its egress proxy with the allowlist the worker builds for cells, widened to name ports 7400 and 7402 as well
      Then the start step passes
      And the egress proxy the scenario started is running
      And the egress proxy the scenario started answers on a port neither of the other programs took

    @ac-1
    Scenario: After the proxy moves to another port, a cell's ping through the proxy reaches the cell API and not the other program
      Given another program will take the port the scenario picks for its egress proxy, after the pick and before the proxy binds it
      When the scenario starts its egress proxy with the allowlist the worker builds for cells, widened to name ports 7400 and 7402 as well
      And a cell posts to "/internal/cells/ping" on port 7401 through the egress proxy
      Then the egress proxy forwards the cell's ping to the cell API
      And the other program received no call

    @ac-1
    Scenario: After the proxy moves to another port, the proxy it started is the one that refuses the dashboard and the API
      Given another program will take the port the scenario picks for its egress proxy, after the pick and before the proxy binds it
      When the scenario starts its egress proxy with the allowlist the worker builds for cells, widened to name ports 7400 and 7402 as well
      And the cell asks for the dashboard's home page on port 7400 through the egress proxy
      And the cell asks for the floor on port 7402 through the egress proxy
      Then the egress proxy refuses the request to port 7400 with 403
      And the egress proxy refuses the request to port 7402 with 403
      And neither the dashboard nor the API received a request
      And the other program received no call

  Rule: The start step counts the proxy as up only when the proxy it started is the program answering on the port

    @ac-2
    Scenario: Another program answering on the picked port isn't taken for the proxy
      Given another program will take the port the scenario picks for its egress proxy, after the pick and before the proxy binds it
      When the scenario starts its egress proxy with the allowlist the worker builds for cells, widened to name ports 7400 and 7402 as well
      Then the start step passes
      And when the start step counted the proxy as up, the program answering on the proxy's port was the egress proxy the scenario started

    @ac-2
    Scenario: The proxy never comes up while another program answers on the picked port, so the start step fails
      Given another program will take the port the scenario picks for its egress proxy, after the pick and before the proxy starts
      And the egress proxy the scenario starts will neither listen on any port nor exit
      When the scenario starts its egress proxy with the allowlist the worker builds for cells, widened to name ports 7400 and 7402 as well
      Then the start step fails
      And the failure says the egress proxy the scenario started never answered on its port
      And the start step never counted the proxy as up

  Rule: A proxy that exits for any reason other than a taken port fails the start step with the proxy's output

    @ac-3
    Scenario: The proxy can't be loaded, and the start step fails with what it wrote
      Given the file the scenario starts its egress proxy from isn't there
      When the scenario starts its egress proxy with the allowlist the worker builds for cells, widened to name ports 7400 and 7402 as well
      Then the start step fails
      And the failure carries the proxy's output, which says the proxy's file can't be found
      And the start step started the proxy only once

    @ac-3
    Scenario: The proxy writes to its output and its error output and exits, and the failure carries both
      Given the egress proxy the scenario starts will write "reading the allowlist" to its output, write "the allowlist can't be read" to its error output, and exit with code 1
      When the scenario starts its egress proxy with the allowlist the worker builds for cells, widened to name ports 7400 and 7402 as well
      Then the start step fails
      And the failure carries "reading the allowlist" from the proxy's output
      And the failure carries "the allowlist can't be read" from the proxy's error output
      And the start step started the proxy only once

    @ac-3
    Scenario: A proxy that exits for another reason while another program holds its port fails, and isn't moved to another port
      Given another program will take the port the scenario picks for its egress proxy, after the pick and before the proxy starts
      And the egress proxy the scenario starts will write "the allowlist can't be read" to its error output, and exit with code 1
      When the scenario starts its egress proxy with the allowlist the worker builds for cells, widened to name ports 7400 and 7402 as well
      Then the start step fails
      And the failure carries "the allowlist can't be read" from the proxy's error output
      And the start step started the proxy only once
      And the start step never counted the proxy as up
