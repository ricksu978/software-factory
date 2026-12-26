@pbi-1198
Feature: Test steps that start a server move to another port when theirs is taken, so a port clash doesn't fail CI
  The suite runs scenarios in parallel workers on one machine (PBI 390). A step that starts a server picks a free
  port first and starts the server on it after that. In the gap between the two, another program can take the same
  port. Then the server can't listen, the step fails, and the scenario fails for a reason that has nothing to do
  with it. These steps start a server on a port they picked:
  - PBI 284's "the API starts from src/api/main.ts", on the port `apiPort` picked for the scenario. PBI 285's, 286's
    and 287's scenarios use the same step and send their requests to the same port.
  - PBI 223's "the owner holds a sign-in token that the orchestrator API accepts". It starts the orchestrator API.
  - PBI 223's "one cell API service starts for the local platform and another starts outside it". It starts two
    cell API services.
  - PBI 224's "the owner opens Run detail for {string}". It starts the orchestrator API.
  - PBI 468's "a BFF the test started itself, outside any BDD run, answering on its port". It starts a stand-in BFF.
  - PBI 829's finished BDD run of practice scenarios, whose BFFs start when a step says which of them are still
    running after the run ended. It starts one stand-in BFF for each practice scenario.
  When another program takes the picked port before the server listens on it, the step starts the server on another
  free port, and the scenario's requests go there. The step tries 5 ports at most. When the server fails to start
  for any other reason, the step fails at once and its message gives that reason.
  In these scenarios "another program" is a server the test starts for itself. It takes a port the step picked, at
  the moment the test chooses: after the pick and before the server listens. It records every request it gets, so
  the test can see whether anything meant for the server reached it instead. Scenarios tagged @db need Postgres and
  a test sign-in provider, and the test starts both for itself.

  Rule: When another program takes the port apiPort picked, the API starts on another free port, and the scenario's requests reach it there

    @ac-1 @db
    Scenario: The port apiPort picked is taken just before the API listens on it, so the API starts on another free port
      Given the API is configured with a test sign-in provider as its issuer
      And another program will take the port apiPort picks for the scenario's API, after the pick and before the API listens on it
      When the API starts from src/api/main.ts
      Then the API started
      And the step picked 2 ports in all
      And the API answers on a port other than the one the other program took

    @ac-1 @db
    Scenario: The first two ports apiPort picks are both taken, so the API starts on a third
      Given the API is configured with a test sign-in provider as its issuer
      And another program will take each of the first 2 ports apiPort picks for the scenario's API, after each pick and before the API listens on it
      When the API starts from src/api/main.ts
      Then the API started
      And the step picked 3 ports in all
      And the API answers on a port no other program took

    @ac-1 @db
    Scenario: After the API moves to another port, a person's request reaches the API and not the other program
      Given the API is configured with a test sign-in provider as its issuer
      And "alice" is an owner
      And another program will take the port apiPort picks for the scenario's API, after the pick and before the API listens on it
      When the API starts from src/api/main.ts
      And "alice" calls GET /v1/floor with her token
      Then the API answers 200 with the floor
      And no other program received a request

    @ac-1 @db
    Scenario: After the API moves to another port, a webhook the scenario delivers reaches the API and not the other program
      Given the API is configured with a test sign-in provider as its issuer
      And another program will take the port apiPort picks for the scenario's API, after the pick and before the API listens on it
      When the API starts from src/api/main.ts
      And the scenario delivers a GitHub webhook signed with the API's webhook secret
      Then the API accepts the webhook
      And no other program received a request

  Rule: When another program takes the port one of the named steps picked, its server starts on another free port, and the scenario's requests reach it there

    @ac-2 @db
    Scenario Outline: The port <step> picked is taken just before <server> listens on it, so <server> starts on another free port
      Given another program will take the first port <step> picks for <server>, after the pick and before <server> listens on it
      When the step <step> starts <server>
      Then the step passes
      And the step picked another port for <server> after the first one was taken
      And <server> answers on a port other than the one the other program took
      And the scenario's requests to <server> are answered by <server>
      And no other program received a request

      Examples:
        | step                                                                                         | server                                          |
        | PBI 223's "the owner holds a sign-in token that the orchestrator API accepts"                | the orchestrator API                            |
        | PBI 223's "one cell API service starts for the local platform and another starts outside it" | the cell API service for the local platform     |
        | PBI 223's "one cell API service starts for the local platform and another starts outside it" | the cell API service outside the local platform |
        | PBI 224's "the owner opens Run detail for {string}"                                          | the orchestrator API                            |
        | PBI 468's "a BFF the test started itself, outside any BDD run, answering on its port"        | the test's own BFF                              |
        | PBI 829's "one of the run's BFFs is still running and listening on its port after the run ended" | a practice scenario's BFF                   |

    @ac-2 @db
    Scenario: The first two ports picked for the owner's Run detail are both taken, so the orchestrator API starts on a third and Run detail opens
      Given item "Checkout" has a run with snapshots
      And another program will take each of the first 2 ports PBI 224's "the owner opens Run detail for {string}" picks for the orchestrator API, after each pick and before the API listens on it
      When the owner opens Run detail for "Checkout"
      Then Run detail opens for "Checkout"
      And the step picked 3 ports in all
      And no other program received a request

    @ac-2
    Scenario: Each practice scenario's BFF whose port is taken starts on another free port, and the run's BFFs all answer
      Given a finished BDD run of practice scenarios, each of which started a BFF
      And another program will take the first port picked for each practice scenario's BFF, after the pick and before that BFF listens on it
      When the run's BFFs start, and one of them is still running and listening on its port after the run ended
      Then every BFF of the run answered on a port no other program took
      And no other program received a request

  Rule: A server that fails to start for a reason other than a taken port fails the step at once, with that reason

    @ac-3 @db
    Scenario Outline: <server> fails for another reason on the port <step> moved to, so the step fails without trying a third port
      Given another program will take the first port <step> picks for <server>, after the pick and before <server> listens on it
      And <server> will fail to start for a reason other than a taken port on the next port the step tries
      When the step <step> starts <server>
      Then the step fails
      And the step's message gives the reason <server> failed to start
      And the step's message doesn't say the port was in use
      And the step picked 2 ports in all

      Examples:
        | step                                                                                         | server                                      |
        | PBI 284's "the API starts from src/api/main.ts"                                              | the API                                     |
        | PBI 223's "the owner holds a sign-in token that the orchestrator API accepts"                | the orchestrator API                        |
        | PBI 223's "one cell API service starts for the local platform and another starts outside it" | the cell API service for the local platform |
        | PBI 224's "the owner opens Run detail for {string}"                                          | the orchestrator API                        |
        | PBI 468's "a BFF the test started itself, outside any BDD run, answering on its port"        | the test's own BFF                          |
        | PBI 829's "one of the run's BFFs is still running and listening on its port after the run ended" | a practice scenario's BFF               |

  Rule: A step whose every picked port is taken gives up after 5 ports, and says the port was in use

    @ac-4 @db
    Scenario Outline: Every port <step> picks is taken, so after 5 ports the step fails and says the port was in use
      Given another program will take every port <step> picks for <server>, after each pick and before <server> listens on it
      When the step <step> starts <server>
      Then the step fails
      And the step picked 5 ports in all
      And the step's message says the port was in use
      And no other program received a request

      Examples:
        | step                                                                                         | server                                      |
        | PBI 284's "the API starts from src/api/main.ts"                                              | the API                                     |
        | PBI 223's "the owner holds a sign-in token that the orchestrator API accepts"                | the orchestrator API                        |
        | PBI 223's "one cell API service starts for the local platform and another starts outside it" | the cell API service for the local platform |
        | PBI 224's "the owner opens Run detail for {string}"                                          | the orchestrator API                        |
        | PBI 468's "a BFF the test started itself, outside any BDD run, answering on its port"        | the test's own BFF                          |
        | PBI 829's "one of the run's BFFs is still running and listening on its port after the run ended" | a practice scenario's BFF               |

    @ac-4 @db
    Scenario: Four of the picked ports are taken and the fifth is free, so the API starts on the fifth
      Given the API is configured with a test sign-in provider as its issuer
      And another program will take each of the first 4 ports apiPort picks for the scenario's API, after each pick and before the API listens on it
      When the API starts from src/api/main.ts
      Then the API started
      And the step picked 5 ports in all
      And the API answers on a port no other program took
