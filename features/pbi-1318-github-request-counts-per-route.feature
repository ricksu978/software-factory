@pbi-1318
Feature: The factory logs which GitHub requests use up its hourly limit, so the biggest use can be cut
  GitHub gives each installation of the factory's app a budget of requests per hour. Since #826 the factory tracks
  how much of that budget is left, and since #1106 it asks again with an ETag, so an answer GitHub gives as 304
  doesn't count against the budget. Today nothing says which requests spend the budget, so nobody can tell which
  reads to cut when the factory runs short.
  With this item, each process that talks to GitHub (the worker, the API and the cell API) counts its requests by
  route. A route is given as its template, the method and path with each repo, issue, pull request or ref left as a
  placeholder, such as "GET /repos/{owner}/{repo}/commits/{ref}/check-runs" for reading the check runs on a commit,
  so a template may begin with "/repos/" but never holds what a filled-in path holds. At the end
  of each hour it logs one count line: for the ten routes that used the most of the budget, in order, the requests
  that counted against the budget (used) and the ones GitHub answered 304 (free), the rest of the routes as one
  number, and how many answers the ETag store dropped. It logs its count for the hour so far, once, when the
  background reads stop at 10% or less of the budget, and once more when GitHub says the limit is reached. After a
  stop that ended at the reset, the worker logs how many requests were left before its first answer after the reset.
  A count line never holds a repo name, an issue or pull request number, a commit, a token or a URL.
  GitHub, the processes' GitHub clients and the clock are fakes the test controls. The fake GitHub reports the
  budget's limit, remaining count and reset on each answer, and answers 304 when a scenario says so.

  Background:
    Given the factory reads GitHub as the installation "acme-install" with a limit of 5000 requests an hour
    And the factory works on the repo "acme/widgets"

  Rule: Each route's line gives the requests that counted against the budget as used and the 304 answers as free

    @ac-1
    Scenario: Ten reads of check runs, nine answered 304, count as 1 used and 9 free
      Given the worker read the check runs on commit "c0ffee1" 10 times in the hour
      And GitHub answered 200 to the first read and 304 to the other 9
      When the hour ends
      Then the worker logs a count line for the hour
      And the line gives the route for reading check runs 1 request used and 9 free

    @ac-1
    Scenario: Reads answered 200 every time count as used, with none free
      Given the worker read the check runs on commit "c0ffee1" 10 times in the hour
      And GitHub answered 200 to all 10
      When the hour ends
      Then the line gives the route for reading check runs 10 requests used and 0 free

    @ac-1
    Scenario: Reads of check runs on different commits count under the one route
      Given the worker read the check runs on commits "c0ffee1", "beef002" and "f00d003" in the hour
      And GitHub answered 200 to each of those reads
      And the worker read the check runs on commit "c0ffee1" twice more and GitHub answered 304 to both
      When the hour ends
      Then the line gives the route for reading check runs 3 requests used and 2 free
      And the line names the route for reading check runs only once

    @ac-1
    Scenario: The next hour's line counts only that hour's requests
      Given the worker read the check runs on commit "c0ffee1" 10 times in the hour, answered 304 on 9 of them
      And the hour has ended
      And the worker read the check runs on commit "c0ffee1" 4 times in the next hour, answered 304 on all 4
      When the next hour ends
      Then the worker has logged a count line for each of the two hours
      And the worker's count line for the first hour gives the route for reading check runs 1 request used and 9 free
      And the worker's count line for the next hour gives the route for reading check runs 0 requests used and 4 free

  Rule: The line names the ten routes that used the most, in order, and gives the rest as one number

    @ac-2
    Scenario: With twelve routes asked, the line names the ten that used the most, in order, and gives the other two as one number
      Given the worker asked GitHub on 12 routes in the hour, using 120, 110, 100, 90, 80, 70, 60, 50, 40, 30, 7 and 5 requests of the budget
      When the hour ends
      Then the worker's count line names 10 routes
      And the routes it names are the ones that used 120, 110, 100, 90, 80, 70, 60, 50, 40 and 30 requests, in that order
      And the line gives the rest as 12 requests used

    @ac-2
    Scenario: A route answered 304 many times but rarely used ranks by what it used, not by how often it was asked
      Given the worker asked GitHub on 11 routes in the hour
      And one route, reading check runs, was asked 500 times, using 2 requests, with 498 answered 304
      And each of the other 10 routes used between 10 and 100 requests, with none answered 304
      When the hour ends
      Then the worker's count line names the other 10 routes, from the one that used the most to the one that used the least
      And the line doesn't name the route for reading check runs
      And the line gives the rest as 2 requests used

    @ac-2
    Scenario: With exactly ten routes asked, the line names all ten and has nothing left over
      Given the worker asked GitHub on 10 routes in the hour, using 100, 90, 80, 70, 60, 50, 40, 30, 20 and 10 requests of the budget
      When the hour ends
      Then the worker's count line names all 10 routes, in that order
      And the line gives no requests as the rest

  Rule: The line says how many answers the ETag store dropped in the hour

    @ac-3
    Scenario: An ETag store that dropped 40 answers in the hour is reported as 40 dropped
      Given the worker's ETag store was full and dropped 40 remembered answers in the hour
      When the hour ends
      Then the worker's count line says 40 answers were dropped

    @ac-3
    Scenario: An ETag store that dropped nothing is reported as 0 dropped
      Given the worker's ETag store dropped no remembered answer in the hour
      When the hour ends
      Then the worker's count line says 0 answers were dropped

    @ac-3
    Scenario: Answers dropped in an earlier hour aren't counted again
      Given the worker's ETag store dropped 40 remembered answers in the hour
      And the hour has ended
      And the worker's ETag store dropped 3 remembered answers in the next hour
      When the next hour ends
      Then the worker has logged a count line for each of the two hours
      And the worker's count line for the first hour says 40 answers were dropped
      And the worker's count line for the next hour says 3 answers were dropped

  Rule: When the background reads stop at 10% or less of the budget, each process logs its count for the hour so far, once

    @ac-4
    Scenario: Falling to 10% of the limit makes the worker, the API and the cell API each log their count once
      Given the worker, the API and the cell API have each asked GitHub for "acme-install" in the hour
      When GitHub's answers report 500 of 5000 requests left for "acme-install"
      And the background reads stop
      Then the worker logs its count line for the hour so far exactly once
      And the API logs its count line for the hour so far exactly once
      And the cell API logs its count line for the hour so far exactly once
      And each count line gives the requests that process used and got free up to the stop

    @ac-4
    Scenario: Falling below 10% logs the count when the reads stop, before the hour ends
      Given the worker has used 30 requests reading check runs in the hour
      When GitHub's answers report 485 of 5000 requests left for "acme-install"
      And the background reads stop
      Then the worker logs a count line giving the route for reading check runs 30 requests used
      And the hour has not ended

    @ac-4
    Scenario: Further answers below 10% before the reset log no second count line for the stop
      Given the worker, the API and the cell API have each asked GitHub for "acme-install" in the hour
      And GitHub's answers reported 485 of 5000 requests left for "acme-install" and the background reads stopped
      When the cell API gets 20 more answers from GitHub, each reporting fewer requests left, none of them 0
      Then the worker, the API and the cell API have each logged exactly one count line

    @ac-4
    Scenario: Above 10% of the limit, no process logs a count line for a stop
      Given the worker, the API and the cell API have each asked GitHub for "acme-install" in the hour
      When GitHub's answers report 501 of 5000 requests left for "acme-install"
      And the hour ends
      Then the worker, the API and the cell API have each logged exactly one count line
      And each process's count line is its line for the whole hour
      And the background reads didn't stop in the hour

  Rule: When the limit is then reached, each process logs its count again, once, so the two counts show what it used after the stop

    @ac-5
    Scenario: After a stop at 485 left, reaching the limit makes each process log again, and the difference is what it used after the stop
      Given the background reads stopped when GitHub's answers reported 485 of 5000 requests left for "acme-install"
      And at the stop the worker had used 900 requests, the API 300 and the cell API 3315
      And after the stop the worker used 5 requests, the API 0 and the cell API 480
      When GitHub says the limit is reached for "acme-install"
      Then the worker logs its count line again exactly once, giving 905 requests used
      And the API logs its count line again exactly once, giving 300 requests used
      And the cell API logs its count line again exactly once, giving 3795 requests used
      And the cell API's second count is 480 more than its first

    @ac-5
    Scenario: The difference between the two counts shows by route what was used after the stop
      Given the background reads stopped when GitHub's answers reported 485 of 5000 requests left for "acme-install"
      And at the stop the cell API had used 200 requests on the route for creating a comment
      And after the stop the cell API used 60 more requests on the route for creating a comment
      When GitHub says the limit is reached for "acme-install"
      Then the cell API's second count line gives the route for creating a comment 260 requests used
      And its first count line gave that route 200 requests used

    @ac-5
    Scenario: Refusals after the limit is reached log no third count line before the reset
      Given the worker, the API and the cell API have each asked GitHub for "acme-install" in the hour
      And the background reads stopped at 485 requests left for "acme-install"
      And GitHub has said the limit is reached for "acme-install"
      When GitHub refuses 5 more of the cell API's requests with nothing left, before the reset
      Then the worker, the API and the cell API have each logged exactly two count lines

  Rule: After a stop that ended at the reset, the worker's first answer logs how many requests were left before it

    @ac-6
    Scenario: The worker's first answer after the reset logs the requests that were left before it
      Given the background reads stopped at 485 requests left for "acme-install", until the reset at 14:30
      And the worker's last answer before the reset reported 37 requests left
      And the time is 14:31
      When the worker gets its first answer from GitHub after the reset
      Then the worker logs a line saying 37 requests were left before the reset

    @ac-6
    Scenario: After a stop that reached the limit, the first answer after the reset logs 0 left
      Given the background reads stopped at 485 requests left for "acme-install", until the reset at 14:30
      And GitHub then said the limit was reached for "acme-install"
      And the time is 14:31
      When the worker gets its first answer from GitHub after the reset
      Then the worker logs a line saying 0 requests were left before the reset

    @ac-6
    Scenario: Only the first answer after the reset logs what was left, not the ones after it
      Given the background reads stopped at 485 requests left for "acme-install", until the reset at 14:30
      And the worker's last answer before the reset reported 37 requests left
      And the time is 14:31
      When the worker gets 3 answers from GitHub after the reset
      Then the worker logs exactly one line saying how many requests were left before the reset

  Rule: A count line holds no repo name, issue number, token or URL; a route is given as its template

    @ac-7
    Scenario: The hour's count line names routes without the repo, the issue, the token or the URL
      Given the worker read the check runs on commit "c0ffee1" in the repo "acme/widgets" with the token "ghs_SeCrEt123"
      And the worker read the comments on issue 4821 in the repo "acme/widgets"
      And the cell API created a comment on pull request 4822 in the repo "acme/widgets"
      When the hour ends
      Then the worker and the cell API each log a count line for the hour
      And no count line holds "acme/widgets", "widgets", "4821", "4822" or "c0ffee1"
      And no count line holds "ghs_SeCrEt123"
      And no count line holds "https://" or "api.github.com"

    @ac-7
    Scenario: The count lines logged at a stop and at the limit hold no repo name, issue number, token or URL
      Given the worker read the comments on issue 4821 in the repo "acme/widgets" with the token "ghs_SeCrEt123"
      And the worker read the check runs on commit "c0ffee1" in the repo "acme/widgets"
      And the worker read the reviews on pull request 4822 in the repo "acme/widgets"
      And the background reads stopped at 485 requests left for "acme-install"
      When GitHub says the limit is reached for "acme-install"
      Then the worker has logged exactly two count lines, one at the stop and one at the limit
      And no count line holds "acme/widgets", "widgets", "4821", "4822" or "c0ffee1"
      And no count line holds "ghs_SeCrEt123"
      And no count line holds "https://" or "api.github.com"

    @ac-7
    Scenario: The line logged after the reset holds no repo name, issue number, token or URL
      Given the background reads stopped at 485 requests left for "acme-install", until the reset at 14:30
      And the time is 14:31
      When the worker gets its first answer after the reset, reading the comments on issue 4821 in the repo "acme/widgets" with the token "ghs_SeCrEt123"
      Then the worker logs a line saying how many requests were left before the reset
      And that line holds none of "acme/widgets", "widgets", "4821", "ghs_SeCrEt123", "https://" or "api.github.com"
