@pbi-1280
Feature: The watch-floor restart goes ahead when main changes only scripts in package.json
  The watch-floor skill's restart (`watch-floor.mjs --restart`) answers the Floor's "restart needed" prompt. Before it
  posts Prepare restart, it checks the change from the commit the services run to `origin/main`. Today any change
  to `package.json`, `package-lock.json`, `web/package.json`, `web/package-lock.json` or a file under
  `aspire-apphost/` stops it, because such a change needs an npm install or an AppHost restart by hand. But a change
  to only the `scripts` of `package.json` needs no install, so the restart stops for nothing and the factory stays
  on old code until the owner acts.
  With this item, the restart reads `package.json` at both commits. When only its `scripts` differ, the restart goes
  on and posts Prepare restart. When anything else in it differs, such as a dependency, the restart stops before
  posting anything, and its line names the file and the key that differs. A lock file or `aspire-apphost/` change
  still stops it, as today. When `package.json` can't be read as JSON at either commit, the restart stops before
  posting anything and says so.
  These scenarios run the restart against a scratch git repo, where the services run one commit and `origin/main`
  is a later one, and against a fake Floor that shows the "restart needed" prompt and records what is posted to it.
  "The restart stops before posting anything" means the restart ends on a STOP line and the fake Floor received no
  Prepare restart. "The restart's line" is that STOP line.

  Background:
    Given the Floor shows the "restart needed" prompt
    And no Prepare restart is in force
    And the services run commit "aaa111" of a scratch repo
    And the scratch repo's "origin/main" is at commit "bbb222", which fast-forwards from "aaa111"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-1: a change to only the scripts of package.json lets the restart go on
  # ---------------------------------------------------------------------------------------------------------------

  Rule: A change to only the scripts of package.json doesn't stop the restart

    @ac-1
    Scenario: Main changes one script in package.json, and the restart posts Prepare restart
      Given commit "bbb222" changes the "test" script in "package.json" and nothing else in it
      And commit "bbb222" also changes "src/worker/poller.ts"
      When the restart checks the change
      Then the restart doesn't stop at the check
      And the restart posts Prepare restart for commit "bbb222"

    @ac-1
    Scenario: Main adds and removes scripts in package.json, and the restart posts Prepare restart
      Given commit "bbb222" adds the script "lint:md" to "package.json"
      And commit "bbb222" removes the script "old-build" from "package.json"
      And commit "bbb222" changes nothing else in "package.json"
      When the restart checks the change
      Then the restart doesn't stop at the check
      And the restart posts Prepare restart for commit "bbb222"

    @ac-1
    Scenario: A scripts change in an earlier commit of main still lets the restart go on
      Given the scratch repo's "origin/main" is at commit "ccc333", which fast-forwards from "aaa111" through commit "bbb222"
      And commit "bbb222" changes the "build" script in "package.json" and nothing else in it
      And commit "ccc333" changes "src/scheduler/scheduler.ts"
      When the restart checks the change
      Then the restart doesn't stop at the check
      And the restart posts Prepare restart for commit "ccc333"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-2: a dependency change in package.json stops the restart, naming the file and the key
  # ---------------------------------------------------------------------------------------------------------------

  Rule: A dependency change in package.json stops the restart before it posts anything, naming the file and the key

    @ac-2
    Scenario: Main bumps a dependency in package.json, and the restart stops naming the file and the key
      Given commit "bbb222" changes the version of "zod" under "dependencies" in "package.json"
      When the restart checks the change
      Then the restart stops before posting anything
      And the restart's line names "package.json"
      And the restart's line names the key "dependencies"

    @ac-2
    Scenario: Main adds a dev dependency to package.json, and the restart stops naming the file and the key
      Given commit "bbb222" adds "left-pad" under "devDependencies" in "package.json"
      When the restart checks the change
      Then the restart stops before posting anything
      And the restart's line names "package.json"
      And the restart's line names the key "devDependencies"

    @ac-2
    Scenario: Main changes a script and a dependency in package.json, and the restart stops naming the dependency key
      Given commit "bbb222" changes the "test" script in "package.json"
      And commit "bbb222" changes the version of "zod" under "dependencies" in "package.json"
      When the restart checks the change
      Then the restart stops before posting anything
      And the restart's line names "package.json"
      And the restart's line names the key "dependencies"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-3: web/package.json with both a scripts and a dependency change stops the restart
  # ---------------------------------------------------------------------------------------------------------------

  Rule: A dependency change in web/package.json stops the restart before it posts anything, even beside a scripts change

    @ac-3
    Scenario: Main changes a script and a dependency in web/package.json, and the restart stops
      Given commit "bbb222" changes the "build" script in "web/package.json"
      And commit "bbb222" changes the version of "react" under "dependencies" in "web/package.json"
      When the restart checks the change
      Then the restart stops before posting anything
      And the restart's line names "web/package.json"
      And the restart's line names the key "dependencies"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-4: a lock file or aspire-apphost/ change still stops the restart, as today
  # ---------------------------------------------------------------------------------------------------------------

  Rule: A lock file or AppHost change still stops the restart before it posts anything

    @ac-4 @regression
    Scenario Outline: Main changes <file>, and the restart stops naming it
      Given commit "bbb222" changes "<file>"
      When the restart checks the change
      Then the restart stops before posting anything
      And the restart's line names "<file>"

      Examples:
        | file                                       |
        | package-lock.json                          |
        | web/package-lock.json                      |
        | aspire-apphost/apphost.mts                 |
        | aspire-apphost/keycloak/factory-realm.json |

    @ac-4 @regression
    Scenario: Main changes only scripts in package.json but also the lock file, and the restart stops
      Given commit "bbb222" changes the "test" script in "package.json" and nothing else in it
      And commit "bbb222" also changes "package-lock.json"
      When the restart checks the change
      Then the restart stops before posting anything
      And the restart's line names "package-lock.json"

  # ---------------------------------------------------------------------------------------------------------------
  # AC-5: package.json that isn't JSON at either commit stops the restart, and the line says so
  # ---------------------------------------------------------------------------------------------------------------

  Rule: When package.json can't be read as JSON at either commit, the restart stops before posting anything and says so

    @ac-5
    Scenario: package.json on main isn't JSON, and the restart stops saying it can't read it
      Given "package.json" at commit "aaa111" is valid JSON
      And commit "bbb222" leaves "package.json" as text that isn't valid JSON
      When the restart checks the change
      Then the restart stops before posting anything
      And the restart's line names "package.json"
      And the restart's line says "package.json" can't be read as JSON

    @ac-5
    Scenario: package.json at the commit the services run isn't JSON, and the restart stops saying it can't read it
      Given "package.json" at commit "aaa111" is text that isn't valid JSON
      And commit "bbb222" makes "package.json" valid JSON that differs only in its scripts
      When the restart checks the change
      Then the restart stops before posting anything
      And the restart's line names "package.json"
      And the restart's line says "package.json" can't be read as JSON
