@pbi-1168
Feature: Every GitHub API client comes from the rate-limit tracker's module, and a unit test keeps it so
  Since #826 the factory paces its GitHub calls through one rate-limit tracker, and since #1166 a cell's calls keep
  to it too. A GitHub API client that a module makes for itself, outside the tracker's module, sends its requests
  past the tracker: it keeps to no hold and reports no refusal, so the factory can poll GitHub into a limit it
  already knows about. Nothing stops a new module from doing that today.
  With this item, a unit test reads the modules under `src/` and fails when one makes its own GitHub API client,
  naming that file. A module gets its client from the tracker's module instead.
  The scenarios run only that unit test, against a scratch copy of `src/` that holds the scenario's files. The
  tracker's module is the one in `src/adapters/github/` that holds the rate-limit tracker.

  Rule: The unit test fails when a module under `src/` makes its own GitHub API client, and names that file

    @ac-1
    Scenario: A module that makes its own GitHub API client fails the test, naming the file
      Given a scratch copy of "src/"
      And it holds a module "src/watcher/own-client.ts" that makes its own GitHub API client
      When the GitHub client unit test runs against that copy
      Then it fails
      And the failure names "src/watcher/own-client.ts"

    @ac-1
    Scenario: A module that makes its own GitHub App with a client of its own fails the test, naming the file
      Given a scratch copy of "src/"
      And it holds a module "src/worker/own-app.ts" that makes a GitHub App on a client class of its own choosing
      When the GitHub client unit test runs against that copy
      Then it fails
      And the failure names "src/worker/own-app.ts"

    @ac-1
    Scenario: A module deep in a subfolder is found and named too
      Given a scratch copy of "src/"
      And it holds a module "src/adapters/github/deep/nested/own-client.ts" that makes its own GitHub API client
      When the GitHub client unit test runs against that copy
      Then it fails
      And the failure names "src/adapters/github/deep/nested/own-client.ts"

    @ac-1
    Scenario: Two modules that each make their own client are both named
      Given a scratch copy of "src/"
      And it holds a module "src/watcher/own-client.ts" that makes its own GitHub API client
      And it holds a module "src/scheduler/another-client.ts" that makes its own GitHub API client
      When the GitHub client unit test runs against that copy
      Then it fails
      And the failure names "src/watcher/own-client.ts"
      And the failure names "src/scheduler/another-client.ts"

    @ac-1
    Scenario: A module that takes its client from the tracker's module isn't named
      Given a scratch copy of "src/"
      And it holds a module "src/watcher/own-client.ts" that makes its own GitHub API client
      And it holds a module "src/watcher/tracked-client.ts" that takes its GitHub API client from the tracker's module
      When the GitHub client unit test runs against that copy
      Then it fails
      And the failure names "src/watcher/own-client.ts"
      And the failure doesn't name "src/watcher/tracked-client.ts"

    @ac-1
    Scenario: The repo's own modules pass the test once each takes its client from the tracker's module
      Given a scratch copy of "src/"
      When the GitHub client unit test runs against that copy
      Then it passes
