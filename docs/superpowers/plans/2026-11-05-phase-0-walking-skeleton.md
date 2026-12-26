# Software Factory Phase 0 Implementation Plan

> **For agentic workers.**
  REQUIRED SUB-SKILL:
  Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.
  Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal.**
Build the Phase 0 walking skeleton from spec §13,
in two stages.
Phase 0a,
Tasks 1 to 18,
runs it on the owner's machine under Aspire.
Phase 0b,
Tasks 19 and 20,
moves it to Azure.
One personal GitHub repo,
which is this repo,
and one personal Project as its backlog,
fixed WIP of 1,
SOP stages 1 to 7 plus a thin stage 8 that addresses review feedback.
The factory merges a PR once branch protection allows it and a person has ticked every `dod.md` line left for them (PBI 181),
and the item reaches Done once CI on main is green.
The risk classifier runs in shadow mode,
and the dashboard has Floor with its two lists,
Run detail and five overrides:
pause,
drain,
stop a run,
hold an item and re-queue one.

**Architecture.**
One TypeScript codebase with two entry points.
The control plane runs the watcher,
scheduler,
dashboard and cell API in one process:
a Node process under Aspire in Phase 0a,
and a single always-on Container App in Phase 0b.
A cell runs once per PBI,
as a local Docker container in Phase 0a and a Container Apps job execution in Phase 0b,
and drives the Claude Agent SDK through the SOP stages.
Cells never touch Postgres.
They talk to the control plane's cell API with a per-run token fenced by the lease generation.
Postgres is the only state store,
and every state change appends to the `event` table.

**Tech Stack.**
Node 26.13.0 LTS running `.ts` files directly through type stripping,
`node:test`,
TypeScript 7.0.2 for type checks only,
`pg` 8.23.1,
`yaml` 2.9.1,
`@anthropic-ai/claude-agent-sdk` 0.3.358,
`@octokit/app` 16.1.4,
`@azure/identity` 4.14.1,
`@azure/arm-appcontainers` 4.0.0,
`@azure/storage-blob` 12.34.0,
`@testcontainers/postgresql` 12.2.1,
`@cucumber/cucumber` 13.3.0 for the Gherkin runner,
`@types/node` 26.6.6 and `@types/pg` 8.23.1 for the type check,
Bicep for infrastructure.

**Spec.**
`docs/superpowers/specs/2026-11-05-software-factory-design.html`,
as revised on this plan's branch with the 14 flow-review fixes.
§13's Phase 0 row is the scope.
§14 lists the settled decisions this plan does not reopen.

## Global Constraints

- Phase 0a runs locally.
  `aspire run` on `apphost.mts` starts:
  - Postgres;
  - the Azurite storage emulator;
  - a one-shot `migrate` resource;
  - the control plane as a Node process.

  Cells run as Docker containers that the control plane starts from `factory-cell:local`,
  built for the machine's own architecture and never pushed.
  GitHub can't reach the machine,
  so the poller does all intake.
  Sign-in is a dev identity that only `FACTORY_ENV=local` accepts.
  Postgres and Azurite keep their data in Aspire data volumes,
  so stopping `aspire run` loses nothing.
  Docker Desktop must be running.
- Phase 0b,
  in Azure:
  region australiaeast.
  Control plane is one Container App at 0.5 vCPU and 1 GiB with external ingress.
  Cells are a Container Apps job,
  manual trigger,
  2 vCPU and 4 GiB per replica,
  retry limit at least 1.
- Azure images are `linux/amd64` and build in CI.
  No image built on the ARM64 dev machine is ever pushed.
  The local `factory-cell:local` image is the one native build,
  and it never leaves the machine.
- In Azure,
  Postgres is a Flexible Server,
  Burstable B1ms,
  with Microsoft Entra authentication through managed identities and no stored password.
- Transcripts go to Blob Storage,
  Hot LRS in Azure and Azurite locally,
  and `stage_run.transcript_ref` points at them.
  In Azure,
  container logs go to Log Analytics.
- Key Vault holds the GitHub App private key and the Claude OAuth token in Azure,
  and Aspire secret parameters hold them locally.
  Cells never hold the Claude token.
  Each gets a stand-in for its run and sends model calls to the control plane's model gateway,
  which swaps in the real token (issue #33).
  Cells never run with `--bare`.
- The triage model's ID lives in the SOP file only: `triage: claude-haiku-5-5`.
  The SOP's `coding: claude-opus-5-5` is used while no coding model is set on the Configuration page (#1404).
- Phase 0 dogfoods:
  the target repo is this repo,
  `RickSuDev/software-factory`,
  owned by the RickSuDev organisation on GitHub Team,
  and the backlog is a Project on the personal account `ricksu978`.
  The GitHub App,
  installed on the organisation,
  does all repo work.
  The board is reached with the owner's `gh` CLI OAuth token,
  because GitHub documents Project access by GitHub Apps only for organizations.
  That token is far broader than the board,
  which spec §9 records as the owner's decision.
  Board edits therefore show as the account owner,
  and board changes arrive only through the 5-minute poll,
  since `projects_v2_item` webhooks are organization-only.
  This is a Phase 0 exception to spec §9's one-bot-identity rule,
  decided 2026-11-06.
  An org-owned board can replace it later without code changes,
  through the adapter's `owner` setting.
- Eligibility label `factory`.
  Quality criteria live in the repo's policy files,
  per Run contract 11.
  A repo with no `.factory/dod.md` fails readiness for every item.
- Poll every 5 minutes,
  on top of webhooks in Phase 0b.
  Leases renew every 60 seconds and expire after 5 missed renewals.
  A cell stops itself after 3 minutes of failed renewals.
- `lease_generation` changes only as Run contract 2 says.
  A cell checks its generation before every push,
  comment and state write.
- NeedsInput and SignOff items get reminders at day 2 and day 4,
  and move to Abandoned after 5 days with no answer.
  An operator re-queue or a late answer brings an Abandoned item back.
- A FeatureChangeRequest item gets reminders at day 2 and day 4 after its move there,
  none saying it will be abandoned,
  and is never abandoned for waiting (PBI 366).
  It holds no WIP slot and counts in the waiting count.
- `review_capacity`,
  default 3,
  caps the factory's open PRs (Run contract 3, PBI 711).
  While they're at it,
  the scheduler claims only items with an open factory PR.
- The scheduler starts nothing new while the last reported usage utilization is at or above `usage_reserve_at`,
  default 0.7.
- The factory owns board status.
  The project's built-in status workflows are off,
  factory PRs reference their item with `Refs #n`,
  and the factory closes the item at Done.
- Sign-off (`/approve`,
  `/changes <note>`) and answers (`/answer <text>`) are accepted in Run detail.
  In Phase 0b,
  once webhooks arrive,
  they are also accepted as item comments from GitHub logins mapped to allowlisted users.
- An override takes effect within 30 seconds.
  The kill switch stops every cell within a minute.
- Cell GitHub tokens are minted with explicit `permissions`:
  write on `contents`,
  `pull_requests` and `issues`,
  and nothing on `statuses` or `checks`.
- Phase 0 runs WIP fixed at 1,
  SOP stages 1 to 7,
  a thin stage 8,
  and the risk classifier in shadow mode.
  The thin stage 8 runs `factory-pr-reviewer` on the factory's own PR before people look (PBI 128),
  and `pr-addresser` on the reviewer's findings,
  on requested changes and on merge conflicts.
  Shadow mode records a tier on every PR and posts no `risk-approval` check.
- A merged item reaches Done once CI on main is green for the merge commit,
  so the target repo's CI runs its scenarios.
  Stage 10's post-merge verification,
  stage 11,
  budget caps,
  Inbox,
  Cost view and quarantine belong to Phase 1.
- In Phase 0b,
  sign-in goes through Container Apps built-in auth with Microsoft (any Entra directory and personal accounts) and Google.
  Phase 0a uses the dev identity from Task 15.
  In both,
  the app's own `user` table decides access,
  and roles are viewer,
  operator and owner.
- A cell has no Docker daemon,
  so it can't start a Testcontainers database.
  Test files that need a database use `dbTest` from `src/store/test-db.ts`,
  which skips them when `FACTORY_DB_TESTS=skip`,
  and scenarios that need one carry `@db` (Task 4).
  Until PBI 22,
  this repo's `.factory/dod.md` and `.factory/config.yml` set that variable and filtered `@db` out of `bdd.run`,
  so cells skipped both.
  PBI 22 gives every test its own Postgres inside the cell (below),
  and from then on `.factory/` sets neither,
  so a cell runs the database suites and the `@db` scenarios as CI does (Run contract 6).
  Scenarios that need the owner's machine carry `@local`,
  which cells and CI both skip (Task 4).
- **A database in every test,
  inside the cell (PBI 22).**
  The cell image carries the Postgres 17 server binaries from the PostgreSQL apt repository,
  the version `startTestDb` uses in CI,
  with Debian's default `main` cluster turned off in `/etc/postgresql-common/createcluster.conf`.
  The image sets `FACTORY_PG_BIN` to `/usr/lib/postgresql/17/bin`,
  which isn't on `PATH`.
  With that variable set,
  `startTestDb` starts no container.
  It starts its own server instead,
  the same way Testcontainers gives each call its own (Task 4):
  - `initdb --auth=trust` in a fresh temp directory;
  - `pg_ctl start -w` with `listen_addresses=''` and `unix_socket_directories` set to that directory,
    so the server listens on no TCP port at all;
  - `stop` stops the server and deletes the directory.

  `initdb` refuses to run as root,
  and the cell runs as the non-root `factory` user that Task 14 Step 6 adds.
  The engine's `commandEnv` (Task 14) passes `FACTORY_PG_BIN` to every gate command,
  per Run contract 11.
  The variable names only a path inside the image,
  so it carries no secret.
  Run contract 5's cell env is unchanged,
  and Run contract 11's env for the gates' commands gains `FACTORY_PG_BIN`,
  because that env passes nothing else from the image.
  PBI 22 then drops `FACTORY_DB_TESTS=skip` and the `not @db` filter from `.factory/dod.md` and `.factory/config.yml`.
  An item with an `@db` scenario no longer fails Red with "not run in the cell".
  - **Two cells,
    or two test files in one cell.**
    Every `startTestDb` call has its own server,
    so nothing is shared:
    no rows,
    no database,
    no roles.
    A role a test creates,
    such as `id-factory-control`,
    dies with its server,
    as under Testcontainers.
    One shared server per cell would not do,
    because roles span a whole server and `migrate`'s advisory lock spans one database,
    so parallel files would race on `create role factory_app`.
  - **Who runs them.**
    The engine runs `commands.test`,
    `bdd.run` and every `dod.md` command itself,
    through `sh -c` outside the agent's sandbox (Run contract 11),
    so the gates always reach their servers.
    A test the agent runs from its own Bash may sit inside the sandbox where Azure turns it on,
    and Task 19 Step 9 checks whether it can still start a server there.
  - **The factory's own database.**
    Locally it is Aspire's `pg` container.
    A cell sits on the internal `factory-cells` network,
    and the egress proxy refuses every Postgres port (Task 13),
    so the cell can't reach it.
    In Azure the Flexible Server admits Azure services,
    which include the cell job,
    so a cell can reach it over the network.
    There the guard is authentication:
    the server takes Entra tokens only,
    the cell job carries only `id-factory-cell`,
    and that identity has no Postgres principal (Task 19).
    That is weaker wording than "can reach only its test database" in PBI 22's third criterion.
    Closing the network path too needs the server on a private VNet,
    which Phase 0 doesn't buy.
- This repo is public,
  decided 2026-11-06.
  On the Free plan that's what makes branch protection and deployment environments with required reviewers available ([GitHub](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)).
  `main` takes changes only through a PR with one approving review and a green `lint` check,
  and refuses force pushes and deletions.
  Admins bypass every one of those rules,
  because `enforce_admins` is off and "the restrictions of a branch protection rule do not apply to people with admin permissions" by default ([GitHub](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)).
  That lets the owner merge their own PRs,
  which GitHub won't let them approve.
  The factory's App holds no admin or bypass rights,
  so a cell's push token can't write to `main`.
  Task 1 adds its CI job to the required checks,
  and Task 19 adds the `production` environment.
- This plan and the spec start each sentence on its own line,
  and the spec starts each table cell on its own line too (PBI 294).
  Many PRs edit both files at once,
  and git merges line by line,
  so two PRs that change different sentences then change different lines and don't conflict.
  A rendered page reads the same,
  since Markdown and HTML join the lines of a paragraph.
  `scripts/prose-lint.mjs` fails a line in either file that holds more than one sentence,
  or in the spec more than one table cell,
  and names the file and line.
  It applies this rule to those two files only.
  `scripts/one-sentence-per-line.ts` made the reflow,
  and `scripts/merge-replay.ts` replays 47 past file merges from committed inputs under `features/fixtures/pbi-294/replay/`.
  In the reflow's layout 18 of them conflict,
  against 47 in the old one.
  That layout also starts a new line after each comma, semicolon and colon in a sentence,
  and in the spec puts a blank line after each line.
  The lint keeps neither, so later edits may drop them.
  With only one sentence and one table cell per line the replay gives 21 conflicts,
  and with the spec's blank lines added it gives 19.

## Review Focus

1. **Planted instructions in PBI text.**
   An item body that asks for secrets,
   CI changes or access outside the repo is flagged NotReady by the gate,
   and no cell token can post a status or check.
   Tests in Task 9 and Task 7.
2. **Zombie cell after lease expiry.**
   An old cell whose lease was re-claimed gets 409 on every cell API write,
   so it can't push,
   comment or move state.
   Test in Task 12.
3. **Duplicate or replayed webhook deliveries.**
   The same `X-GitHub-Delivery` id processed twice yields one event.
   A bad or missing signature yields 401 and no event.
   Tests in Task 7.
4. **Spoofed identity headers.**
   A request that carries `X-MS-CLIENT-PRINCIPAL` on an auth-excluded path never authenticates a dashboard action,
   and an unknown signed-in subject gets the no-access page.
   Tests in Task 15,
   plus a live check in Task 19.
5. **Control plane restart mid-run.**
   A fresh scheduler process sees the running cell's live lease and starts no second cell for that item.
   Test in Task 13.

## Run contract

These rules hold across every task.
A task that touches one of them follows this section and does not restate it.

1. **Resume pointer.**
   `run.next_stage` names the stage the next cell runs,
   and the scheduler passes it to the cell as `RESUME_FROM`.
   These are its only writers:
   - `/stage` with `passed` sets it to the next stage in the pinned SOP;
   - a passed `specify` leaves it at `sign-off`,
     which no cell runs;
   - `decide` sets it to `red` on approve,
     and to `specify` on changes;
   - `changes_requested` sets it to `address`;
   - `pr_opened` sets it from `address` back to `open-pr`,
     where an InReview item's pointer stands,
     because the address run that sent it has finished its work (PBI 191);
   - `requeued` sets it to `open-pr` when `prState` reports the run's PR closed without a merge,
     so `openOrUpdatePr` opens a fresh PR from the kept branch;
   - a new run starts it at `understand`.
2. **Leases and generations.**
   `lease_generation` goes up by 1 exactly twice in a lease's life:
   when a claim moves an item into InProgress,
   and when any transition moves an item out of InProgress.
   The second bump fences the old cell,
   so its next cell API call gets 409.
   Leaving InProgress also clears `lease_owner` and `lease_expires`.
   `expireLeases` looks only at InProgress items.
   No other transition touches the generation.
3. **Waiting on people.**
   PBI 711: `review_capacity` counts open factory PRs.
   An open factory PR is the PR on an item's open run,
   `run.pr_number` with no `merge_sha`,
   while the item is Queued,
   InProgress,
   SignOff,
   NeedsInput,
   InReview or FeatureChangeRequest (`OPEN_FACTORY_PR` in `src/store/items.ts`).
   A pull request a person opened is on no run,
   and an item in SignOff with its question unanswered has no PR,
   so neither counts.
   Each item with an open factory PR keeps one WIP slot until its PR closes,
   whether a cell works on it or not.
   `prWork` in `src/store/items.ts` lists the PR work:
   every item with an open factory PR,
   and every item one of them depends on,
   in the claim order with the final-stage group left out.
   A PR item that depends on an item the factory holds keeps no slot,
   so the dependency takes it,
   and a dependency keeps one only while it's claimable.
   `tick` first claims a standing break's bug item into a free slot (PBI 255).
   `shareSlots` in `src/scheduler/slots.ts` gives each idle item of the PR work one of the free slots,
   the `ready` ones first
   (Queued, or SignOff or NeedsInput with an answer: work to do now),
   then the PR items waiting on CI (`waiting`: Queued with its claim ended on CI still running, PBI 515),
   at open-pr, pr-review (`lending`, PBI 735), address or green alike (PBI 899),
   with the InReview ones, their PR waiting on a reviewer (`lending` too, PBI 897),
   so one waiting on CI at address or green never takes a slot ahead of a PR item whose CI has finished,
   then those waiting on a person (FeatureChangeRequest, an unanswered question),
   each in that order (#921: a PR item waiting on a person is `lending` too, so it ranks with those waiting on CI),
   and `tick` claims each that can be claimed into its slot through `claimNext`'s `only`.
   PBI 735: a slot kept for a PR item waiting on CI at pr-review is lent.
   PBI 897: so is one kept for an InReview PR item.
   #921: so is one kept for a PR item waiting on CI at address or green,
   for one in NeedsInput with its question unanswered,
   and for one in FeatureChangeRequest.
   #1258: so is one kept for a PR item waiting on CI at open-pr, its PR already open.
   `lendsSlot` in `src/scheduler/slots.ts` holds the rule.
   A lender whose slot a borrower holds takes no part in later ticks' sharing while it still waits,
   so its slot is lent once.
   After the free slots,
   each lent slot takes the next item in claim order through `claimNext`'s `lentBy`,
   which records the lender on the item (`item.lent_by`, migration 031) for that claim's lease generation alone,
   so the loan ends with the claim.
   At or over `review_capacity` a lent slot still takes work,
   but `claimNext`'s `noOpenPr` passes over an item whose run resumes at open-pr.
   A lent slot's claim always sets `noStartNow`,
   which passes over an item marked Start now,
   so the Start now claims after it take that item over the limit with no loan,
   and a recalled loan never tells a Start now cell to hand back (PBI 712).
   Once the tick's claims are done,
   `recallLoans` sets `item.loan_recalled` on each borrower whose lender is claimable now,
   since CI on its PR finished or its review sent it back (PBI 897),
   or its question was answered or the Product Owner decided its feature change request (#921),
   while no slot is free.
   A lease renewal then answers `restarting: true` to that borrower's cell,
   and its release records `reason: "loan_recalled"` on its `lease_expired`.
   The lender, a PR item, takes the slot on the next tick, ahead of every other Queued item save a standing break's bug item.
   PBI 897: `returnedLoans` in `src/store/loans.ts` reads each recalled loan whose borrower has since left InProgress,
   and `tick` claims its lender into the slot handed back.
   For a loan made during a review (`item.lent_during_review`, set by `claimNext` from `lentDuringReview`),
   it does so even when no slot is free by the count,
   since a Start now cell over the limit may still fill it.
   A loan made while CI ran goes back only into a free slot, as under PBI 735.
   Then `settleReturned` clears the recall, so the slot goes back once only.
   Below `review_capacity` open factory PRs the slots left take other work as usual.
   At or over it,
   nothing but PR work is claimed,
   a priority-1 item included,
   and a lease renewal answers `restarting: true` to every cell whose item isn't PR work or a standing break's bug item,
   so the cell ends its claim at the next stage boundary as under a drain.
   A cell in a slot lent by a PR item that's still idle is the exception until its run's next stage is open-pr,
   so it hands back after self-review and opens no PR (PBI 735).
   Its release records `reason: "review_capacity"` on its `lease_expired`.
   An answered SignOff or NeedsInput item is claimable below the cap,
   and an address run is a PR item's,
   so answering never deadlocks the line,
   and an address run never waits behind the cap.
   Floor shows the waiting count beside the WIP number:
   the SignOff and NeedsInput items whose question is still unanswered,
   plus every InReview and every FeatureChangeRequest item (PBI 366).
   It no longer gates any claim.
4. **Item scope.**
   Specify tags every feature file it writes with `@pbi-<externalId>` at Feature level.
   - `redGate` and `traceability` consider only scenarios carrying that tag.
     Among them,
     `redGate` needs a `@regression` scenario green rather than red (Task 10).
   - `greenGate` requires every scenario in the suite to be green,
     which keeps earlier items' scenarios as regression tests.
   - At sign-off,
     `run.locked_files` records the files carrying the tag,
     and `matchesLock` diffs only those files.
     So other items merged into the base never trip the lock.
5. **Cell context.**
   The cell's env holds only `RUN_ID`,
   `ITEM_ID`,
   `GENERATION`,
   `RUN_TOKEN`,
   `CONTROL_URL` and `RESUME_FROM`,
   plus the two model variables from `cellModelEnv` in `src/control/model-gateway.ts`.
   The scheduler passes the six.
   `ANTHROPIC_BASE_URL` points at the control plane's model gateway,
   `<CONTROL_URL>/internal/model`,
   and `CLAUDE_CODE_OAUTH_TOKEN` holds a stand-in,
   `sk-ant-oat01-<runId>.<generation>.<runToken>`,
   never the owner's token (issue #33).
   The gateway checks the stand-in the way the cell API checks a run token,
   so a leaked stand-in reaches only the gateway's allowlisted model paths and dies with the run's generation.
   In Azure the gateway is on public ingress,
   so until then it works from anywhere.
   Locally `dockerLauncher` also adds the egress variables from Task 13:
   the proxy variables and `NO_PROXY` in both cases,
   `NODE_USE_ENV_PROXY`,
   `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and `ENABLE_CLAUDEAI_MCP_SERVERS`.
   None of them carries a secret.
   Everything else comes from `GET /internal/cells/:runId/context`:
   - the item's external id,
     title and acceptance criteria;
   - `nextStage`;
   - the latest decision or answer,
     with its note;
   - `lockSha` and `lockedFiles`;
   - `prNumber`,
     `repo`,
     `base` and `branch`;
   - `configSha` and `sopVersion`;
   - `dodVerdicts`,
     the latest `dod.md` verdicts from `policy_result`,
     so a cell resumed at open-pr still gives the classifier the `person` lines,
     and `dodCheckedSha`,
     the commit they were checked at;
   - `scenarioNotes`,
     from `run.scenario_notes`,
     the approving self-review round's `SCENARIO NOTE:` lines,
     so an open-pr in a later claim,
     after a usage limit,
     a stop,
     an answered block or a requeue,
     still writes them into the PR body (PBI 152);
   - `trustedComments`,
     for an address run,
     under Run contract 10;
   - `trustedBot`,
     the repo's `trusted_bot`,
     so the PR review stage can tell the factory's own threads and reviews on the PR from people's (PBI 318);
   - `stageAttempts`,
     the highest attempt in `stage_run` per stage,
     so a later claim on the same run numbers its attempts on from there and writes over no earlier row or blob;
   - `failedCiHeads`,
     each distinct `ci_failure` the run's attempts reported in `stage_run`,
     of any stage,
     oldest first,
     so a later claim on the same run knows each head CI already failed on (PBI 315);
   - `fixesBreak`,
     true when a `main_break` row with no `cleared_at` names the run's item as its `bug_item_id`,
     and false otherwise,
     so the cell skips the base check of PBI 215 and PBI 292 for a standing break's bug item (PBI 564);
   - `redMainChecks`,
     the `failed_checks` of the newest `main_break` row that names the run's item as its `bug_item_id`,
     cleared or not,
     and absent for any other item,
     so every stage's brief holds them in the item's data as `failedChecks`,
     each check's name, URL and `failingTests`, after the acceptance criteria (#996).
     A check lists at most `TESTS_PER_CHECK` (20) failing tests, as the item's body does,
     and counts the rest in `moreFailingTests`.
     The self-review and PR review briefs, which hold no item data for any other item, hold it for this one;
   - `itemBody`,
     the item's body as the board holds it,
     left out when it's empty,
     so Green's and the PR addresser's briefs carry the After texts of its `## Changes the factory's rules` section and self-review checks the branch for them (#638);
   - `resume`,
     which is `{ stageId, attempt }` when the last attempt at `nextStage` is `stopped`,
     and null otherwise (PBI 140).
     The cell then carries on from the work in progress that attempt pushed.
     An attempt the factory closed as `stopped` because its cell's lease ran out,
     whose message is `LEASE_RAN_OUT` (PBI 239),
     gets no `resume`:
     no stop cut it short and it may have pushed nothing,
     or a half-finished commit,
     so the next cell starts that stage fresh,
     as it did when such an attempt stayed `started`.
     An attempt a withdrawal closed,
     whose message is `ITEM_WITHDRAWN`,
     gets no `resume` either (PBI 574),
     nor does one closed when its item was taken off the board,
     whose message is `ITEM_TAKEN_OFF_BOARD` (PBI 583).
     The exception is a claim a restart ended,
     through `endClaimForWrapUp` or,
     before PBI 300,
     the scheduler's stop at the end of the wrap-up:
     when the `lease_expired` event that ended the attempt's own claim,
     the item's first one at or after the attempt's `started_at`,
     has `reason: "restart"`,
     its attempt still resumes,
     as PBI 140 has it.
     A later claim's `lease_expired` says nothing about the attempt,
     since that claim's cell may have opened no attempt at the stage.
     An attempt an unlock stopped,
     whose message is `UNLOCK_STOPPED` (PBI 358),
     gets no `resume` either:
     it worked against the scenarios the unlock threw away,
     so the next claim at that stage starts it afresh.
   - `retry`,
     which is `{ stageId, tried, findings }` when the last attempt at `nextStage` is `failed` with a `retry_carry`,
     or, since PBI 550, `stopped` with a `ci_wait` and a `retry_carry`,
     and null otherwise (PBI 393).
     Its cell ended the claim at that attempt boundary,
     under a drain or a restart being prepared,
     with `tried` of the stage's tries spent.
     The cell then spends only the tries left at that stage,
     and its first attempt's brief carries `findings` under "Your last attempt failed",
     as a retry within one claim does.
     At open-pr,
     pr-review or address,
     where no attempt at `nextStage` failed with a carry,
     `retry` is the run's last attempt's carry,
     the base merge aside,
     when that attempt failed at green or at pr-review:
     green's goes to the pass back to green,
     and pr-review's to pr-review,
     which runs while the run is still at open-pr or address (PBI 365).
6. **CI status.**
   Only the control plane reads checks,
   with the App's own `RepoHost`.
   The cell reports its PR through `POST /pr` as soon as the PR exists.
   After every push,
   the cell asks about the exact commit it pushed with `GET /internal/cells/:runId/checks?sha=<sha>`.
   The control plane polls the checks on each sha it has been asked about,
   and on every merge commit.
   A sha with no checks reported 10 minutes after the control plane first saw it returns `none`.
   Those 10 minutes start again when the run's PR is first recorded through `POST /pr` (#701),
   since open-pr reads CI before its PR is open and CI that runs only on `pull_request` starts once it is.
   Recording the PR again doesn't start them again.
   A sha CI failed on returns each failed check's name and URL,
   and the last 100 lines of the log of each of the first 5 (`LOGGED_CHECKS`),
   read by the control plane,
   so the cell learns why CI failed without GitHub access (PBI 232).
   Later failed checks have a null log.
   Each log line is cut at 500 characters,
   ending in "…",
   and the oldest lines go once the tail passes 20,000 characters,
   so a test that dumps a large blob can't swell the finding.
   The engine treats `none` as `blocked`,
   with "no CI ran on the PR".
   The cell waits at most the repo's `ci_pending_minutes` for CI on any one commit,
   60 when the key is missing (PBI 853),
   counted from when that wait began in the cell.
   A cell claimed again or restarted on the same head starts a fresh cap,
   since the cap counts per wait,
   not from `check_watch.first_asked_at`.
   CI still `pending` then is `blocked` too,
   with a question naming each check still pending,
   from `GET /internal/cells/:runId/pending-checks?sha=<sha>`.
   Pending CI isn't failed CI,
   so a timeout never goes back to green or counts against a retry (PBI 234).
   Since PBI 515 the first read of CI on a commit open-pr,
   pr-review or address pushed doesn't wait while it answers `pending`.
   The stage ends its claim,
   reporting its attempt `stopped` with `ciPending: { sha, since, capMinutes }`,
   the commit, when the stage began waiting on it,
   and the `ci_pending_minutes` it waits under, from the run's pinned config (PBI 853).
   The next claim's `GET /context` hands it back as `ciWait: { stageId, sha, since }`,
   and the stage goes on from that read without its agent running again,
   except after an open-pr stop before its summary was done (#701, below):
   open-pr opens no PR,
   pr-review reads CI on the addresser's fix before the PR reviewer runs,
   and address posts no reply,
   since the claim that pushed posted them before it ended.
   Address's `ciPending` also names `seen`,
   each line thread its attempt read and left open, with the thread's trusted comment count then,
   plus the factory's own reply in it when it posted one but the thread wasn't resolved (#808).
   A thread the attempt resolved is left out, so one open again was reopened by someone.
   Once CI passes, a trusted thread open now that isn't in `seen`,
   or that holds more trusted comments than `seen` gives it,
   has a comment no addresser read,
   so address runs the PR addresser again with only those threads in its brief,
   and resolves the threads the earlier claim fixed along with its answers.
   A `ciWait` without `seen` passes as before.
   Since #701 open-pr reads `/checks` once on the branch head on GitHub before every attempt's agent session,
   a retry's and a resumed claim's included.
   `pending` there ends the claim with no session,
   through the same `stopped` report with `ciPending` and `reason: "CI pending"`,
   carrying a retry's spent tries as `retryCarry`.
   Every other stage's stop with `ciPending` gives that `reason` too.
   `/checks` answers `failure` as soon as one check fails,
   so on `failure` the cell reads `/ci-checks` too, and a check still pending there counts as `pending`.
   A `/ci-checks` that can't be read leaves the `failure` as it is.
   A read before the session that fails on a network or GitHub error on every try counts as `pending` too,
   as the read after the session does (#1150),
   so it ends the claim with no session.
   When the read before the session is refused or fails in any other way,
   the cell asks `prState` if the run has a PR,
   and a PR that has merged or closed ends the attempt, saying so.
   A lost lease, a stop or a refusal for GitHub's rate limit (#1167) ends the attempt with no session, as on any call.
   Otherwise the cell logs the failed read and starts the session anyway.
   When that read answers `cancelled` and the branch on GitHub has moved on to another commit,
   the attempt ends through `ci_superseded` with no session, charging no retry (#423).
   `cancelled` with the branch still on the commit starts the session, as `success`, `failure` and `none` do.
   When the cell's head isn't the branch head it knows is on GitHub, as after its base merge,
   it restores any changed locked feature file and pushes that head before the read,
   so CI there answers `pending` and the claim ends with no session.
   Once the wait on that head has passed `ci_pending_minutes`,
   CI still running there asks the pending-CI question with no session,
   and CI that has finished starts the session.
   A re-run an earlier claim asked for on that head (#974) counts as `pending` until every re-run check shows its new run finished.
   The cell skips the read, and starts the session,
   when CI already failed on that head in this run,
   or with `holdClaimOnPendingCi`.
   CI is read again after the session, since a check may be re-run while it runs.
   The session gets `ciStatus` in its `AgentArgs`, served as the `ci_status` tool of an in-process MCP server,
   and its brief says to use that tool and never wait on CI.
   The tool takes the commit the session's checkout is at.
   When that is the branch head the cell knows is on GitHub, it reads `/checks` once and answers at once with the status.
   A `failure` while `/ci-checks` still lists a pending check is answered as `pending`, as in the read before the session.
   For any other commit, such as a local one not pushed yet, it answers `none` without reading `/checks`.
   The tool tries each read once, with none of the waits between tries other calls get,
   so a read that fails in the tool is the tool call's error at once, which the session sees.
   It doesn't count as `pending` and doesn't end the claim.
   A session told `pending` ends the claim as the read before the session does, whatever it replied.
   Both stops come before open-pr's summary is done,
   so their `ciPending` carries `sessionAgain: true`, and the next claim's `ciWait` hands it back.
   A claim that ends its wait at open-pr with no PR body written in it, by either stop or by the read before the Definition of Done check,
   also carries `results: { selfReviewRounds, scenarios }`, in the shapes `pr` holds them,
   on `ciPending` or on the pending-CI question's `pendingCi`.
   The next claim takes them up before it writes the PR body,
   so the body still states the self-review rounds and each scenario's red and green result.
   The claim leaves `results` out when it holds none.
   A `ciWait` with `sessionAgain` doesn't take the shortcut above, even with the PR open:
   the next claim runs open-pr's agent session, its Definition of Done check and the PR body update again,
   since none of them has run on that head yet.
   The read after that session keeps the wait's `since`, so the cap counts from when open-pr began waiting,
   unless the read before the session answered `none`.
   No CI had run on the head then, so the cell drops the earlier claim's wait,
   and the cap counts afresh from the first read that answers `pending` after it.
   A session told `pending` on that head keeps the wait's `since` too, with the same exception,
   and once the cap has passed, the claim asks the pending-CI question instead of ending with `CI pending`.
   That question's `pendingCi` carries `sessionAgain: true` as well,
   so the `ciWait` of the claim after the answer runs the session again too.
   So does the `ciPending` of a claim that finds there that a person cancelled the run, within its hour (#1040).
   A wait open-pr ended on its read after the session has no `sessionAgain`,
   and neither has a question that read asked.
   Such a wait takes the shortcut as before,
   unless a `dod.md` line names a `ci:` check, when the next claim runs open-pr's agent session again (PBI 807).
   The worker prints `OPEN_PR_CI_CHECK_LINE` once as it starts, from `src/worker/start-lines/701.ts`, as #701's live evidence.
   CI on the waited commit is read first,
   so a failure there goes back to green as it would have in the claim that pushed it.
   A pass holds for that commit alone:
   when the claim's base merge moved the head on from it,
   the stage pushes the merged head,
   as every other claim's stage pushes it,
   and reads CI on that head,
   so the PR review, the Definition of Done check and the hand-over judge a commit the PR holds.
   CI still running on the merged head ends this claim too,
   with `ciPending` naming that commit.
   Since #947 the claim first reads the branch's head on origin with `ls-remote`.
   When a person pushed there while the item waited,
   so the head is no longer the waited commit,
   the claim re-runs none of the waited commit's checks,
   which would cancel CI on the person's commit.
   It reads `/checks` on the waited commit once, only to find a run the push cancelled,
   which ends the attempt through `ci_superseded` as before (#423).
   A clone that predates the person's push, as when they push while setup runs,
   ends the attempt the same way, charging no retry,
   rather than pushing a head GitHub would reject.
   It reads CI on the head instead, as on a commit it pushed:
   CI still running ends the claim with `ciPending` naming the head and `since` now,
   and a failure is re-run once there and charged on the head.
   The attempt gets a note naming both commits.
   Since PBI 809 a claim at address,
   or a claim at any stage that resumes a `ciWait` on a PR,
   whether the wait is green's, open-pr's, pr-review's or address's,
   asks `prState` before the base merge.
   When it answers `mergeable: true`,
   the claim fetches the base and doesn't merge it,
   so the head stays the PR's head on GitHub:
   a wait's claim reads CI on the waited commit alone,
   and address builds the addresser's fix on the PR's head and reads CI on it as on any pushed fix.
   Since PBI 928 an open-pr claim that resumes a `ciWait` with no PR yet,
   so with no `prState` to ask,
   fetches the base and asks `git merge-tree --write-tree` whether it merges cleanly into the branch.
   A clean base is left unmerged, as for `mergeable: true`,
   so open-pr reads CI on the waited commit and opens the PR from it.
   A base that conflicts is merged, with the merge agent's help, as before.
   `mergeable: false` or `null`,
   and a claim that resumes no `ciWait` at a stage other than address,
   such as a pr-review claim a restart cut short,
   merge the base as before.
   The attempt that reads CI in a claim that skipped the merge gets a note naming the commit CI was read on
   and the base commit it didn't merge,
   unless the branch already held that commit.
   Open-pr's `ciPending` also carries `pr: { summary, tier, reasons, selfReviewRounds, scenarios }`,
   what the claim that opened the PR wrote its body from,
   `scenarios` holding each scenario's name, its red result or null, and its green result.
   The claim that hands the PR over writes the body again from it,
   with the PR review's rounds and the DoD sha it checked,
   and records that tier on `pr_opened` without classifying the change again.
   Address's `ciPending` also names `fixed: { threadId: commentCount }`,
   each thread its addresser marked fixed and the thread's comment count then,
   and the next claim resolves those once CI passes,
   leaving open one with more comments than that.
   The cap counts from `since`,
   so CI still pending then is `blocked` as above.
   Since PBI 853, once the cap has passed `waitForChecks` reads `/checks` on the commit once more, at once, before it asks.
   CI that passed by then goes on as after a pass,
   CI that failed goes back to Green with its failed checks as findings,
   and only CI still pending then is `blocked`, the question naming each check `pending-checks` still names and the repo's cap in minutes.
   The control plane takes a `since` later than its own clock as its own clock,
   since a cell is untrusted and its clock may be skewed,
   and a wait that began in the future would hold the item past the cap and never ask the pending-CI question.
   `/checks` answers `failure` as soon as one check fails while others still run,
   and the re-run waits for every check to finish before it re-runs the failed ones.
   So when that first read answers `failure`,
   the engine reads the commit's checks with `ciChecks`,
   and a check still `pending` there counts as CI still running:
   the stage ends its claim with `ciPending` as above,
   re-running nothing,
   and once the cap has passed since `since`, and the read once more still finds a check running, it's `blocked` with the pending-CI question.
   Since #941 the `blocked` transition for the pending-CI question names the wait in `question.pendingCi`:
   `{ stageId, sha }`, the stage whose attempt was open and the commit CI stayed pending on,
   and at address the `fixed` and `seen` threads its wait names, as `ciPending` does,
   and the `rerun` the waiting claim had asked for on that commit, as `ciPending.rerun` carries it (#974),
   so the claim after the answer asks for no second re-run and its question or failure keeps the re-run's notes,
   and `sessionAgain: true` when open-pr asked before its summary was done, with `results` as `ciPending` carries it (#701).
   A question about cancelled CI names none.
   The control plane keeps it in `question.pending_ci` (migration 033),
   moves the run's `next_stage` to that stage, pr-review included, as `ci_pending` does,
   and puts `{ stageId, sha }` on the transition's payload.
   The first claim after the question is answered gets it back from `/context` as its `ciWait`,
   with `since` the answer's time, so the cap counts from then.
   That holds while the newest decided question of the run is that one,
   its stage is the one the run resumes at,
   and no stage of the run has started since the answer, so a later claim doesn't take it up again.
   `claimNext` reads the wait off that `blocked` transition as it reads a `ci_pending` one,
   so a claim at address after the answer keeps the run's `reviews_seen_at` (#808).
   The claim then goes on as one that resumes a wait:
   it reads CI on the waited commit, a failure goes back to green with that commit's failed checks,
   and with `mergeable: true` it merges no base and pushes nothing first (#809).
   An answer to a question that blamed the base still merges the base whatever GitHub says (#754).
   Since #1102 `/context` also carries `answered`, `{ question, answer, at }`:
   the run's newest `needs_input` question asked since the run's sign-off that a person answered
   (`answered_by` set, so not the poller's own answers), its answer and when it was answered,
   which `answerForBrief` in `src/core/answered-question.ts` picks.
   The engine puts it in the brief of every agent that can change the branch: Red's (since #820), Green's, Open PR's,
   the base merge's, and the addresser's at address and at PR review,
   in every attempt whose agent runs, until one passes, and then in no later one of the claim.
   Such an attempt sends the answer's time as `answeredAt` on its ended `/stage` report,
   which `/stage` stores in `stage_run.answered_at` (migration 035),
   and its message starts with a line saying its brief carried the owner's answer, with that time.
   `/context` stops handing the answer on once an attempt that carried it has passed,
   so a claim that runs no agent, a cancelled CI run and a failed attempt leave it for the next agent,
   and of two unused answers it hands on only the newer.
   This holds only where the cell can re-run checks,
   and not on a commit whose failed checks it has already re-run.
   Since #974 a re-run ends the claim the same way.
   Once `POST /rerun-checks` takes some checks,
   `rerunOnce` reads `/checks` on the commit once more, at once,
   with `running` true while a re-run check reads `pending` in `ciChecks` or still shows its old run.
   A re-run that has finished by then is acted on in the claim, as before.
   One still running throws `CiRunning` with the re-run's checks, whose message says the factory re-ran them and the re-run still runs,
   and the stage reports its attempt `stopped` with `ciPending.rerun: { checks, old?, notes? }`,
   `since` being when the re-run was asked for.
   `old` is each re-run check's run before the re-run, by `url` and `completedAt`,
   and `notes` are what the factory said about the re-run, such as `refusedNotes` for a check GitHub refused.
   The cell API checks its shape, keeps it on the `ci_pending` transition, and hands it back as `ciWait.rerun`.
   A claim whose `ciWait` names a re-run counts that commit as re-run already, so it asks for none,
   and its `readCi` treats a re-run check still `pending` or still at its old run as CI still running,
   ending the claim again with the same `rerun`.
   Once the re-run has finished, the open attempt's message gets the carried `notes` and one `rerunNotes` sentence per re-run check,
   and a failure is charged as before.
   `backToGreen` adds the re-run sentences that name a failed check to Green's findings,
   and the pending-CI question adds every sentence the factory said about re-running the commit.
   With `holdClaimOnPendingCi` a re-run's CI is still waited on inside the claim.
   A re-run check `/ci-checks` doesn't list yet counts as still running (#1053).
   A re-run is rare, so the worker's `main` prints `CI_RERUN_LINE` from `src/core/ci-wait.ts` once as it starts,
   as #974's live evidence (PBI 960), and `CI_RERUN_UNLISTED_LINE` from the same file as #1053's.
   Since #1065 a re-run check that passed names its first run's failing tests and files them as flaky.
   `rerunOnce` takes each re-run check's first run from `ciChecks` before the re-run with `firstRuns`,
   and `ciPending.rerun` carries to the next claim the tests of each check whose log named any, in `failingTests`,
   and the checks whose first run's log couldn't be read, in `logUnread`.
   Once the re-run has finished, `passedReruns` picks the checks that passed, each with its first run's URL and its re-run's,
   and `firstRunNotes` adds a sentence per check naming the tests its first run failed, or saying its log named none or couldn't be read.
   The cell sends the checks that named tests in one `fileFlaky` call to the cell API, `POST /flaky`,
   so a test several checks on one commit name is one occurrence, with one issue or one comment listing each check.
   `flakyNotes` adds a sentence per test saying which issue was filed or commented on, or why filing failed.
   A failed call is a note too, and the stage goes on as after a pass.
   The route refuses a commit that isn't the run's own, a check the `ci_rerun` row for the run and sha doesn't list as re-run,
   or a check `ciChecksOnSha` doesn't read as passed, each with a 400, and takes the re-run's URL from the repo host, not the cell.
   It files at most `MAX_FLAKY_TESTS` tests of each check run, and each test past them answers an error saying so.
   It runs `fileFlaky` from `src/control/flaky-filing.ts` over `githubFlakyTracker`, in the run's repo, naming the item as `#<external_id>`,
   under an advisory lock per repo, so two runs that hit one flake at once file one issue.
   That reads every issue labelled `flaky`, and for each test comments on the oldest open one naming it, or files a new one labelled `flaky`,
   creating the label first in a repo that lacks it.
   GitHub failing throws, so the route answers 503 and the cell tries again.
   Each issue and comment carries a hidden `flakyMarker` for each check run and test, by the first run's URL or else the check on the commit,
   so a check run found in any flaky issue naming the test, open or closed, or in one of its comments, files nothing again.
   The worker prints `FLAKY_RERUN_LINE` as it starts, from `src/worker/start-lines/1065.ts`, as #1065's live evidence.
   Since #1137 the re-runs the worker asks for itself file flaky tests too: on the head of an In review PR (PBI 233) and on a merge check (#1073).
   When it records such a re-run in `ci_rerun`, the ledger's `claim` stores each re-run check's `firstRuns` in its `first_runs` column,
   which a cell's `POST /rerun-checks` leaves null, since the cell files its own.
   `fileWorkerReruns` in `src/watcher/flaky-reruns.ts` reads the rows for a commit in the repo with first runs and no `flaky_filed_at`.
   Once every re-run check has finished, it sets `flaky_filed_at` and runs `fileFlaky` on the checks that passed, under the route's lock, in the item's repo.
   A first run whose log named no test files nothing and logs one line naming the check and the commit,
   a check that failed again files nothing, and a filing GitHub refuses is logged and not tried again.
   Once `RERUN_DEADLINE_MS` has passed, a check still showing its old failed run counts as finished and not passed, so the others are filed.
   GitHub failing rolls `flaky_filed_at` back and sets `flaky_failed_at`.
   It's logged, and never stops the merge or the send-back.
   Each poll tries such a filing again for 24 hours from its first failure (`retryFailedFilings`), whatever state the item is in by then.
   The poller runs it on an In review PR's head after `headCiFailure`, whether or not the item goes back,
   `mergeCheck` runs it through `onPass` on the merged commit before the PR merges, and a `checks_completed` delivery runs it on the delivered commit.
   The worker and the API pass `githubFlakyTracker` as `flakyTracker` to the poller and the webhook handler.
   The worker prints `WORKER_FLAKY_RERUN_LINE` as it starts, from `src/worker/start-lines/1137.ts`, as #1137's live evidence.
   Since PBI 550 Green does the same when any `dod.md` line names a `ci:` check.
   Green's gate then pushes Green's commit and reads CI on it,
   instead of running `bdd.run`, `commands.test` and `commands.lint` in the cell.
   Since PBI 958 Green's brief then carries `ciGateBriefNote(gateChecks, gateCommands())`, after the Definition of Done:
   it says CI runs those three commands after Green hands over, each as `config.yml` gives it,
   and tells Green to run only the scenarios and unit tests its change touches, not the full suite.
   With no `ci:` check on any line the note is empty and the brief is as before.
   CI still running ends the claim with `ciPending`,
   and the run resumes at green.
   The next claim's green takes `ciWait` in its first attempt,
   which runs no agent and reads CI on the waited commit through `ciAfterWait`, as open-pr does.
   A pass sets a `GateRun` with `ci`, each named check that passed and its URL,
   and Green goes on to its Definition of Done check at that commit.
   A failure fails the attempt with `ciFindings` for Green's commit,
   each failed check's URL and the failing tests the control plane read from its job log,
   so the next attempt's brief names them and links the run.
   The log's tail goes with them only when no check named a failing test,
   so the brief names no scenario that passed.
   Green's budget holds across the claims a CI wait spans.
   An attempt that stops on running CI reports `retryCarry` with `tried`,
   the tries Green spent before it,
   and `findings`,
   the ones that briefed it,
   so the next claim spends only the tries left and its brief still carries those findings.
   The waiting attempt's own try isn't in `tried`,
   since the next claim's first attempt reads that CI as the same try.
   A Green whose CI keeps failing reaches `retries_exhausted` instead of looping.
   `none`, a pass with no run of a check `dod.md` names, or a pass whose checks can't be read runs the gate in the cell,
   and the attempt's message says why.
   `CellDeps.holdClaimOnPendingCi` keeps the wait inside the claim, for PBI 234's scenarios,
   and no cell sets it.
   `cancelled` neither failed nor passed (PBI 423).
   On it the engine reads the run's branch on origin with `git.branchHead`,
   an `ls-remote` that fetches nothing.
   When the branch has moved on from the commit,
   a later push cancelled the run,
   so the wait ends at once,
   whatever the cap,
   and the attempt is reported `stopped` with `supersededBy`,
   which ends the claim and sends the item back to Queued at the same stage.
   It goes to no Green pass and counts against no retry.
   When the branch still points at the commit,
   as when a person cancelled the run,
   the attempt is reported `stopped` with `ciPending`, as for `pending`, and the claim ends without waiting in it (#1040).
   `ciPending.cancelledAt` is the latest `completedAt` of a check `GET ci-checks` names as cancelled,
   or the time CI was read when none says.
   The hour such a run waits is `PENDING_CI_CAP_MS`, whatever the repo's `ci_pending_minutes`,
   counted from the earlier of the wait's `since` and `cancelledAt`.
   Once it has passed, the first read of CI is `blocked` with a question that says the run was cancelled and nothing was pushed after it.
   Under `holdClaimOnPendingCi` the cell still waits in its claim until then.
   A `dod.md` line whose named check was only cancelled on the commit gets no verdict from it and falls back to its command or the judge,
   with a note saying the check was cancelled.
   A `dod.md` line that names a CI check reads the checks by name through `GET /internal/cells/:runId/ci-checks?sha=<sha>` in the same way (PBI 229).
   The PR review reads its PR's title and body through `GET /internal/cells/:runId/pr-text?pr=<n>` at the start of each round,
   which answers the run's own PR only and turns down any other with a 400,
   and the round's brief holds them word for word in a fenced block marked as the PR's text to review.
   A round whose read fails after the client's retries fails its attempt before the reviewer runs,
   and one whose read is still refused for GitHub's rate limit stops its attempt instead, spending no retry (PBI 838).
   Phase 0 requires CI on the target repo.
   Cell tokens keep the permissions in Global Constraints.
   The cell's own repo calls go through `cellRepoHost`,
   which opens PRs and requests reviewers with the token from `/github-token`.
7. **Branches and runs.**
   A run's branch is `factory/pbi-<externalId>-r<runNumber>`.
   These start a new run on a new branch from the base:
   - `criteria_changed`;
   - a re-queue of an Abandoned item whose PR already merged.

   A re-queue of a Failed item whose PR already merged starts no new run:
   the item goes to Accepted on the same run and waits on main (PBI 440).

   The previous PR,
   if still open,
   is closed with a comment that names the kept branch.
8. **Board mirroring.**
   Every committed transition and override is mirrored onto the item's board.
   Since PBI 219 the worker does it from the event's board mirror outbox row,
   not from a hook in the process that made the change.
   - It writes `fieldMap.statusFor[to]` through `setStatus`.
     A null entry leaves the board's status as it is.
     A move to Split writes `splitStatus(fieldMap)` from `src/control/board.ts`,
     which is `statusFor.Split`,
     or nothing when that entry is missing,
     null or empty.
     A parent moves to Split once,
     so its board status is set once and a status the owner sets after stands (PBI 227).
     A move through `taken_off_board`, or any move of an item whose `off_board_from` is set when the row runs, writes no status,
     since a person took the issue off the project and `setStatus` can't find it there:
     the row would fail on each retry and hold up the item's later board rows (PBI 583).
     Such a move passes the item's stored `repo` to `release` and to the waiting comment,
     so they reach the issue without finding it on the board.
   - It calls `claim` on every move into InProgress,
     which is idempotent,
     so a revived item gets its marker back.
     It calls `release` on reaching Done,
     Failed or Abandoned,
     and `linkPr` on `pr_opened`.
   - It closes the item at Done.
   - Whenever an item with an open PR reaches Abandoned,
     through `withdrawn` from any state,
     the PR is closed with a comment that names the kept branch.
     The poller already closes it when it withdraws an item (Task 8),
     so the hook skips a PR that's no longer open.
9. **End-of-stage order.**
   A stage ends with these calls in this order:
   `/stage` with `passed`,
   then every `/upload-url` upload,
   then `/pr` when the stage opened a PR,
   and the `/transition` last.
   The transition is the call that raises the generation,
   so any call after it would get 409.
   A stopped attempt (PBI 140) sends its uploads first and `/stage` with `stopped` last,
   because during a restart that report ends the claim and raises the generation too.
   Its row already exists from its `started` report.
10. **Review triggers.**
    Requested changes count only when a review from an allowlisted login was submitted after `run.reviews_seen_at` and either requests changes or leaves a comment in a thread that is still unresolved.
    The second case covers a review that only comments,
    such as the PR reviewer's,
    whose findings are inline threads.
    A resolved thread asks for nothing.
    A thread the factory's own review opened,
    whose first comment is by the repo's `trusted_bot` as `botKey` names it,
    asks for nothing either,
    whoever replies inside it:
    it belongs to the pr-review stage,
    which checks and resolves it itself.
    The poller passes the repo's `trusted_bot` to `prState`,
    which skips those threads (PBI 130).
    For the same reason a review that requests changes counts only when it has a summary or a comment outside the factory's threads.
    One whose only text is a reply inside a factory thread would hand the address run nothing to read.
    `prState` matches each thread comment to its review by the review's `databaseId` (PBI 130).
    Only a comment in a thread that is unresolved when the poller reads it gives such a review its text.
    So whether a thread sends the item back depends only on whether it is resolved at that moment,
    never on what its comments say:
    a resolved "Not fixed" sends nothing back,
    and an unresolved "Verified,
    fixed." does.
    An approval asks for nothing,
    even with a summary (PBI 258).
    A change request whose reviewer approved the PR after it asks for nothing either,
    and one made after that reviewer's approval still counts.
    An approval clears only its own reviewer's change requests,
    and never a comment in a person's unresolved thread (PBI 490).
    Each `changes_requested` move names its cause in its transition payload's `cause`:
    `{ kind: "thread_comment", threadId, author, body, submittedAt }` for a comment in an unresolved thread,
    `{ kind: "review", author, body, submittedAt }` for a review's summary,
    or `{ kind: "not_mergeable" }` when GitHub reported the PR not mergeable and no newer trusted text waits.
    With several waiting,
    the newest names it.
    `prState` returns it as `lastChangesRequested`,
    and the webhook names the review it was delivered (PBI 258).
    CI failing on the PR's head is a trigger too (PBI 235).
    For each InReview item whose PR has no conflict and no newer trusted text,
    the poller takes the head from `prState`'s `headSha`,
    so the PR isn't read twice, and,
    when `checksOnSha` on it is `failure` and `ciChecksOnSha` names at least one failed check there,
    moves the item to Queued through `changes_requested` with `next_stage = "address"`.
    A failure that names no failed check gives address no detail to work from,
    so the item stays InReview and the failing required check only holds the merge,
    as Task 17's merge describes (PBI 181).
    So does a failure whose every failed check names failing tests that the default branch's head fails too:
    the base is at fault, as the cell finds it (PBI 215, PBI 292).
    The bug item of a standing break is the exception (PBI 618):
    the poller and a `checks_completed` delivery pass `fixesBreak` when `fixesStandingBreak` finds an uncleared `main_break` whose `bug_item_id` is the item,
    and `headCiFailure` then counts a failure main's head shares, since the bug item's PR is meant to make those tests pass.
    Before that, `headCiFailure` re-runs the head's failed checks once through `rerunChecksOnSha`,
    recording the re-run in `ci_rerun` by run and sha, as `POST rerun-checks` does (PBI 233),
    so a commit's checks are re-run once whichever asks.
    It reads the checks again and waits while a re-run check is pending or finished no later than the ask,
    whose time is kept past the old runs' finish so GitHub's old failure never reads as the re-run's.
    The wait ends at `RERUN_DEADLINE_MS`, 30 minutes after the `ci_rerun` row's `requested_at`,
    read on the poll's `clock` (PBI 394).
    Past it, a re-run check still finished no later than the ask is judged at its old failed run,
    and `headCiFailure` names it in the failure's `neverRerun`;
    a re-run check still pending is waited for.
    When the poller moves the item for such a failure,
    it logs the item, the commit and each check in `neverRerun`.
    A check with no finish time is taken as it reads,
    a host that refuses the re-run lets the failure stand,
    and a GitHub 5xx on the ask drops the record so the next poll asks again.
    The cause is `{ kind: "ci_failed", sha, checks: [{ name, url, failingTests }] }`,
    one entry per failed check,
    and the payload's `findings` hold the lines `ciFindings` writes for Green:
    one per failed check,
    saying CI failed on the commit,
    with the check,
    its URL and its failing tests.
    A check that passed or still runs isn't named,
    and CI still running or passed on the head leaves the item in review.
    Only the head as the PR is read counts,
    so a failure on an older commit of the PR never sends the item back.
    An InProgress or NeedsInput item's PR is left to its stage.
    The address run reads CI on the head again itself,
    and with no trusted review text it sends a red head on to Green with those same findings,
    as PBI 292 does for CI failing on what address pushed.
    `src/watcher/ci-head.ts` holds the read and the move,
    which the webhook shares.
    A thread comment counts only once it has stood two minutes.
    A reviewer posts a verdict reply and then resolves the thread,
    and a poll between the two would send the item to address with nothing left to read.
    Past those two minutes,
    any trusted reply on an open thread counts as a new review,
    so a "thanks" left open starts one more address run.
    A thread whose only trusted comments predate the last address claim never fires again,
    so a reviewer who still finds it unfixed has to reply in it or review again.
    Two writes set that column:
    - `POST /pr`,
      when the cell records the PR in the open-pr stage.
      A retried open-pr attempt records it again and keeps the clock.
      The PR is open on GitHub while the factory's own PR review runs and the item is still InProgress,
      so a trusted review left then counts,
      and it sends the item to address on the first poll after the item reaches InReview (PBI 191).
      A `pr_opened` with no `POST /pr` before it starts the clock instead;
    - the claim that starts an address run,
      set to that claim's time.

    A review left while address is running is newer than the claim,
    so the next poll still catches it once the item is back in InReview.
    The webhook compares a changes-requested review's `submitted_at`,
    and only for a review with a non-empty summary.
    Its payload carries no line comments,
    so it can't tell whether a review with no summary holds anything outside the factory's threads,
    and leaves that review to the poll (PBI 130).
    The poll compares the newest such review from `prState`,
    which reads each open thread comment's review time over GraphQL,
    so only the poll catches a review that only comments.
    GitHub's aggregate `reviewDecision` isn't used,
    because it can stay `CHANGES_REQUESTED` after the fix is pushed.

    **Trusted reviewers.**
    The repo is public,
    and "Anyone with read access can review and comment on proposed changes" ([GitHub](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/about-pull-request-reviews)).
    So a review,
    and each review comment,
    counts only when its author's login is the `github_login` of an allowlisted user,
    the same rule item comments follow.
    Trust is per comment,
    because anyone can reply inside a thread a trusted reviewer opened.
    An untrusted review requeues nothing.
    `GET /context` gives an address run `trustedComments`,
    the comments in unresolved threads written by trusted authors or by the App's own bot user,
    with their thread,
    path,
    line and body.
    A thread the factory's own review opened is left out whole,
    a trusted reply inside it included,
    through `withoutFactoryThreads` in `src/adapters/types.ts` (PBI 130).
    A reviewer can also request changes with only a top-level summary.
    A summary can't be resolved,
    so it joins the list while its author's latest review,
    not counting reviews that only comment,
    requests changes,
    as in GitHub's own reviewer state.
    It has the review's id as its thread and no path or line,
    and the same author rule applies to it (issue #28).
    Logins match as GitHub compares them,
    ignoring case,
    through `loginKey` in `src/adapters/types.ts`.
    GraphQL names a bot without the `[bot]` suffix REST adds,
    so the GitHub adapter asks for each author's `__typename` and names a `Bot` author `name[bot]`.
    `botKey` gives the repo's `trusted_bot` the suffix when it was stored without one.
    So a user account with the bot's bare name never matches the bot.
    Whole keys are compared,
    so a login that only starts with a trusted one never matches either (issue #79).
    Nothing marks a summary answered,
    so it comes back in every address round until its reviewer approves or reviews again,
    and the addresser's PR comment answering it doesn't come back with it.
    The address prompt says so:
    a standing summary may already be dealt with,
    so the addresser checks the code before changing anything for it.
    The bot's comments are the addresser's earlier replies.
    They came from a brief that held only trusted text,
    and without them a second round would see a reviewer's follow-up but not the reply it answers.
    The engine gives the addresser that list and nothing else from the PR,
    so an untrusted comment never reaches its brief.
11. **Policy files.**
    The factory hard-codes no quality criteria.
    Spec §6 "Policy files" defines five files:
    `dor.md`,
    `scenarios.md`,
    `pr-review.md`,
    `risk.md` and `dod.md`.
    - **Loading.**
      The factory reads them from the repo's `.factory/` at the run's pinned `config_sha`.
      Readiness has no run yet,
      so it reads the default branch head.
      A read that returns 404 means the file is absent.
      Any other read error throws,
      and the step retries on its next turn.
      A read error never falls back to a default.
    - **Defaults.**
      An absent file falls back to `$FACTORY_POLICY_DIR/<name>.md`,
      except `dod.md`,
      which has no default.
      A `Policy.sha` is the SHA-256 of its raw text,
      whether it came from the repo or a default,
      so a changed default counts as a policy change.
      Both images copy the factory's `policy/` folder to `/app/policy`,
      which is the default value of `FACTORY_POLICY_DIR`.
      A repo file replaces its default whole.
      The worker's poller reads the defaults another way (PBI 261):
      `loadPolicy` takes an optional `DefaultPolicies` reader,
      and the worker passes `mainDefaults` from `src/worker/main-defaults.ts`,
      which reads `policy/<name>.md` with `git cat-file blob` at the checkout's `refs/remotes/origin/main`,
      the commit the cell image loop last fetched.
      The fingerprint and the gate's criteria both come from it,
      read once per poll,
      so an uncommitted edit or a local commit in the checkout never counts,
      and a failed fetch leaves the defaults at the commit last fetched.
      Cells pass no reader and read their image's `/app/policy`.
    - **Criteria.**
      Only `dor.md`,
      `pr-review.md` and `dod.md` have criteria,
      one per top-level `- [ ]` line,
      numbered from 1 in file order.
      The judge answers one JSON line per criterion:
      `{"index","status","reason"}`,
      where `status` is `passed`,
      `failed` or,
      in `dod.md` only,
      `person`.
      `person` means the line can only be met by a person or after merge,
      such as "deployed to staging".
      It goes to the PR checklist unticked and never counts as a fail.
      A missing index fails,
      and when an index appears twice,
      a fail wins.
      `scenarios.md` and `risk.md` are guidance,
      given whole to the agent that uses them.
    - **A judged line asked again (PBI 382).**
      In `dod.md`,
      a judged line,
      one with no `run:` command and no `ci:` check that gave a verdict,
      doesn't fail on the judge's first reply.
      When that reply fails it,
      on a `failed` answer,
      on two answers that disagree,
      on two `failed` answers,
      or on no answer,
      `checkDefinitionOfDone` asks the judge once more about that line alone.
      The second ask lists only that line to judge,
      and quotes every answer the judge gave it the first time,
      one JSON line each with its status and reason.
      `parseAnswers` in `src/policy/policy.ts` keeps those answers beside each verdict.
      The second answer decides the line,
      and it's never asked a third time.
      A line still failed after it fails the stage as before,
      and its reason starts `judged, not run:`,
      then quotes the first answers and the second,
      each as its status and its reason.
      Two failed judged lines are each asked about alone.
      A `run:` line fails on its command,
      and a `ci:` line on its check,
      with no second ask,
      and the judge is never asked about either.
    - **Commands.**
      A criterion holding `` `run: <command>` `` is allowed only in `dod.md`.
      `loadPolicy` rejects it in any other file with `PolicyError`.
      The cell runs `dod.md` commands at the end of green,
      in the checkout,
      as `sh -c command` in `cwd` with `env: { PATH, HOME, CI: "true", FACTORY_PG_BIN, BDD_WORKERS, ...proxy }`,
      where `proxy` is the four proxy variables and `NO_PROXY` in both cases when the cell has them (Run contract 5),
      in a process group of its own,
      stopped once it has run for the repo's `command_timeout_minutes`, 15 by default (PBI 399) and 90 in this repo's own config (PBI 1031), which the worker names as it starts in `worker: the factory's own .factory/config.yml gives each command a cell runs <n> minutes (#1031)`,
      and ended once its shell exits (PBI 503):
      `sh` reads its output for 500 ms more,
      then lets the output go,
      so a server the command left running that holds the output open can't hold the line until its limit,
      and then its line fails with a reason that says the cell stopped it at that limit, in place of `exit <code>`, and isn't run on the base.
      `FACTORY_PG_BIN` is the image's path to the Postgres binaries,
      so `startTestDb` can start a server in the command (PBI 22,
      Global Constraints).
      It is passed only when the image sets it.
      `BDD_WORKERS` is passed only when the image sets it, too,
      so the gates' `npm run bdd` runs in the cell's 2 workers (PBI 559).
      `cell/Dockerfile` sets it to 2,
      so a full `npm run bdd` fits under the cell's 6 GiB memory cap (PBI 519):
      #548 measured a 2,607 MiB peak at 2 workers, and 4 workers were OOM-killed.
      Without the proxy variables a command that needs the network,
      such as `npm ci`,
      fails locally.
      That env carries none of the cell's tokens.
      It isn't a sandbox,
      though:
      the command runs as the cell's own user,
      as `commands.test` does and as the agent does.
      So it has no more reach than the agent that wrote the code already has.
      The `bdd.*` and `commands.*` lines in `config.yml` run the same way,
      through `sh -c` in the checkout,
      so they may use shell syntax such as `VAR=value` and `$(...)`.
      A cell's clone has none of the repo's dependencies,
      so `commands.setup`,
      when set,
      runs once per cell after the base merge and before any stage,
      and a non-zero exit blocks the run with its output.
      This repo's is `npm ci`.
      Without it,
      a cell that resumes past green runs its first gate command with nothing installed.
    - **Package cache (PBI 1076).**
      A repo that sets `commands.setup_cache` starts each cell from a local copy of its package cache.
      `setupCacheKeeper` in `src/worker/setup-cache.ts` keeps one filled cache per such repo,
      and the worker polls it on the board poll's interval as "polling main for package caches".
      Each poll reads each repo's config on `main` through `repoHostCacheSource`.
      A repo whose config can't be read is logged and keeps its last entry, so the other repos go on.
      It fills an empty cache from `main`'s head,
      and refills one when the repo host's compare of the cache's commit and `main`'s head lists a lockfile (`LOCKFILES`) in any folder.
      A poll starts each fill without waiting for it,
      and starts no second fill for a repo while one runs.
      `dockerCacheFill` in `src/scheduler/launcher.ts` runs a fill as `docker run --rm` from the cell image,
      on `factory-cells` under `CELL_CAPS` with the egress variables,
      labelled `factory.cache-fill` rather than `factory.cell`.
      The container clones the repo at the commit, under a 15-minute limit, with a token from `readToken` that can only read contents.
      The token reaches `docker` through its environment rather than its arguments,
      and the clone reads it through a credential helper given with `git -c`, so it never lands in `.git/config`.
      The script unsets `GH_TOKEN`, then runs `commands.setup` under the larger of the repo's `command_timeout_minutes` and 120 minutes,
      and copies `$HOME/<setup_cache>` onto the fresh volume `cacheVolume(repo, sha)`,
      mounted writable at `/factory-cache`.
      The fill's mount sets the `factory.cache-filled` label (`CACHE_FILLED_LABEL`) on the volume as Docker creates it.
      The keeper records the new volume in its store only once the fill exits 0,
      and removes the volume it replaced once no running cell mounts it.
      Each poll lists the volumes with that label (`filledVolumes`).
      A recorded volume that's gone from the host or has no label counts as an empty cache,
      since Docker makes a missing volume empty, with no label, for a cell that mounts it.
      It's filled again, under a new name when `main` is still at the recorded commit, so the fill never lands on that empty volume.
      A list that fails is logged, and the recorded volumes are taken as they are.
      A failed fill keeps the old volume, is logged with the last lines the container printed,
      and is tried again at the next poll.
      The store is the `setup_cache` table (`pgCacheStore`), so a restart keeps each repo's filled cache,
      and a poll removes no volume the table still names.
      A poll lists the cache volumes before it reads the store, so a fill that finishes meanwhile keeps its volume.
      The worker prints `setupCacheLine` as it starts (`src/worker/start-lines/1076.ts`),
      naming the folder the checkout's own config caches, or saying no repo sets one.
      The scheduler asks `cacheVolumeFor(repo)` as it starts a claimed cell,
      and `dockerLauncher.start` mounts a volume it answers read-only at `/factory-cache` and sets `FACTORY_SETUP_CACHE` to that path.
      A lookup that fails starts the cell without a cache.
      In the cell, `startFromCache` in `src/cell/setup-cache.ts` runs just before `commands.setup`.
      It copies the volume into the folder under the cell user's home and logs the copy,
      or logs that the cache is empty or that the copy failed and why,
      and never throws,
      so `commands.setup` runs either way.
      `cell/Dockerfile` makes `/factory-cache` owned by `factory`,
      so a fresh volume is too, and a fill can write to it.
    - **CI checks (PBI 229).**
      A `dod.md` criterion may also hold `` `ci: <check name>` ``,
      which `parseCriteria` reads into `Criterion.ci`,
      and `loadPolicy` rejects it outside `dod.md` with `PolicyError`,
      as it does `run:`.
      `checkDefinitionOfDone` in `src/cell/engine.ts` asks `ciChecks(head)` once,
      only when some line names a check,
      and only when the item has a PR,
      through the cell API's `GET /ci-checks?sha=`.
      A line whose check passed on `head` passes with the reason `CI check "<name>" passed: <url>`,
      and one whose check failed fails with `CI check "<name>" failed: <url>`.
      Neither runs its command.
      Only an exact name on `head` counts.
      A run of the check that failed fails the line even when another run passed,
      and a run still in progress gives no verdict.
      A line whose check gives no verdict,
      because there is no PR,
      CI hasn't reported on `head`,
      or the check is still running,
      is checked as before:
      its command runs,
      or the judge decides it.
      When CI reported on `head` but not under the line's check name,
      the line falls back the same way,
      and the check's findings carry `the CI check "<name>" that Definition of Done line <n> names was missing on <sha>`.
      A missing check fails nothing alone,
      so the engine adds that note to the attempt's `/stage` message,
      and the stage fails only on failed lines.
      This repo's `dod.md` line 1 names its `ci` job.
      Since PBI 807 open-pr asks `ciChecks` with no PR too,
      once it has pushed its head and read CI on it,
      so the head a claim's merge of `main` made is judged by its check rather than by the full suite in the cell.
    - **Green's gate run (PBI 389).**
      When Green's gate passes,
      the engine keeps a `GateRun`:
      the commit,
      `bdd.run`, `commands.test` and `commands.lint`,
      and the report's scenarios passed and failed.
      `checkDefinitionOfDone` takes it as `gate`,
      and uses it only when its commit is `head`.
      `gateCover` reads which parts of a `run:` command the gate covered.
      A command identical to a gate command, after whitespace is collapsed, is covered whole,
      even one holding a `$(...)`.
      Otherwise a command made only of parts joined with `&&` outside quotes is split there,
      and one with a pipe, `||`, `;`, a lone `&`, parentheses or a substitution isn't.
      Nor is one with a part that changes the shell's state for the parts after it,
      such as `cd web`, `export X=1`, `FOO=1`, `source` or `set`,
      since a gate command after it doesn't run as the gate ran it.
      So `cd web && npm test` runs whole.
      A line covered whole passes on the gate's run, with a reason naming Green's gate, the commit and the scenario counts,
      and runs nothing.
      A line covered in part runs the rest joined with `&&`.
      When that passes,
      the reason adds that the rest exited 0,
      and when it fails the reason starts `exit <code>` as before,
      and the base re-run of PBI 215 runs only the rest.
      When a part the gate didn't run comes before one it did,
      the check records each file and folder in the checkout outside `.git`, ignored ones included,
      with its size, inode and change times, before and after the rest runs (`fileStamps`),
      so a rebuild inside an existing ignored `dist/` shows as a change, which `git status` can't show.
      When the rest created, removed or rewrote a file, or either record can't be read,
      it runs the line whole as before,
      since a build in `npm run build && npm test` changes what the gate's `npm test` read.
      `tsc --noEmit` writes nothing, so this repo's line 1 still runs only the typecheck.
      A line with no covered part runs whole.
      The gate run lasts only for the claim,
      so a later claim's checks run every line.
      `gateNote` adds a `## Green's gate` section to every self-review round's brief.
      It says the full suite passed in Green's gate at the commit, with `bdd.run` and the counts,
      and says not to run the full suite.
      It names `bdd.run` with `--tags "<item tag> and @ac-1"` added for a single scenario,
      and allows single test files.
      A fix commit gets line 1 once in open-pr's check,
      and CI runs the suite again on the PR's head.
      A `GateRun` CI ran (PBI 550) has `ci`, each check `dod.md` names that passed on Green's pushed commit, with its run's URL,
      and 0 scenarios passed and failed, since the cell read no report.
      `checkDefinitionOfDone` then gets `ciChecks` at Green too,
      as the commit is pushed and CI has judged it,
      so a `ci:` line takes its check's verdict.
      A `run:` line the gate covers passes with a reason naming the check and its URL,
      and `gateNote` says the full suite passed in CI.
      A passed green attempt's `/stage` report carries `gate`, from `gateLines`:
      `bdd.run`, `commands.test` and `commands.lint`, each `passed` with its command and a reason that says where it ran,
      in the cell at the commit, or in CI with the check's name and URL.
      The attempt's message says Green's gate ran in CI, with the same checks, for Floor.
    - **Where the full suite passed, after a hand-back (PBI 680).**
      Green's passed `/stage` report carries its `GateRun` as `gateRun`.
      The cell API checks its shape (`gateRunOf`), keeps it only on a passed report,
      and stores it in `stage_run.gate_run` (migration 030).
      `/context` hands back every stored one as `gateRuns`, oldest first.
      A self-review stage with no gate run in its own claim builds its note once, as the stage starts.
      `suitePassedAt` takes the last of `ctx.gateRuns` at `HEAD`.
      With none, it takes the first `dod.md` `ci:` line whose check passed on `HEAD`,
      read through `/ci-checks` and judged as `ciVerdict` judges it,
      so a failed, pending or cancelled run stands in for nothing.
      CI isn't read when an earlier gate run covers `HEAD`, or when `dod.md` names no check,
      and a failed read counts as no check.
      `handBackNote` writes a `## The full suite` section that names the gate run, with its command and counts,
      or the check, with its `dod.md` line and URL.
      A gate run CI ran (PBI 550) keeps its `ci` checks, so the section names each with its URL instead of the counts.
      With neither, it says the Definition of Done check will run the full suite.
      Every version says not to run the full suite, and allows single scenarios and single test files.
      A claim whose own gate passed keeps `gateNote` unchanged.
      The earlier gate run isn't the `gate` of `checkDefinitionOfDone`,
      so that claim's checks still run every line.
    - **Base failures (PBI 215).**
      A `run:` line that fails is run again,
      before the failure counts against the item,
      on the run's base commit,
      `origin/<base>` as the claim's merge fetched it.
      `runOnBase` in `src/cell/base-run.ts` runs it in a temporary `git worktree` at that commit,
      after `commands.setup` when set,
      through the same `sh`,
      then removes the worktree,
      so the item's checkout and branch stay as they were.
      It makes no agent call,
      runs only after a line failed,
      and runs each command at most once per cell.
      `failingTests` in `src/core/failing-tests.ts` reads the failing tests' names from the whole output (PBI 321).
      It is the factory's one such reader:
      the GitHub repo host reads a failed check's log with it for the cell's CI finding,
      the base-failure check reads a command's output with it,
      and the scheduler reads a red main's check log with it for the bug item,
      so the same log names the same tests whoever reads it.
      It names TAP's `not ok` lines,
      leaving out TODO and SKIP and a failing suite whose own test failed,
      the tests under node's spec reporter's `✖ failing tests:` list and,
      from cucumber-js 13.3.0,
      the `<name>` of each `N) <name> # <path>:<line>` entry under its "Failed scenarios:", "Ambiguous scenarios:", "Undefined scenarios:" and "Pending scenarios:" blocks,
      skipping the indented step and error lines under each,
      up to the first line that isn't indented, such as the `N scenarios (...)` summary.
      Each cucumber run ends with that summary,
      and a scenario that runs cucumber inside it prints the inner run's blocks and summary before the outer run's,
      so only the scenarios listed after the last summary but one,
      the outer run's, are named (PBI 567).
      A log with one cucumber run names all it lists, as before.
      When the log ends partway through a run, before its summary prints,
      that unfinished run counts as the last and its listed scenarios are named.
      When GitHub cut the job off, its log holding `##[error]The operation was canceled.`
      or the line saying the job exceeded the maximum execution time,
      and no scenario is listed after the last summary,
      that summary may be a nested run's printed before the outer run ended,
      so no cucumber scenario is named rather than the nested run's.
      It drops GitHub's timestamps and the reporters' colours first.
      A failed `run:` line's reason names the tests on a line of its own before the output,
      `exit N. Failing tests: "a", "b".`,
      so Green's retry brief says which tests failed.
      When every test that failed on the item's branch also fails on the base,
      and at least one was named,
      the base is at fault.
      The verdicts are stored as usual,
      then the check throws `BaseFails`,
      a kind of block,
      so green,
      address or open-pr don't retry.
      The item moves to NeedsInput with one question that says the base fails in the cell and names the base commit,
      each such line and its tests,
      and that the item isn't at fault.
      The question carries `baseFailure: { sha, tests, base }`,
      with `base` the run's base branch,
      which the poller watches for green CI (PBI 260).
      Before the transition,
      `finish` calls `pushWorkInProgress`,
      which commits what the attempt left,
      checks the lease with `api.lease()`,
      and pushes,
      so work Green committed but hadn't pushed is on the branch the next cell clones.
      A lease check that throws pushes nothing,
      and a commit that changed a locked feature file isn't pushed,
      as in the stop's wrap-up.
      `pushWorkInProgress` reports whether the push went through,
      and the question says the work is pushed and the stage runs again on it only then.
      Otherwise it says the branch holds only what was pushed before.
      The attempt still ends and the item still moves to NeedsInput either way.
      A failure the base doesn't share,
      a test that fails only on the branch,
      or output that names no test,
      counts against the item as before,
      with retries.
      So does a base run that throws,
      such as a missing `origin/<base>` or a worktree that can't be added:
      the engine logs the error and treats the base as sharing no failing test,
      so the cell carries on instead of ending.
      A run whose `ctx.fixesBreak` is true runs nothing on the base (PBI 564):
      `onRunFailed` returns at once,
      so a failed `run:` line counts against the item and the stage retries.
      Its item is the bug item of a break that still stands on main,
      and the base fails those tests because main is red,
      so making them pass is the item's job.
    - **CI failures go back to Green (PBI 292).**
      `src/cell/ci-failure.ts` holds the pieces.
      When CI fails on a head open-pr,
      address or pr-review's fix pushed,
      `ciFailed` reads `GET /ci-checks` on it into a `CiFailure`,
      `{ sha, checks: { name, url, failingTests }[] }`,
      with only the failed checks,
      and `ciFindings` gives Green one finding per check,
      naming the commit,
      the check,
      its URL and its failing tests,
      or saying CI named none.
      When every failed check names failing tests,
      the cell first reads `GET /ci-checks?sha=<base>&on=base` on `origin/<base>`,
      and `sharedCiLines` blames the base when the base's failed checks fail each of those tests:
      the stage throws `BaseFails` with the checks as lines,
      so `baseQuestion` names each check with its URL,
      and Green never runs.
      A run whose `ctx.fixesBreak` is true reads no CI on the base (PBI 564),
      so its CI failure goes back to Green as its own,
      counted against Green's retries.
      Since #545 address passes an attempt only when the addresser's call succeeded
      and the last line of its last message is `ADDRESS DONE` (`addressEnd` in `src/cell/address-end.ts`).
      Any other end fails the attempt before its push,
      with a finding that gives the agent's last message and its denied tool calls.
      `foldMessages` reads `permission_denials` into `deniedTools` and the last assistant text into `lastMessage`,
      and `ask` gathers the denials of each call it makes, leaving out the background test runs the cell took.
      A background test run the cell refused, as one the command itself also sends to the background with `&` or `nohup`,
      ran nowhere, so it stays on the record as a denial.
      The attempt's report carries `finished`, `deniedTools` and, when it failed, `failureReason`.
      An attempt stopped at its time limit never gets its call's result,
      so it reports `finished: false` and the denials its call streamed before it stopped,
      which `TimedOut` carries out of `ask`, with the time limit as its `failureReason`.
      Address takes its head when it starts and keeps it as `judgedFrom`, the tip it last pushed (not the engine-wide `pushedTip`).
      Whether the addresser changed what CI ran on is judged against `judgedFrom`, not against the attempt's own start,
      and each push moves `judgedFrom` to the head it pushed.
      An unfinished attempt's commits aren't pushed,
      so a later attempt that adds nothing still pushes them,
      and they count as the addresser's fix (#545).
      When CI fails on a fix the addresser committed, in this attempt or an earlier unfinished one,
      address retries with the findings,
      as before.
      When the addresser committed nothing,
      as when it only replied,
      address has no agent work left to change the head,
      so it doesn't retry on it:
      it posts its replies,
      ends its attempt as failed,
      and returns the findings,
      so the run goes back to Green.
      The cell keeps each head CI failed on,
      and `readCi` never reads CI on one again.
      Green's next attempt is reported to `/stage` with `ciFailure`.
      A Green pass whose head is still the failed commit after its agent call throws a block with `ciQuestion`,
      which names each failed check with its URL and failing tests,
      each commit CI failed on,
      how many times Green tried and that the last attempt left the commit unchanged,
      and the notes the cell made about re-running that commit's checks (PBI 420),
      so the item moves to NeedsInput instead of Failed.
      Green running out of retries still fails the item,
      as PBI 128 has it.
      An address retry whose head is one CI already failed on goes back to Green without reading CI again.
      When open-pr, address or pr-review finds a CI failure that is the item's own,
      not one the base shares,
      its failed attempt is reported to `/stage` with that `ciFailure` too,
      so the head is on the run even when the claim ends at the stage boundary before Green starts,
      as on a restart, a drain or a lost lease (PBI 315).
      The cell starts with the heads in `ctx.failedCiHeads` already kept,
      so a head CI failed on in an earlier claim of the run counts as failed in this one too (PBI 315).
      Before open-pr opens its attempt,
      a head that is one of them goes back to Green with its failed checks,
      so the claim reads no CI on it and charges no attempt for it.
      Green's pass is then reported with that `ciFailure`,
      and one that leaves the head unchanged asks `ciQuestion` again.
      Any new commit,
      Green's fix,
      a person's push while the item waited or the claim's merge of a newer base,
      is a head CI hasn't failed on,
      so CI is read on it and a failure there is charged as usual.
      A claim that starts at green on one of those heads,
      with no owner's answer since its failure was recorded, as after the stall check fails a Green attempt that was fixing CI or after sign-off,
      sends Green back to fix that head's failure from its first attempt:
      the brief names the failed checks as well as the carry's findings, naming a failure the carry names already once,
      and Green leaving the head unchanged asks `ciQuestion` (#1292).
      `/context` marks a head `answeredSince` when an owner's answer came after the head's first record,
      and the claim skips that head's failure then, unless green's retry carries a CI finding for that head.
      It marks a head `green` when a green row names it, since Green's `started` report names the failure it fixes.
      The question counts the earlier claims' `green` heads first, then this claim's failures,
      with the commit asked about last, so a claim that read no CI failure itself asks instead of crashing,
      and a failure only address was sent to fix isn't counted as Green's try (#1292).
      Each attempt's `started` report names the findings its brief holds, `briefedFindings`,
      which the cell API stores on `stage_run.briefed_findings` (`briefedFindingsOf` in `src/control/cell-api.ts`).
      It keeps at most 50, each whole up to 40,000 characters (`BRIEFED_FINDING_CHARS`, the size `CI_LOGS_CHARS` keeps a CI log finding under),
      and leaves out a longer one rather than cut it,
      since a cut CI log finding would lose its last lines, which name the error, and leave a fence open, so the rest of the retry's brief would read as CI output.
      A `briefedFindings` that isn't a list of strings gets a 400 and `/stage` stores nothing.
      Only a `started` report's list is stored, and a list with none kept stores null.
      That holds at every stage: Open PR's include the body's findings,
      Address's the failed Definition of Done lines still owed,
      and Self-review's and PR review's the note carried to them.
      The stall check's carry is the stall's message, then those findings, without an earlier stall's message,
      so a retry after a stall, in any claim and at any stage the run resumes at, keeps them (#1292).
    - **A red CI's failed checks are re-run once before it is charged (PBI 233).**
      `src/cell/ci-rerun.ts` holds the sentences.
      When `readCi` reads `failure` on a head,
      it reads `GET /ci-checks` on it.
      `/checks` answers `failure` as soon as one check fails,
      while others may still run,
      and GitHub won't re-run a job until its workflow run has finished,
      so while any check on the commit reads `pending` the cell keeps reading `/ci-checks` under the same pending-CI cap,
      and reads the failed set only once none does.
      A commit that turns out not to have failed after that wait goes on as it reads.
      It then takes the checks that failed with `failedNames`,
      and asks `POST /rerun-checks` to re-run only those,
      then waits on `GET /checks` again,
      with a fresh pending-CI cap,
      as for any push.
      Since #974 that wait is one read unless the cell holds its claim on pending CI:
      a re-run still running there ends the claim with `ciPending.rerun`, as PBI 515's entry says.
      GitHub may still report the old failed run right after the re-run is asked for,
      above all for a check another app re-runs through `/rerequest`,
      so the factory notes each failed check's URL and `completedAt` first and reads CI as pending,
      under that same cap,
      until `/ci-checks` shows every re-run check's new run and that run has finished:
      while any re-run check reads `pending`,
      CI still reads as pending,
      since `/checks` answers `failure` as soon as one check fails again.
      A re-run check shows its new run when it reads at a new URL,
      or when it has finished and its `completedAt` is later than its old run's.
      A check another app re-requests may finish again under the same run and URL,
      so only the later finish tells it apart.
      The GitHub repo host fills `CiCheck.completedAt` from a finished check run's `completed_at`.
      A check with neither a URL nor a `completedAt`,
      or a `/ci-checks` that can't be read,
      is taken as it reads.
      A re-run check `/ci-checks` doesn't list at all counts as still running too (#1053):
      right after the ask, GitHub may list neither its old run nor its new one,
      and `GET /checks` then answers `none`, or `success` on the other checks.
      A `/ci-checks` that answers `null`, as the GitHub repo host does when the commit lists no check run,
      lists no re-run check either, so it counts as still running, apart from one that can't be read.
      So the wait on a re-run asks whether it still runs whatever `/checks` answered, not only on `failure`,
      the claim ends through `ci_pending`,
      Green's gate doesn't run in the cell on that read,
      and `rerunNotes` says such a check's re-run hadn't finished, never that it passed.
      A Green attempt that goes on from that wait, runs no agent and finds the re-run failed again
      takes the CI failure's findings as its message.
      A pass on the re-run counts as green,
      so the stage goes on as if CI had passed the first time.
      A re-run that fails again is charged as before,
      and `ciFailed` reads `/ci-checks` after the re-run,
      so only the checks that failed again go back to Green,
      each with the URL of its re-run.
      Either way the cell reads `/ci-checks` once more and adds one `rerunNotes` sentence per re-run check to the open attempt's message,
      saying it failed on the short commit,
      the factory re-ran it once,
      and it passed or failed again on the re-run,
      or,
      when `/ci-checks` still reads the check as `pending`,
      that its re-run hadn't finished when CI was read.
      When `/rerun-checks` is refused,
      the red CI is charged as it stands,
      and `refusedNotes` adds a sentence per check saying the factory couldn't re-run it,
      and why,
      taking each check's own reason from the cell API's 400 (PBI 420).
      When it answers that some checks were re-run and others refused,
      `refusedNotes` adds a sentence for each refused check with its own reason,
      and the cell waits for and notes only the checks that were re-run.
      The cell keeps each head it re-ran on and re-runs a commit's checks once at most.
      The control plane also records each re-run in `ci_rerun` and refuses a second one for the same run and sha,
      so a cell that resumes the run after a restart or a lost lease can't re-run a commit's checks twice.
      The client sends `/rerun-checks` once,
      without retries,
      so a retry can't start a second re-run.
      A cell API without `rerunFailedChecks` or `ciChecks` charges a red CI at once,
      as before.
    - **Fresh DoD.**
      Self-review and address can push code after green,
      and CI may not run a `run:` line such as `run: npm run e2e`.
      So each `dod.md` verdict records the commit it was checked at,
      in `policy_result.checked_sha`.
      Open-pr,
      and address before it posts `pr_opened`,
      check `dod.md` again whenever `git.head()` differs from `ctx.dodCheckedSha`,
      or the verdicts at that commit hold a failed line,
      so a retry that leaves HEAD where it was still gets checked.
      A failed line found there sends open-pr back to green,
      counted against green's retries,
      and counts as a failed address attempt.
      The PR checklist names the commit its verdicts were checked at.
    - **Results.**
      Every result is stored in `policy_result`,
      with `source` set to `repo` or `default`.
      The control plane writes readiness rows itself,
      and the cell sends its rows through `POST /policy-results` (Task 12).
    - **Re-gating.**
      `readinessSha(texts)` (Task 9) is the SHA-256 over every file the readiness check reads:
      the five policy files and `.factory/config.yml`.
      Each file contributes its raw text as read,
      or the default's text when the repo has none,
      prefixed with its length in UTF-8 bytes and a colon,
      so no text can slide across into the next file.
      A missing `dod.md` or `config.yml` contributes `-;`,
      which no length prefix starts with,
      so it never matches a file holding the word `absent` (PBI 21).
      Raw text means a file that fails to load,
      such as a `pr-review.md` with a `run:` line,
      still counts,
      and fixing it changes the hash.
      `item.readiness_policy_sha` records the value from the item's last check.
      The factory's own readiness logic follows the six files,
      length-prefixed the same way:
      the judge's prompt,
      which is `judgePrompt`'s words around an empty item and a `dor.md` with no text and one empty criterion,
      so the per-criterion line counts too,
      `READINESS_VERSION` from `src/policy/policy.ts`,
      and the split prompt,
      which is `splitPrompt`'s words around an empty item with one empty criterion and `TEMPLATE_DOR`,
      the same stand-in `dor.md` with no text and one empty criterion (PBI 159,
      PBI 202).
      Raise that version by one with any change to the engine rules (PBI 149).
      When the sha changes,
      because a team fixed any of those files,
      a change to a default merged to `main` and fetched by the worker (PBI 261),
      or a deploy changed the judge's prompt or the split prompt or raised the version,
      the poller re-runs the gate on the item.
      An item in a repo the factory doesn't know gets a sha over the logic alone,
      so a logic change re-checks it too.
    - **Engine rules.**
      The rules no policy file can weaken are the list under "What stays in the engine" in spec §6.
      They live in code and prompts that the factory owns.
12. **Network retries (PBI 259).**
    `withRetries` in `src/cell/retry.ts` tries a call again after 10,
    20,
    40 and 80 seconds (`RETRY_WAITS_MS`) while the failure is transient,
    then throws `NetworkError`,
    whose message is `<call> failed on a network or GitHub error after <n> tries: <last error>`.
    Any other failure is thrown at once.
    - **A failing read of CI (#1150).**
      In `waitForChecks`, a `NetworkError` from `api.checks` on a first wait,
      the read of CI on a commit a stage pushed,
      counts as CI still running,
      whatever its last try got: a 5xx or no answer.
      The wait for the other checks before a re-run (`rerunOnce`) passes the stage's first wait as `failing`,
      so a read that fails there ends the claim under the same cap.
      Before the cap it throws `CiRunning` with `failedRead`,
      the `NetworkError`'s message,
      so the attempt ends `stopped` with `ciPending`,
      charging nothing,
      and its message, sent ahead of the attempt's notes, names the call, the commit and the last answer.
      The failed read is the cap's last read,
      so past the cap `pendingCiQuestion` gets `failedRead`,
      reads no `pendingChecks`,
      and its question says the last read of CI on the commit failed with that answer.
      Its `PendingCi` carries `readFailed`,
      so the claim's exit reports the attempt `stopped`, not `failed`, with `questionFollows`,
      before it sends `blocked`.
      `POST /stage` then keeps the claim for the question, under a restart or a red main too,
      and `GET /context` gives no `resume` to a claim it hands a CI wait.
      A 400, a 409, a rate-limit refusal (#1167),
      and a `NetworkError` from any other call go on as before.
    - **Cell API calls.**
      `httpCellApi` retries every call on a 5xx answer or a fetch that rejects,
      which covers a refused or reset connection and a try with no answer within `CALL_TIMEOUT_MS`,
      90 seconds.
      Each try sends the same request.
      #806: every 4xx answer goes to the shared rejected-report handler,
      `rejectedReport(route, status, text)`.
      A 409 is `LeaseLost` at once.
      Any other 4xx is `Rejected` at once,
      with its `route` as `POST /stage`,
      its `status`,
      and its `why`,
      the answer's `error`,
      or its text when it names none.
      The client logs each `Rejected` as one line naming the route,
      the run's id,
      the status and the quoted reason.
      `api-client.test.ts` answers each report method,
      `stage`,
      `transition`,
      `policyResults`,
      `pr`,
      `release`,
      `moveSop` and `upload`,
      with a 4xx,
      so a method that handles one on its own fails a test.
      It also compares the client's methods,
      less the reads it names,
      with that list,
      so a new method with no 4xx test fails too.
      #784, #806: the engine sends each report through `rejecting`,
      which turns a `Rejected` into `ReportRejected`,
      naming the report:
      `<stage> attempt <n>'s <status> report`,
      or its `ci_pending` or `gate-run` report when it carries `ciPending` or `gateRun`,
      the Definition of Done or PR review verdicts report,
      the `<event>` transition,
      its report of the PR,
      the release of its claim,
      or an attempt's `transcript` or `report` upload.
      An upload turned down before a stopped or `endsClaim` report is logged,
      and the report still goes out.
      The claim's exit reports the attempt `failed`,
      best effort:
      a turned-down `/stage` report's own attempt with no `retryCarry`,
      `ciPending` or other part of what was turned down,
      or else the attempt still open.
      It then sends `blocked` with a `needs_input` question naming the report,
      the status and the quoted `why`.
      The outcome is `waiting`,
      the item is NeedsInput at once,
      and the cell doesn't crash.
      A turned-down block is never sent again.
      When the block,
      or the failed report after another report,
      is turned down too,
      the claim ends with `ClaimUnreported`,
      which `fail` prints as one line with no stack trace before it exits 1.
      `resumeOnImageSop` blocks the item the same way when `/sop-move` is `Rejected`.
      The blob `PUT` of an upload isn't a cell API call and isn't retried.
      `lease({ once: true })` tries once:
      the engine's renewal loop uses it,
      so its tolerance of 3 failed renewals stays 3 minutes.
      The lease check before a push or a transition retries like any call.
    - **git.**
      `shellGit` runs `push` and `fetch` with a 10-minute limit (`REMOTE_TIMEOUT_MS`) and retries them when `gitNetworkFault` holds:
      the command was killed by its limit,
      or its stderr shows a host that can't be resolved or reached,
      a reset,
      refused or timed-out connection,
      an early EOF,
      or a 5xx from GitHub or a proxy.
      A rejected push,
      a 4xx and a missing ref aren't retried.
      A base merge that throws,
      a fetch out of retries included,
      opens an attempt of the run's `nextStage` before `finish` ends it failed,
      so the attempt's message says why.
      The one exception is a fenced cell:
      when `fence.signal` has aborted,
      the merge's catch opens no attempt and rethrows `fence.signal.reason`,
      such as `RenewalFailed`,
      so `finish` acts on the fence and makes no further control-plane calls.
      The clone in `src/cell/main.ts` isn't retried.
    - **A process that ends before its claim exits 1 (#1347).**
      `src/cell/main.ts` starts `watchClaim` from `src/cell/exit.ts` before the claim,
      and the engine tells it each stage it begins an attempt of through `CellDeps.onStage`.
      Node emits `beforeExit` once nothing keeps the process running, and never after `process.exit`,
      so a claim that settles calls `ended()` first and `finish` or `fail` exits as before.
      A claim still unsettled at `beforeExit` gets one line on stderr saying the claim hadn't ended at its stage, or before any stage,
      then `stopLeftovers` and exit 1.
      The worker prints `CLAIM_UNENDED_LINE` as it starts, from `src/worker/start-lines/1347.ts`.
    - **A failed push ends the claim (PBI 634).**
      The engine's `push` wraps a failure of `git.push` in `PushFailed`,
      whose message is the push's own error's:
      a rejected or declined push,
      or a `NetworkError` once its retries are spent.
      A lease check before a retry that throws,
      and a fence that fired,
      are rethrown as they are.
      `finish` reports the open attempt `failed` with `endsClaim: true`,
      best effort,
      then rethrows the push's error,
      so the cell still exits 1.
      The cell API's `/stage` route takes a `failed` report with `endsClaim: true` as the claim's end:
      unless an operator's `stop_run` is set on the item,
      it closes any other started attempt and sends the item from InProgress to Queued through `attempt_failed`,
      whose payload is `{ stageId, attempt, status: "failed", message }`,
      the message as stored.
      The run's `next_stage` is left as it is,
      so the next claim runs the stage again.
      `PUSH_FAILURES_TO_FAIL` in `src/control/cell-api.ts` is 3, and bounds a push GitHub declines every time:
      when the run's latest claims ended through `attempt_failed` at the same stage,
      and this report makes `PUSH_FAILURES_TO_FAIL` of them in a row,
      the item goes from InProgress to Failed through `retries_exhausted` instead,
      whose payload is `{ stageId, attempt, pushFailures, attempts, question }`,
      `attempts` being the run's stage attempts
      and `question` naming the stage with the stored message after it.
      Any other end of a claim from InProgress,
      one at another stage,
      or one by another run breaks the row.
      A report that never reaches the cell API leaves the claim to the expiry sweep, as before.
    - **One shared push step (#713).**
      Every push the cell makes goes through `pushBranch` in `src/cell/push.ts`:
      the engine's `push` and `pushWorkInProgress` both call it,
      and `Git.push` builds its command line from that file's `pushArgs`.
      It pushes HEAD once, without force.
      When git prints `! [rejected] ... (non-fast-forward)` or `(fetch first)`,
      it fetches the run's branch with `fetchBase`,
      asks `mergesCleanly` whether the branch's commits on GitHub merge into HEAD,
      and only then merges them with `mergeAt` and pushes once more.
      A clash merges nothing,
      so the checkout holds no merge in progress and stays at its commit,
      and pushes nothing more.
      A second rejection ends the step too, so it never pushes a third time.
      Each of those ends, and a rejection of another kind such as a repository rule's `! [remote rejected]`,
      throws `PushFailure`,
      whose message names the branch, the local commit and the remote commit when known,
      and holds the `remote:` lines GitHub sent, the rule it names first and its help links last.
      Its `cause` is git's own error.
      The engine wraps it in `PushFailed` as any failed push (#634),
      and the claim ends with the attempt's failed report.
      A failure GitHub didn't answer, such as a `NetworkError` or a fence that fired, is rethrown as it is.
      Before the second push it runs the fence's `beforeRetry`, the engine's lease check.
      `knownTip` is the engine's pushed tip:
      before its first push the step reads the branch's head on GitHub with `branchHead`,
      and fetches the branch when that isn't `knownTip`.
      When the branch no longer holds it, or is gone, someone removed that commit,
      so the step merges and pushes nothing and its `PushFailure` has `dropped` set.
      A push alone would put the commit back,
      since GitHub takes one onto a branch reset to an older commit as a fast-forward.
      It asks the same of the commit it fetches after a rejection.
      `onTaken` hands the engine a remote commit once it's merged in, which becomes the pushed tip.
      Such a commit can change a lockfile,
      so the engine runs `commands.setup` again before the claim's next attempt or check, through `freshSetup`,
      and a setup that fails blocks the run.
      The step returns the commit the branch on GitHub then points at, HEAD or the merge,
      which the engine keeps as the pushed tip (#614).
      A commit the step took in may edit a locked feature file,
      so the engine's `push` then restores the file to the lock commit in a commit of its own and pushes that too.
      Open PR pushes again after its Definition of Done check.
      When that push returns another commit than the one checked,
      because someone pushed to the branch meanwhile,
      it reads CI and checks the Definition of Done again at the new commit before the PR opens,
      at most `OPEN_PR_RECHECKS` (2) times in an attempt.
      A branch that moves once more fails the attempt as a failed push, and no PR opens.
      `CellDeps.onPush` is told each `push` and `integrate` event,
      and `CellDeps.pushIntegration: false` turns the integration off, as the replay of #680 and #634's and #259's scenarios do.
      The push-path guard, `src/cell/push-path.test.ts`, reads every file under `STAGE_AND_CELL_CODE` but the tests and its own reader `src/cell/push-path.ts`.
      Those folders are `src/cell` and the shared ones the cell runs code from:
      `src/agent`, `src/bdd`, `src/config`, `src/core`, `src/gate`, `src/policy` and `src/risk`.
      Comments blanked, it fails on any line outside `src/cell/push.ts` that runs `git push`,
      calls a git helper's `push` or `pushRef`,
      or calls GitHub's API to create or move a ref or to write a commit to a branch.
    - **A self-review retry reuses a passed review (#713).**
      Once the self-reviewer answers APPROVED,
      the attempt records `passedReview` `{ attempt, sha, scenarioNotes, ref?, tip? }` on its reports,
      `sha` being HEAD before the push and `tip` the pushed tip when the push failed.
      A retry whose branch no longer holds `tip` reviews again, and an attempt whose push failure is `dropped` keeps no review.
      Each claim clones the branch from GitHub into a new checkout,
      so when the push fails the attempt keeps `sha` on GitHub first,
      through `keepReviewed` in `src/cell/push.ts`:
      it pushes `sha`, without force, to the side ref `refs/factory/<branch>/self-review-<attempt>`,
      and `ref` names it.
      It keeps nothing when the cell refused the push for rewriting the branch's history (PBI 741),
      when the push step's integration clashed, which `PushFailure.clash` says,
      or when the cell was fenced off.
      After a second rejection or a repository rule's, it keeps `sha`,
      and the retry asks in its fresh clone whether `sha` merges.
      A side ref it can't push drops `passedReview` from the report, so the retry reviews again.
      The cell API keeps it in `stage_run.passed_review`,
      added by `db/migrations/035_stage_run_passed_review.sql`,
      on a failed self-review report only,
      and drops a `ref` outside `refs/factory/`.
      The next claim's context carries it as `passedReview` while that failed attempt is the run's last self-review attempt
      and no attempt of another stage started after it.
      A later attempt that was stopped before it reported anything leaves none on purpose:
      it may have pushed work in progress that the review never saw.
      Only a claim that starts at self-review reuses it, and only once,
      so a self-review after a return to Green reviews Green's new commits.
      The retry's self-review fetches `ref` into its fresh clone.
      When the ref still points at `sha`, the checkout holds no work of its own,
      neither uncommitted nor as commits beyond the branch head the claim cloned, such as a merge of the base,
      and `sha` merges cleanly into HEAD,
      it merges `sha` in.
      That is a fast-forward when the branch on GitHub didn't move,
      else a merge with the branch's new commits, as the shared push step's integration makes.
      Otherwise it reviews again.
      Before the push it restores any locked feature file that a commit in the clone edited,
      in a commit of its own, as a fresh review's pass does.
      After the retry's push, `commands.setup` runs again when taking `sha` in or the push moved HEAD,
      since either can change a lockfile, and a failure blocks the run.
      A self-review attempt that so holds the reviewed work asks the self-reviewer nothing:
      it takes the recorded scenario notes,
      pushes through the shared push step,
      and passes with the reused `passedReview` on its report.
      It logs `self-review attempt N reuses attempt M's passed review at SHA, so it asks the self-reviewer nothing and pushes again`.
      The worker prints `PUSH_STEP_LINE` from `src/cell/push.ts` once as it starts (`src/worker/start-lines/713.ts`), as #713's live evidence.
    - **The lease fence.**
      `withRetries` takes a `RetryFence`,
      `{ signal?, beforeRetry? }`.
      An aborted `signal` ends the loop with its reason,
      before a try,
      during the wait or mid-try,
      where `shellGit` passes it to `execFile` so the git child is killed.
      `beforeRetry` runs before every try after the first,
      and its throw ends the loop.
      The engine keeps a `fence` `AbortController` apart from the stop's,
      aborted only when the renewal loop gets `LeaseLost` or gives up after 3 failed renewals,
      never by a stop,
      because a stopped cell still pushes its work in progress.
      Every `push` and the base merge's `fetch` take `fence.signal`,
      so a cell fenced off while it waits to retry pushes nothing more,
      since another cell may own the branch by then.
      A stage's push passes the engine's lease `guard` as `beforeRetry`,
      and the push of work in progress passes `api.lease()`,
      so a lease check is one command before every push try,
      retries included.
    - **The cell API.**
      A route that throws Octokit's error for GitHub answering 5xx,
      or for a request to GitHub that got no answer (status 500,
      or an `AbortError`),
      answers 503 with `{ error: "GitHub failed: <message>" }`,
      through `githubFailed` in `src/adapters/github/errors.ts`.
      A GitHub 4xx and the cell API's own faults still answer 500.
    - **The GitHub time limit.**
      Every Octokit client the factory builds for GitHub comes from `src/adapters/github/rate-limit.ts` (#1168) and sends through `timedFetch` from `src/adapters/github/timed.ts`,
      whose `fetch` aborts a request after `GITHUB_REQUEST_TIMEOUT_MS`,
      30 seconds.
      The limit covers the body as well as the headers (PBI 334).
      `timedFetch` reads the whole body before it answers,
      because Octokit swallows a failed body read and answers `""`.
      So a body that stalls past the limit,
      or is cut off partway,
      fails as GitHub failing,
      even behind a 404,
      rather than reading as an empty answer.
      `diffLines` also fails as GitHub failing on a compare that comes without its `files` list,
      so it never answers `[]` for a diff that didn't arrive.
      A 404 on that compare,
      as GitHub answers for a commit it doesn't have,
      fails with a message that names the commit and says GitHub doesn't have it (PBI 727).
      That covers the Apps that the cell API,
      the control plane (`src/main.ts`) and the worker (`src/worker/main.ts`) build,
      so every installation client they make,
      and with it `githubRepoHost` and the board client on an org board;
      `githubBacklog`'s board client on the project token;
      and `cellRepoHost`.
      Octokit turns the abort into its error with status 500,
      so the cell API answers 503 well inside the cell's 90 seconds,
      and the cell retries.
      Without the limit a hung GitHub fails only after undici's 300 seconds,
      so the cell gives up on the call first and the hung handler holds the run's row lock.
    - **GitHub rate-limit pacing (#826).**
      `GitHubRateLimits` in `src/adapters/github/rate-limit.ts` keeps each installation's budget from the `x-ratelimit-limit`, `x-ratelimit-remaining` and `x-ratelimit-reset` headers on GitHub's answers,
      and a refusal's `retry-after`, a minute when a 429 or the secondary rate limit's message names none.
      It keeps each `x-ratelimit-resource` apart, REST's `core` and `graphql` among them, since GitHub counts each on its own, and holds on whichever runs low.
      The worker and the cell API build one App per installation with `pacedApps` in `src/sources.ts`,
      whose Octokit, `githubOctokit`, waits out a hold of a minute or less before a request goes,
      starts the 30-second limit only then,
      and records GitHub's answer.
      Its plain reads ask again with the ETag (#1106) from `GITHUB_ETAG_CACHE`, outside the pacing,
      so the tracker records GitHub's 304 and its rate-limit headers, not the remembered answer's.
      `backgroundHold` holds the board poll (`pollOnce`) and the scheduler's CI reads (`tick`) while 10% or less of the budget is left, until the reset, and while a refusal's wait stands.
      The tracker logs one line per hold, naming the installation, what is left and the reset time.
      #1165: `scopeHold` answers the hold on a `RateLimitScope`'s installation, its `board` key or any of its `boards` keys, each an owner's board token, whichever ends latest.
      The worker's tick passes `boards`, the `board` key of every source on a user's board, so a hold on any owner's board token alone stops it claiming.
      While it answers one, `tick` returns before `startNext`, so no item is claimed, a Start now item and a red main's bug item included, and no item changes.
      The first tick after the reset claims in the usual order.
      A board token's line names the owner's board token, not an installation, and every hold's line says the scheduler claims no item.
      The worker prints `RATE_LIMIT_CLAIM_LINE` as it starts.
      A held poll returns before it lists the board, so no item moves.
      A held tick reads no CI on merged or Failed items, and passes over every item waiting on CI, as `waitingOnCi` does while CI runs.
      `limitReached` holds the cell API only once GitHub says the limit is reached:
      `cellApi` then calls neither the repo host nor a board, and answers 503 with `{ error, resetAt }`, the error saying GitHub's rate limit was reached and naming the reset time.
      The worker prints `RATE_LIMIT_LINE` as it starts.
    - **A rate-limit refusal waits, never spends a try (#1167).**
      The cell's client makes the cell API's 503 that names `resetAt` a `RateLimitRefusal`, which `withRetries` in `src/cell/retry.ts` tries again like any transient failure.
      When the last try is still such a refusal it throws `RateLimitedCall`, naming the call, the tries and the reset, instead of `NetworkError`.
      The engine ends the open attempt `stopped` with `rateLimitedUntil`, the reset, and the cell API moves the item to Queued through `rate_limited`, setting the run's next stage to the attempt's own.
      A `stopped` report charges no retry.
      `rateLimitResetOf` in `src/control/cell-api.ts` cuts the reset to at most `RATE_LIMIT_HOLD_MAX_MS`, an hour, after the report, as `ciPendingOf` cuts a `since` in the future, since the cell is untrusted.
      `waitingOnRateLimit` in `src/store/rate-limit-wait.ts` names the Queued items whose last transition is `rate_limited` with an `until` still ahead, and the scheduler passes them over, as it does the items `waitingOnCi` names, until the reset.
      Before that report the engine pushes the attempt's work so far through `pushWorkInProgress`, as a stop does, and the report's `workPushed` says whether the push went through, since `git push` takes its token from the cell API too.
      The credential helper runs as its own process, so when its token call is still refused for the rate limit after its tries, it prints one `factory-rate-limited:` line on stderr, and `shellGit` turns a git push, fetch or `ls-remote` that failed with that line back into a `RateLimitedCall`, never tried again.
      The stage's own push rethrows it as it is rather than as a `PushFailed`, so that attempt stops too.
      The cell API records it as `pushed` on the `rate_limited` event, and `resumable` in `src/control/cell-api.ts` resumes the attempt on the next claim only when the push went through; an `unpushed` attempt starts the stage afresh.
      A CI read inside the attempt (`orNull`, `rerunRunning`) and a re-run of failed checks pass a `RateLimitedCall` on instead of taking it as a read that failed or a re-run refused, so a refusal there stops the attempt the same way and never leaves a red CI standing.
      `fileOne` in `src/control/retro-filing.ts` counts no try when every improvement that failed was refused with `RateLimited`, and sets `filing_due_at` to the latest reset.
      `mirror` in `src/control/board.ts` throws `RateLimited` when every call that failed was refused that way, and `workRows` in `src/worker/outbox.ts` then sets the row's `next_attempt_at` to the reset and leaves `attempts` as it was.
      The worker prints the line in `src/worker/start-lines/1167.ts` as it starts.
    - **A cell whose context request fails hands back its claim (#950).**
      `contextOrHandBack` in `src/cell/context-claim.ts` wraps the cell's first call, `GET /context`, in `src/cell/main.ts`.
      When that call ends in `NetworkError` or `RateLimitedCall`, every try failed on the network or a 5xx, so `contextHandBack` builds the hand-back from the last try: the client's `Transient` now carries the cell API's `status` and `why`, and `RateLimitedCall` keeps the last `RateLimitRefusal` as its cause.
      The client's `handBack` sends it to the cell API's `POST hand-back` as `{ call, status, error, resetAt, message }`, and the cell then ends with the call's error as before; a hand-back that fails is logged, and the lease runs out as it did.
      A lost lease or any other 4xx hands back nothing.
      While the call and the hand-back are tried, `contextOrHandBack` renews the lease with `lease({ once: true })` every `CONTEXT_RENEW_MS` (60 seconds), ignoring a renewal that fails, since slow 5xx answers and the waits between tries can outlast the 300-second lease.
      The route turns down a call other than `GET /context` and a claim whose cell started an attempt since its `claimed` move.
      An empty `error`, from a 5xx with no body, is taken as none.
      It sets `run.cell_stopped_generation` through `markCellStopped`, so `countDeath` counts nothing should the lease run out, and under an operator's `stop_run` keeps the claim.
      Otherwise it moves the item to Queued, leaving `run.next_stage`, `cell_deaths` and `cell_death_stage` as they were: through `rate_limited` with `until` cut by `rateLimitResetOf` when the cell named a reset, so `waitingOnRateLimit` holds it, and through `lease_expired` otherwise.
      Either payload carries `reason: "context_failed"` (`CONTEXT_FAILED` in `src/core/hand-back.ts`), the stage, the call, the status, the error and the message, cut to `HAND_BACK_MESSAGE_CHARS`.
      `itemDetail` answers `handedBack`, that message and when, while that move is the item's last, and Run detail shows it.
      The worker prints the line in `src/worker/start-lines/950.ts` as it starts.
    - **A rate-limited push waits for the reset (#1320).**
      `afterReset` in `src/cell/engine.ts` catches a push's first `RateLimitedCall` and calls `waitForReset`, which sleeps on the cell's clock until the refusal's `resetAt`, or `RESET_WAIT_CAP_MS` (an hour) from then if that comes first, at most `RENEW_MS` (a minute) at a time.
      `push` uses it, and so does `pushWorkInProgress` for Green's work before the base question.
      After each sleep it calls `lease` and sends the attempt's `started` report again, as the meter's progress reports do, so the lease is renewed and the stall check reads progress.
      A report that fails is logged, and the wait goes on.
      A `stop` answer, the renewal loop's abort with a `Stop`, or a stop the `guard` after the wait finds throws `StoppedWaiting`, which `finish` takes before any other stop: the attempt ends `stopped` with nothing pushed, not through `wrapUp`.
      Its message starts with `PUSH_WAIT_STOPPED` from `src/core/push-wait.ts`, and `resumable` in `src/control/cell-api.ts` turns down an attempt with that message, so the next claim starts the stage afresh.
      A lost lease throws `LeaseLost`, which pushes nothing either.
      After the wait `afterReset` checks the lease with `guard` and pushes once more; a second `RateLimitedCall` goes through to `finish` as #1167 has it.
      A `StoppedWaiting` or `RateLimitedCall` thrown inside `finish`, as by a feature change's push, goes back to `finish` once, so the attempt still ends stopped.
      The worker prints the line in `src/worker/start-lines/1320.ts` as it starts.
    - **Cells pace their GitHub calls through the one tracker (#1166).**
      `cellRepoHost` in `src/adapters/github/repo-host.ts` takes a `CellPacing`, the cell's client of the cell API, and builds its Octokit with `cellOctokit` from `src/adapters/github/rate-limit.ts`.
      Before each request it asks `rateLimitHold`, the cell API's `GET /rate-limit`, which answers the cell API tracker's `limitReached` for the run's installation, refreshed from the hold store before the route's transaction as for every route.
      It keeps the later of that hold and one of its own, from the refusals it was given and the holds the cell API answered, so a cell API that can't be asked leaves it to the last hold it knew of.
      Under a hold a read waits out a minute or less and throws `RateLimitedCall` for longer, sending nothing, so the attempt stops as #1167 says; a write, any request but a GET or a GraphQL query, sleeps the hold out, at most `HELD_WRITE_LEASE_CHECK_MS` (a minute) at a time, and asks again before it goes.
      After each sleep a held write calls `lease`, the cell API's lease renewal: a lease that moved on throws `LeaseLost` and an answer with `stop` throws `Stop` from `src/cell/retry.ts`, so a write never goes once its cell is fenced off or stopped, and the wait ends with nothing sent.
      `cellRepoHost` passes the token getter to the Octokit as `cellToken` instead of `auth`, and the request hook asks for the token only once the request's wait is over, once per Octokit, since the cell API refuses `POST /github-token` while a hold stands.
      A refusal GitHub answers the cell goes to `reportRateLimit`, the cell API's `POST /rate-limit`, and is thrown as `RateLimitedCall`.
      The route reads the answer with `rateLimitReportOf`, keeping only `retry-after` and the `x-ratelimit-` headers, finds its hold with `holdOf`, cuts it to `RATE_LIMIT_HOLD_MAX_MS` after the report, keeps it on the cell API's tracker (`keep`) and saves it with `saveHold` from `src/store/rate-holds.ts` on the route's own transaction client, so it never waits on a second pool client while it holds one.
      The worker's tracker reads it from the hold store, and its board poll and the scheduler wait it out.
      The worker prints the line in `src/worker/start-lines/1166.ts` as it starts.
    - **Every GitHub API client comes from the tracker's module (#1168).**
      `src/adapters/github/rate-limit.ts`, the module that holds `GitHubRateLimits`, is the one module that builds a GitHub API client: `githubOctokit`, `cellOctokit`, `TimedOctokit` and `timedOctokit`.
      Only `githubOctokit` and `cellOctokit` keep to the tracker's holds.
      `TimedOctokit` and `timedOctokit` keep to none, and no other module may use them, not even as an App's `Octokit` option, since every installation client that App hands out would keep to no hold.
      An App that signs only as itself, with its JWT, comes from `jwtApp(appId, privateKey)` in the module, which refuses to hand out an installation's client; an installation's client comes from its paced App (`pacedApps` in `src/sources.ts`).
      The unpaced fallbacks live in the module too: `boardOctokit(login, limits?)` gives the board token's class, `TimedOctokit` when no tracker is given, and `cellClient(getToken, pacing?)` gives a cell's client, on `TimedOctokit` when no pacing is given.
      The unit test `src/adapters/github/own-clients.test.ts` runs `ownClients` from `src/adapters/github/own-clients.ts` over the `src/` folder it sits in, and fails naming, as `src/<path>`, each other module that makes its own client.
      A module makes its own client when it takes a value from `@octokit/core`, `@octokit/rest`, `@octokit/graphql`, `@octokit/request` or `octokit` by an import, a re-export, a dynamic `import()` or a `require()`, or takes anything from `@octokit/app` but a named `App` import, or builds an `@octokit/app` App whose `Octokit` option is not a paced name it imports from the tracker's module, or that has no `Octokit` option, or uses `TimedOctokit` or `timedOctokit` at all, or re-exports one.
      It makes its own client too when it uses `boardOctokit` or `cellClient` other than in a call that passes the tracker or pacing as the second argument, and not as `undefined`, or re-exports one.
      It sends a request to GitHub's API itself when its code, comments removed, holds `api.github.com` or runs the `gh` CLI; git's clone, fetch and push go to `github.com` and stay clear of this.
      The test's short `EXCEPTIONS` list names each module that may anyway, with its reason: the egress allow list in `src/scheduler/launcher.ts` and the check itself, which name the host and send nothing.
      Test files aren't read, since a unit test builds clients against stand-ins of its own.
    - **Asking again with the ETag (#1106).**
      `TimedOctokit` wraps `timedFetch` in `etagFetch` from `src/adapters/github/etag.ts`,
      over one `GITHUB_ETAG_CACHE` per process.
      A GET sends `If-None-Match` with the ETag of the 200 answer remembered for the same Authorization header, URL and `Accept` header,
      and a 304 to it is answered from that remembered answer as a 200,
      so a read of unchanged CI doesn't count against the API limit.
      A 200 with an ETag replaces the remembered answer.
      The cache keys on a hash of the Authorization header,
      so no token is held and no answer crosses tokens;
      a 304 to a read that sent no remembered ETag passes through as GitHub sent it.
      It holds `ETAG_ANSWERS`,
      500,
      answers and drops the one used longest ago past that.
      It never remembers an answer over `ETAG_ANSWER_BYTES`,
      256 KiB,
      by its `Content-Length` or its body,
      nor one that came through a redirect, such as a job log on blob storage:
      either passes through as it came.
      The remembered bodies together hold at most `ETAG_TOTAL_BYTES`,
      32 MiB,
      and past that the cache drops the answer used longest ago too.
      Any other method,
      GraphQL's POST included,
      and a GET that already carries `If-None-Match`,
      go out unchanged.
      The worker's `main` prints `ETAG_LINE` as it starts (`src/worker/start-lines/1106.ts`).
      `githubOctokit` builds the same client pointed at another `baseUrl` with its own cache, for the BDD stand-in.
    - **Downloading a job's log once (#1410).**
      `githubRepoHost` remembers the failing tests of each finished job whose log `ciChecksOnSha` read,
      by repo and job id,
      so a log too big for `GITHUB_ETAG_CACHE` is still downloaded once per process.
      Reads that ask for the same job at once share the download.
      It holds `JOB_LOGS_KEPT`,
      500,
      jobs and drops the one it read longest ago past that.
      A read that failed, was refused or came back empty isn't kept.
    - **Counting requests by route (#1318).**
      `GitHubRequestCounts` in `src/adapters/github/request-counts.ts` counts one process's requests by route and by clock hour.
      The worker, the API and the cell API each build one,
      naming the process and over `GITHUB_ETAG_CACHE`,
      give it to their `GitHubRateLimits` as `counts`,
      and run its `tick` each minute with `start`,
      whose stop each `main` calls where it stops.
      `githubOctokit`'s request hook passes the route's template (`routeTemplate`, which turns a filled-in path back into one) to its fetch through an `AsyncLocalStorage`.
      The fetch counts GitHub's answer there, a 304 as free and any answer but a refusal as used,
      before the tracker's `record`, which hands what the answer said of the budget to `answered`.
      `tick` logs the ended hour's count line.
      `answered` logs the line for GitHub's window so far once at the first answer at 10% or less of the limit before a reset (`stop`),
      once more at the first answer with nothing left, refused or not (`limit`),
      and after the reset, at the first answer, the reset line with the requests the last answer before it left.
      The tracker's `refresh` and `keep` hand each hold they take on to `held`,
      which logs the `limit` line for a hold with nothing left, since the tracker then sends nothing more.
      The window starts again at each reset of the REST ("core") budget, while the hour line keeps the clock hour.
      The board token's budget logs none of these.
      `count`, `answered`, `held` and the timer's `tick` catch their own faults and log the first, so counting fails no request.
      The line names the top `TOP_ROUTES`,
      10,
      by used requests,
      the rest as one number,
      and the answers the ETag store's `dropped()` count rose by in the hour.

---

## File structure

```
package.json, tsconfig.json
aspire-apphost/apphost.mts         Aspire app host for Phase 0a, with aspire.config.json at the root
config/sources.yml                 the repos and boards migrate upserts
.factory/config.yml, dod.md, dor.md   this repo's own policy as a target
features/*.feature, features/steps/*.ts   Gherkin scenarios and step definitions
.github/workflows/ci.yml           typecheck, tests, scenarios and the AppHost build on every push except those to merge-check/ branches, each run titled "CI - #<run number>"
.github/workflows/merge-check.yml  the merge check on merge-check/ branches (#1073), each run titled "Merge check - #<run number>"
.github/workflows/deploy.yml       amd64 images to ACR, bicep deploy, each run titled "Deploy - #<run number>"
.github/workflows/prose.yml        the prose lint on every push except those to merge-check/ branches, each run titled "Prose - #<run number>"
infra/main.bicep, infra/main.bicepparam
db/migrations/001_init.sql
src/core/states.ts                 state machine, pure
src/store/db.ts                    pool, migrate(), withTx()
src/store/items.ts                 transitions, leases, claim
src/store/runs.ts                  runs, stage_runs, questions
src/store/events.ts                appendEvent, LISTEN feed
src/store/overrides.ts             active overrides, kill flag
src/adapters/types.ts              BacklogAdapter, RepoHost, FactoryItem
src/adapters/contract.ts           shared contract suite
src/adapters/fake.ts               in-memory adapter
src/adapters/github/*.ts           GitHub App auth, backlog, repo host
src/watcher/webhook.ts, poller.ts
src/config/repo-config.ts, sop.ts
src/gate/readiness.ts
src/policy/policy.ts               load, default, parse and judge policy files (Run contract 11)
policy/dor.md, scenarios.md, pr-review.md, risk.md   the factory's defaults
src/bdd/messages.ts, lock.ts
src/risk/shadow.ts
src/agent/run.ts                   the only file that imports the Agent SDK
src/cell/engine.ts, api-client.ts, retry.ts, main.ts
src/control/cell-api.ts            /internal/cells/* routes
src/control/model-gateway.ts       the model gateway that keeps the Claude token out of cells (issue #33)
src/control/decisions.ts           decide(): sign-off and answers from both channels
src/scheduler/scheduler.ts, launcher.ts
src/http/server.ts, auth.ts, views.ts, routes.ts
src/main.ts                        control plane entry
sop/default.yml, sop/prompts/*.md
cell/Dockerfile, cell/claude/agents/factory-self-reviewer.md, cell/claude/agents/factory-pr-addresser.md, cell/claude/agents/factory-pr-reviewer.md
Dockerfile                         control plane image
spike/hello.ts, spike/sdk-oauth.ts, spike/db-probe.ts
docs/superpowers/spikes/2026-11-local-platform.md, 2026-11-phase-0-platform.md
```

Tests sit next to their code as `*.test.ts` and run with `node --test "src/**/*.test.ts"`.

---

### Task 1: Project skeleton

**Files:**
- Create:
  `package.json`,
  `tsconfig.json`,
  `.github/workflows/ci.yml`,
  `.gitignore`,
  `src/core/smoke.test.ts`,
  `features/pbi-5-project-skeleton.feature`,
  `features/steps/pbi-5.steps.ts`,
  `.factory/config.yml`

**Interfaces:**
- Produces:
  `npm test` runs `node --test "src/**/*.test.ts"`.
  `npm run typecheck` runs `tsc --noEmit`.
  `npm run bdd` runs every feature file with cucumber-js and writes Cucumber Messages to `reports/bdd.ndjson`,
  the report Task 10 reads.
  PBI 390 runs it through `scripts/bdd.ts` (`src/bdd/run.ts`),
  which starts cucumber-js with `--parallel` and the count `BDD_WORKERS` sets,
  4 when it's unset
  (the cell image sets it to 2 with `ENV BDD_WORKERS=2` in `cell/Dockerfile`, PBI 519 and PBI 559, so a run fits in the cell's 6 GiB memory cap; `commandEnv` passes it to the gates' commands),
  and refuses a count that isn't a whole number above zero with "the worker count must be a whole number above zero" before anything runs.
  It makes a registry for the run's local Postgres servers and names it in `FACTORY_TEST_PG_REGISTRY` for cucumber-js (PBI 486).
  Once cucumber-js exits it stops every server still recorded there.
  It also starts `src/bdd/pg-guard.ts` in a session of its own, except on Windows, where the guard ignores a Ctrl+C in the run's console instead (#1409), reading a pipe it holds,
  and the guard stops what is still recorded once that pipe closes,
  so a run interrupted, sent SIGTERM or SIGKILLed as a whole leaves no server running either.
  A watchdog keeps the run from hanging silently (#649, `src/bdd/watchdog.ts`).
  `BDD_IDLE_SECONDS` sets its idle window, 600 seconds when unset, and a value that isn't a whole number above zero is refused before anything runs.
  The run says at its start "the watchdog stops the run after an idle window of <n> seconds".
  It pipes cucumber-js's stdout and stderr through itself, and the plugin `src/bdd/watch-plugin.ts` appends the run's `pickle`, `testCase`, `testCaseStarted`, `testStepStarted` and `testCaseFinished` messages to a file the run names in `BDD_WATCH_FILE`.
  Output or a finished scenario starts the window again.
  Until the first `testCaseStarted`, the window is the loading window instead, 600 seconds or the idle window when that is longer, since loading the suite prints nothing and took longer than a 3-second window on a loaded CI runner.
  The start line goes on to say that loading window, and a run stopped while loading says "no scenario had started yet, so the run was blocked loading the suite".
  Once it passes with neither, the run sends cucumber-js SIGUSR2, which `--report-on-signal` turns into a Node diagnostic report holding every worker thread's JavaScript stack, a thread blocked in `Atomics.wait` included.
  It prints "stopped the run because no worker produced output and no scenario finished for <n> seconds",
  then a "blocked worker <id>" section for each worker running a scenario, with the scenario, "step <i> of <n>" and its text, and the thread's stack,
  then SIGKILLs cucumber-js and every process under it and exits 124.
  `features/support/watch-threads.ts` writes each worker's thread id to the same file, so its stack is put beside its scenario.
  Only the cucumber-js whose parent is the run, `BDD_WATCH_PARENT`, writes there, so a nested cucumber-js a scenario starts doesn't.
  It imports `features/support/**/*.ts` before the steps.
  `features/support/parallel.ts` hands cucumber-js the parallel rule in `src/bdd/parallel.ts`:
  a scenario tagged `@serial`,
  or in a feature tagged `@serial`,
  starts only when no other runs,
  and none starts while it runs.
  `src/bdd/serial-last.ts` queues the `@serial` scenarios last.
  `features/support/step-limit.ts` sets cucumber-js's default step limit to `DEFAULT_STEP_LIMIT_MS` in `src/bdd/step-limit.ts`, 60 seconds (#1190),
  in place of cucumber-js's 5 seconds, which a step that starts a worker or a nested run outran on a busy machine with nothing wrong.
  A step that sets its own limit keeps it,
  and a step that never ends still fails after 60 seconds, saying it timed out.
  A step or test that waits for something real waits through `waitFor` in `src/testing/wait.ts` (#1211),
  which checks again every 25 ms and gives up only after at least 60 real seconds,
  refusing a limit under that at once.
  Its message names what it waited for.
  Its `fake` option keeps a limit in a worker's own fake time,
  and `features/support/worker-clocks.ts`'s `passWithin` and `passUntil` wait through it while they move the workers' fake clocks on.
  `checkWaits` in `src/testing/wait-check.ts` reads a file for a wait that gives up under 60 real seconds,
  a wait helper of its own,
  or a polling loop or timed race that doesn't go through the helper.
  `elapsedGuard` in `src/bdd/elapsed-guard.ts`, run by `src/bdd/elapsed-guard.test.ts` over the repo (#783),
  fails on a step in a `.feature` file that bounds elapsed time, such as "in under 1.5 seconds",
  and on a line of a step definition under `features/steps/`, or of a unit test, a `*.test.ts` file under `src/` or `web/src/` (#1209),
  that asserts a `Date.now()` or `performance.now()` difference is below an upper limit,
  inline or through a name the difference was kept in.
  A check that something took at least a given time passes.
  Each finding names the file and the line and suggests fake timers, or a count of the work in flight, in place of the limit.
  It also fails on a step definition or unit test that gives up waiting after less than 60 real seconds (#1209):
  a deadline kept in a name, `Date.now() + 10_000`, or in a polling loop's condition,
  a `setTimeout` whose callback rejects or throws,
  an `AbortSignal.timeout(...)`, or a `timeout` or `timeoutMs` option, each with a time written in number literals.
  It takes in each wait that #1211's `checkSource` in `src/testing/wait-check.ts` reads as giving up early, read with its `guard` option:
  a race against a sleep or a timer, in its own block or not, or against a function of the file's own that sleeps,
  a short limit given to a wait helper that is awaited, unless its limit is a name the check can't work out that reads as a limit, such as an imported `WAIT_LIMIT_MS`, `limits.WAIT_LIMIT_MS` or a `limitMs` parameter, so its pause between checks is no limit (#1312), a deadline kept in a named constant,
  and a loop that counts its sleeps and stops early, `for (let i = 0; i < 50 && !done; i++) await sleep(100)`, whose sleeps come to under 60 seconds.
  A date built from `Date.now()`, and a time compared with `Date.now() + slack`, are no waits.
  That finding says to give up after 60 seconds or more, or to wait on a fake clock.
  And it fails on a step definition that sleeps for a fixed time and then asserts something in the same block (#1209):
  with `sleep`, `delay`, a name the file imports `node:timers/promises`'s `setTimeout` under,
  or a `setTimeout` that resolves an awaited promise, through the promise's own resolver or a function that only calls it, bare or in a block, `() => { resolve(); }` (#1312), in the promise's statement or its block.
  A callback that calls anything else, such as `() => { stop(); }`, is no sleep.
  A sleep that is the body of a polling loop, bare or in its block, looked for from where the sleep is awaited, though the loop then asserts it is inside its deadline,
  a timer in a `Promise.race`, and a fake clock's move, such as `clock.tickAsync(5_000)`, pass.
  `src/bdd/elapsed-guard-allowlist.json` maps each file that broke the rule before the guard read it to its count of breaks, of every kind together, and the written reason it reads the real clock,
  and a file that holds more than its count fails the guard.
  The count must match the file's breaks, so the allowlist can only shrink (#1312):
  a file that holds fewer fails the guard with a finding that says the number to write,
  and an entry for a file with no break, or one the guard doesn't read, such as one that's gone, fails it with a finding that says to remove the entry.
  The briefs of Specify, Red and Green, from `sop/prompts/specify.md`, `red.md` and `tdd.md`, state the rule and say to use a fake clock or a count of the work in flight in place of a time check,
  and the factory's checks in the self-review and PR review briefs make a test whose result depends on how busy the machine is a finding (#1209).
  #1210 takes the files the guard first found in #280, #290, #334, #396, #503, #634, #649, #944, #993 and #1073's names-ambiguous-steps,
  and the unit tests `src/store/ci-wait.test.ts`, `src/adapters/github/timed.test.ts`, `src/bdd/scenario-processes.test.ts`,
  `src/bdd/run.test.ts`, `src/cell/engine.test.ts` and `src/bff/app.test.ts`, off the allowlist:
  each now checks what the code did, by a fake clock it moves, by holding work open until all of it has started, by a count of polls or real pauses,
  or by keeping what a cell left open running until after the check,
  and a wait for an outcome gives up only after 60 seconds or more.
  `features/steps/pbi-1210.steps.ts` breaks the code each changed check guards with a stand-in,
  `features/fixtures/pbi-1210/stand-in-hook.ts` loaded through `NODE_OPTIONS` that edits one source file as it loads,
  and runs the check in a nested run or `node --test` to show it fails.
  For this, `timedOctokit` in `src/adapters/github/rate-limit.ts` builds an Octokit as `TimedOctokit` is with the limit's signal and the fetch a test hands it,
  and the worker prints `GITHUB_REQUEST_LIMIT_LINE` as it starts (`src/worker/start-lines/1210.ts`);
  `waitUntilGone` in `src/bdd/scenario-processes.ts` takes optional hooks for its asks and pauses, so a test counts them.
  `detachedStarts` in `src/bdd/detached-start.ts`, run by `src/bdd/detached-start.test.ts` over the repo (#1409),
  reads every `.ts`, `.mjs` and `.js` file under `src/` and `features/`, `node_modules` aside,
  and fails on each `detached: true`, naming the file and the line that holds it.
  It reads the text of a string or a template literal as code too, since a test may write that text to a file and run it.
  A comment with a word in it on the same line excuses the start, and a comment inside a program's text counts for that text alone.
  Any other value passes, such as `detached: process.platform !== "win32"` or a constant's name, and the check doesn't work out what a constant holds.
  `src/core/process-group.ts` gives `GROUPS`, true on every platform but Windows, to start a program with,
  and `signalGroup`, which sends a signal to the program's process group, and on Windows ends the program with `taskkill /t /f`, along with every process that finds under it by parent id.
  A Git Bash program that `sh` started in the background has lost its parent by then, so it isn't found and runs on until it ends by itself.
  On Windows it leaves a child that has exited alone, since its process id may be another's by then.
  `sh` in `src/cell/engine.ts`, `startNestedRun`'s `kill` and the steps that stop a cell they started go through it.
  As it starts, the worker prints how a cell stops a command past its time limit (`src/worker/start-lines/1409.ts`), as #1409's live evidence.
  cucumber-js 13.3.0 runs its workers as worker threads of one process,
  so each worker has its own module state,
  and so its own test database,
  while ports and files stay shared.
  No step starts a server on, or connects to, a port fixed in its code.
  `src/bdd/ports.ts` gives a step a free port,
  and stands each port a scenario names for a free port of that scenario's own.
  It picks a free port at random between 20000 and 32767, below the range the OS takes outgoing connections' ports from,
  so no connection holds the port when the step listens on it.
  PBI 418's `startOnPort` in `src/bdd/start-on-port.ts` starts a server a step runs as a child process on a picked port.
  It counts the server as up only when the process says it listens on that port, is still running, and the port answers,
  so another worker's server that took the port in the gap after the pick can't answer in its place.
  When the process exits on EADDRINUSE, it starts it again on another free port, up to 5 ports,
  and when it exits for any other reason, it fails with the process's output.
  A process's exit and its output reach the step separately, and the exit can arrive first (PBI 511),
  so once the process exits, `startOnPort` waits for its `outputComplete()`, which a child process's "close" event sets,
  before it reads the output, unless the output already says EADDRINUSE.
  When the output never says it has all arrived, it reads what has arrived after 10 seconds.
  A step that starts a server in its own process, as `serveControl` and `serveCellApi` in PBI 222's steps and PBI 223's recorders do, starts it through `ScenarioPorts.listen`.
  When the listen fails with EADDRINUSE, the named port moves to another free port and the start runs again there, up to 5 ports,
  and any other failure fails at once.
  When every one of its 5 ports was taken, it rethrows the last EADDRINUSE, which says the port was in use.
  PBI 1198's `startOnFreePort` in `features/support/port-clash.ts` starts each in-process server through `ScenarioPorts.listen` for PBI 284's "the API starts from src/api/main.ts", on `apiPort`'s port first,
  PBI 223's orchestrator API and cell API services and PBI 224's orchestrator API for Run detail,
  and its `startChildOnFreePort` starts PBI 468's own BFF and PBI 829's practice scenarios' BFFs through `startOnPort`, waiting `LEAST_LIMIT_MS` on each try,
  so neither writes a retry loop of its own, and the scenario's later requests go to the port the server started on.
  When every port `startOnPort` tried was taken, its message says each one was in use (EADDRINUSE).
  A practice BFF that exited because its port was taken still wrote its record, so PBI 829's run leaves it out of the run's BFFs.
  `startServer` in `src/http/server.ts` rejects when its port can't be listened on, so the failure reaches the step and the process doesn't crash on an unhandled "error" event.
  `startBff` in `features/steps/pbi-288.steps.ts` starts the BFF through it for PBI 288's, PBI 289's, PBI 278's and PBI 418's steps,
  and leaves the port the BFF is up on in the scenario's context, its `PORT` and its `BFF_ORIGIN`, which later steps call and restart it with.
  PBI 466's `startScenarioProxy` in `features/steps/pbi-223.steps.ts` starts PBI 223's scenario's egress proxy through it too,
  and leaves the port the proxy is up on in the scenario's context, which every later step calls.
  The proxy's startup line, "the egress proxy is listening on port <port>", is what it reads to see that the proxy it started is the one listening.
  PBI 133's Before hook starts its own Postgres, where `FACTORY_PG_BIN` isn't set, as a Docker container bound to one picked host port,
  so its URL stays the same across the stop and start its scenarios run.
  PBI 876's `startPgContainer` in `src/bdd/pg-container.ts` starts it, and when Docker refuses the picked port because another program took it after the pick,
  it starts the container on another free port, up to 5 ports, logging `[pg-container] host port <port> was taken before the Postgres container bound it, so it moves to another free port`.
  Any other failure fails at once.
  PBI 876's scenarios start the container through a stand-in for Docker in `features/support/stand-in-docker.ts`,
  which refuses a host port another program holds, as Docker does, so cells and CI both run them.
  The stand-in, "the other program", that a taken-port scenario of PBI 466, PBI 418 or PBI 876 starts takes its port through `takePort` in `features/steps/start-step.steps.ts` (PBI 815), which each item passes the function that makes its stand-in's server.
  It tries the picked port first, and when that listen fails with EADDRINUSE, it picks another free port and tries there, up to 5 ports.
  The start step's `picked` hook gives back the port the stand-in took, and the step offers the program under test that port.
  When the stand-in can't take any port, `takePort` throws a `SetupError` that says "the scenario's setup failed: the stand-in couldn't take a port".
  The start step and the Before hook's start pass it on rather than recording it as their own failure.
  `findFixedPorts` in `src/bdd/fixed-ports.ts` names each step file and line that listens on or connects to a fixed port,
  and PBI 390's scenarios run it over `features/steps`.
  Imports use explicit `.ts` extensions.
  PBI 396's step "the owner runs PBI <n>'s scenario <name>" runs that one scenario in cucumber-js with `--parallel 0`,
  so with no worker threads.
  With the default 4, PBI 283's outline had four such nested runs at once, each loading the whole suite four times over,
  and in a cell's 4 GiB the kernel killed one of them.
  A nested run that loses a worker never ends, so `npm run bdd` ran out the cell's `command_timeout_minutes` without a verdict.
  Every step that runs a nested copy of the repo's suite takes a slot in `features/support/nested-runs.ts` for as long as that run lasts,
  and waits for one when every slot is taken.
  `NESTED_SLOTS` comes from `nestedSlotsFor(memoryLimitBytes())` in `src/bdd/memory.ts` (#661):
  the lower of the machine's memory and its cgroup's limit gives 1 slot up to 6 GiB, so in a 4 GiB cell or a factory cell's 6 GiB no two nested suite runs overlap,
  and 2 above 6 GiB, as on CI's runners.
  The steps that take one are
  PBI 396's `runSuite`, which PBI 283's scenarios use, PBI 376's `bdd:repeat` runs of the repo's own scenarios, and PBI 419's inner run.
  #681 adds one shared helper that starts a nested run, `nestedRun` in `src/bdd/nested-run.ts`, which takes one of those slots itself.
  It runs cucumber-js's bin from the directory it's given, as `npm run bdd` runs it,
  with `features/support/**/*.ts` and from `features/steps` only the files `stepFilesFor` in `src/bdd/step-files.ts` chooses,
  in one worker unless told otherwise, with `--force-exit`, and gives back the run's exit code, output and Cucumber Messages report.
  `stepFilesFor` compiles the run's features to pickles with `@cucumber/gherkin`, keeps those its `--tags` and `--name` select,
  and reads each step file as text: its `Given`, `When`, `Then` and `defineStep` calls, its hooks' tags and its `defineParameterType` calls.
  It chooses each file with a definition that matches one of the steps, through `@cucumber/cucumber-expressions`,
  each file with a hook whose tags one of the scenarios carries,
  and each file that defines a parameter type a chosen file uses.
  A definition built at run time from one literal is read as an unanchored regular expression, and from several by their plain words in order, which can only choose more.
  A file with a definition that holds no literal at all is chosen whenever some step matches no definition, so a step it defines is still found.
  #396's `runSuite`, #419's inner run, and the nested runs of #571, #876, #990, #997 and #1072 go through it.
  `WITHOUT_HELPER` in the same file lists by name, each with its reason, the step files that start cucumber-js some other way,
  such as #390's, #468's, #486's and #649's, which check `npm run bdd` itself, and #376's, which checks `bdd:repeat`.
  #681's @ac-3 scenarios read every step file, comments taken out, for cucumber-js's bin, `npx cucumber-js`, `npm run bdd`, `npm run bdd:repeat`,
  cucumber-js's API, `scripts/bdd.ts` and `src/bdd/run.ts`'s `main`, and fail on a file that names one and isn't on that list.
  `findRepeats` in `src/bdd/repeats.ts` reads the When steps of the scenarios CI runs, outlines filled in, for a number of runs and a quoted name of one of the suite's scenarios,
  and #681's @ac-4 scenario fails on any that repeats one more than 3 times.
  So #798's and #829's CI scenarios run their scenario 3 times in a row, not 20.
  The slots are directories under a temp directory of the process's own, so the suite's worker threads share them.
  That directory is named for the process's id and start time (`src/bdd/process-identity.ts`, #649), as is PBI 376's directory of runs started ahead.
  Named for the id alone, it was the deadlock behind a parallel run that now and then hung:
  a cucumber-js killed while it held a slot left the slot's directory behind,
  process ids come round again,
  and a later cucumber-js given that id found both slots taken for good, so each of its workers waited at its first nested run with no output.
  PBI 396's `runSuite` starts its cucumber-js through `src/bdd/nested-run.ts`'s `nestedRun` (#695),
  which preloads `src/bdd/nested-run-probe.ts` into that coordinator with `node --import`.
  The probe writes a line to fd 3 as each worker thread starts and exits, since only the coordinator's own process sees its workers.
  Once every worker has exited, the coordinator has `NESTED_RUN_LIMITS.coordinatorMs`, 60 seconds by default, to end.
  If it's still running then, `nestedRun` kills it with every process under it,
  and fails with a `NestedRunUnfinished` that names the run's feature files and tags and says its workers had all exited.
  A run whose workers are still running isn't killed for it, so a quiet worker isn't cut short.
  Workers that block never exit, so `runSuite` also gives its nested run a time limit of its own, `nested-run.ts`'s `suiteRunMs`:
  a minute under the idle window of `npm run bdd`'s watchdog, so 9 minutes by default, and never over 25.
  A run still going then is killed, and `nestedRunToEnd`, which `runSuite` calls, fails with a `NestedRunUnfinished` that names it.
  Each nested run records its test servers in a registry of its own, a directory inside the outer run's registry,
  and `nestedRun` stops what is left there once its coordinator has ended.
  A Postgres server daemonizes, so it isn't under a coordinator the step kills, and it ran on until the outer run ended.
  `stopRegistered` stops a nested registry's servers too, so the outer run's guard still reaches them if the outer run is killed first.
  `src/bdd/nested-slots.test.ts` drives the slots from `BDD_WORKERS` worker threads after such a process, and hangs against the directory named for the id alone.
  #649's scenario that takes the fix out checks that.
  `src/bdd/deadlock.ts`'s `putBackWithoutFix` (#990) puts each file the fix changed back in a scratch copy as it stood in the parent of `1ba833e`, the fix's merge to main, and keeps the regression test as main holds it.
  It once put them back as they stood on main, which held the fix once it merged, so the copy was the fixed code and the scenario failed on main.
  A file named as one the fix changed that `1ba833e` never changed fails the scenario, which names that file alone.
  #990's scenarios that start from main's code ask only that the branch holds `1ba833e`, not origin/main's newest commit, so an item branch cut before main moved on still passes them (#997).
  `missingFix` in `src/bdd/deadlock.ts` tells a branch without the fix that it doesn't hold #971's deadlock fix, `1ba833e`.
  Its unit tests build a git repo of their own with a commit before a fix and the fix on top, since `npm test` also runs in copies of the code that hold no git history.
  With no limit, four such runs beside the suite's own process ran a cell's 4 GiB out of memory.
  #661 runs every nested suite or factory run through `startNestedRun` in `src/bdd/nested-runs.ts`:
  PBI 376's `bdd:repeat`, PBI 390's, PBI 396's, PBI 419's, PBI 468's and PBI 486's nested runs of cucumber-js or `npm run bdd`, PBI 571's dry run,
  PBI 157's workers, and #661's own practice runs of `npm run bdd`, which take the cap their scenario's `NODE_OPTIONS` asks for when it asks for one.
  The child process starts with `--max-old-space-size` in its `NODE_OPTIONS`, `NESTED_HEAP_CAP_MIB` (1536) or the cap a step asks for,
  in place of any cap the test process's own `NODE_OPTIONS` set.
  A nested run that exits, with any code, resolves with its code and output.
  One that V8 says ran out of heap rejects, saying it ran out of heap.
  One that ends on a signal the step didn't send through the nested run's `kill` rejects, saying it was killed,
  and a SIGKILL counts as an out-of-memory kill in the run's memory record.
  While a nested run runs, every 2 minutes (`HEARTBEAT_MS`) it writes a line to stderr saying it is still running,
  with its process id, its command, its scenario and how long it has run.
  A step that waits on a nested run prints nothing of its own, and `npm run bdd`'s watchdog stops a run that prints nothing and finishes no scenario for 10 minutes.
  #661's @ac-1 practice run, which runs alone as a `@serial` scenario, ran longer than that on a CI runner, and the watchdog stopped the whole suite.
  A nested run that hangs still ends, by its step's time limit and the kill its scenario's end gives it.
  `features/support/memory.ts` loads first of the support files, so its Before hook runs before every other Before hook and its After hook after every other After hook.
  The Before hook reads the test process's resident memory and names the scenario that nested runs started from then on belong to.
  The After hook kills, with every process under it, each of the scenario's nested runs still running,
  and fails the scenario, saying the nested run was still running when the scenario finished and naming its process id.
  It then reads the resident memory again, and fails a scenario that started a nested run and grew it by more than `NESTED_GROWTH_THRESHOLD_MIB` (384),
  naming the threshold, the increase and the scenario, wherever the run is held to its budget (`growthVerdict`).
  On GitHub Actions, unless `BDD_MEMORY_BUDGET_MIB` is set, it writes the same to stderr and the scenario keeps its result,
  so #661's practice run of a scenario that keeps 512 MiB sets the suite's budget to stay held to the threshold there.
  cucumber-js's worker threads share the test process, so each thread tells the others the size of its own isolate, its heap and its external memory, every second on a `BroadcastChannel`.
  Each report carries the time the thread measured it.
  As a scenario starts, its `Before` hook asks every other thread for its size on the same channel, and each answers on its next turn of its event loop, so what a thread takes just after the start still counts as that thread's growth.
  A thread whose event loop is blocked from the start until after it takes memory answers late, and that memory is charged to the scenario.
  The increase leaves out what the other threads' isolates grew by from each thread's first report measured at or after the scenario's start to its last, as `othersGrowth` in `src/bdd/memory.ts` counts it.
  A thread with no report from after the start counts for nothing, so memory it held before the start, reported late or not at all, never shrinks the increase (#1317),
  and the memory record keeps that amount as the scenario's `othersGrowthBytes`.
  PBI 157's own scenarios run their first, second and third workers in a worker host, `features/fixtures/pbi-157-worker-host.ts`, started as a nested run with an IPC channel.
  Each worker's proxy, board view, launcher, readiness judge, the repo host and the egress set-up stay in the test process, and the host's workers call them over the channel.
  Each worker's fake clock in the test process is a stand-in that moves the host's clock on, then its own timers.
  PBI 376's "first-keeps-working" fault, `features/fixtures/pbi-376-first-keeps-working.ts`, is set in the host.
  Other features' scenarios that run PBI 157's steps reach into a worker's own objects, so their workers still run in the test process.
  PBI 376's first @ac-4 scenario still starts the three faults' runs ahead, and now waits for all three before it finishes, so no nested run outlives the scenario that started it.
  `npm run bdd` names a directory to cucumber-js in `BDD_RUN_MEMORY`, as `<its pid>:<directory>`,
  and only a process whose parent is that pid writes there, so a nested cucumber-js that inherits it writes nothing to the outer run's record.
  The After hook writes a line of each scenario there: its start and finish, its resident memory before and after, and its nested runs.
  While cucumber-js runs, `npm run bdd` samples the resident memory of the cucumber-js process and every process under it from `/proc` every 200 ms:
  the cucumber-js process's `VmRSS`, and each process under it at its `Pss` from `smaps_rollup`,
  so the node binary and libraries every nested run shares count once, as a cell's memory limit counts them, and not once per process.
  Once cucumber-js has ended, it writes the run's memory record to `reports/bdd-memory.json`:
  the budget, the processes counted ("test process" and "child processes"), the peak, the test process's own resident memory at the start and its peak,
  the scenarios running at the peak, the out-of-memory kills, and each scenario's record.
  The scenarios at the peak are those running in at least half of the samples within 5% of the peak, or, when none is, those running at the highest sample.
  A run whose peak reaches `MEMORY_BUDGET_BYTES` (3584 MiB), or the MiB `BDD_MEMORY_BUDGET_MIB` sets, exits non-zero,
  saying last that its peak went over its memory budget, with the budget, the peak and the scenarios running at the peak.
  On GitHub Actions a run reports that and keeps the suite's own exit code, unless `BDD_MEMORY_BUDGET_MIB` is set (`enforcesBudget`).
  A run under its budget says its peak and the budget.
  `NESTED_RUN_SCENARIOS` in `src/bdd/memory.ts` lists the suite's scenarios that start a nested run of the suite's own scenarios or of the factory's workers,
  and `src/bdd/memory.test.ts` checks each is a scenario of the suite.
  `NESTED_RUN_SAMPLE` beside it is the sample list (#1285): the four of those scenarios with the highest memory peaks, each measured alone (its comment gives the figures and how),
  which #1285's @ac-3 runs together in a practice run in 2 workers, as CI runs it.
  #661's @ac-1 practice run of every listed scenario took one of CI's test jobs over 10 minutes, so it's tagged `@local` and the owner runs it.
  `src/bdd/memory.test.ts` fails on a name on the sample list that no scenario has, giving the name, and on one not on `NESTED_RUN_SCENARIOS` or a list of more than four.
  PBI 390's, PBI 419's, PBI 468's and PBI 486's nested runs, of small practice projects of their own, aren't listed.
  #661's scenarios that ask for a practice run of the same suite scenarios, as its @ac-2, @ac-3 and @ac-4 runs of PBI 157's standby takeover do,
  share one run per test process, kept in a file named for the process.
  PBI 376 adds `npm run bdd:repeat -- --times <n> --name "<scenario name>"` (`scripts/bdd-repeat.ts`,
  with its logic in `src/bdd/repeat.ts`).
  A dry run first checks that a scenario has exactly that name.
  Then it runs cucumber-js n times, importing from `features/steps` only the files `stepFilesFor` chooses for that scenario (#681),
  one process per run,
  in `BDD_REPEAT_CWD` when that's set.
  It prints "run <i> of <n> failed" with that run's output for each failure,
  ends with "<passed> of <n> runs passed",
  and exits 0 only when every run passed.
  Each run passes `--force-exit`,
  so it ends once cucumber-js has reported rather than sit out the 10 seconds an idle pg pool client keeps a process alive.
  A cell then killed `npm run bdd` after 15 minutes, before PBI 399 let a repo set `command_timeout_minutes`,
  and PBI 376's @ac-4 scenarios each wait out the takeover's 30 seconds on every run,
  so the first of them starts the script for all three faults, one after another, and each scenario reads its own fault's run.
  The first across all of cucumber-js's worker threads starts them, and each run leaves its result in a temp directory of the process's own, where a scenario on any worker reads it.
  When each worker started its own three at once, beside the @ac-2 and @ac-3 runs, a cell ran out of its 4 GiB.
  The flake it found in PBI 157's takeover scenario was in the harness.
  When the first worker noticed its lost lock late,
  its board poll could take in a copy of the item PBI 17's steps had just queued.
  `rehome` in `features/steps/pbi-156.steps.ts` moved that copy to a stray source with no adapter,
  and the copy still ranked first,
  so every tick of the standby failed on pinning it.
  `rehome` now holds each copy it moves,
  and the scheduler never claims a held item.
  PBI 571 lets a run leave notes for its report:
  each line of a run's output that holds `bdd:repeat note: ` gives the rest of the line as a note,
  and a passed run's notes follow its "run <i> of <n> passed" line,
  since its output isn't printed.
  `notes()` in `src/bdd/repeat.ts` reads them, and `src/bdd/repeat.test.ts` covers it.
  The worker's `done` rejects with a `LostLock` from `src/worker/main.ts`,
  whose `heardBy` names how it heard of its lost lock:
  `error` for an error on its lock connection or a failed query on it,
  `end` for the connection's end,
  and `pg_locks` for Postgres no longer listing its lock session as holding the worker lock.
  `HEARD_BY` holds each way in words.
  Under PBI 376's "first-keeps-working" fault,
  PBI 376's steps note in each inner run how the first worker heard of its lost lock, or that it never heard,
  before they undo the fault.
  PBI 571's own fault, read from `PBI571_NEWS_THROUGH`, lets one of the three ways through,
  so its scenarios can make a run under the fault pass and read the way in its report.
  With the fault holding in CI,
  PBI 376's first-keeps-working scenario is no longer tagged `@local`,
  and `FAULTS` in PBI 376's steps lists it again,
  so its runs start ahead with the "never" and "late" faults' runs.
  The scripts started ahead run one after another,
  so the later ones start while the same cucumber-js worker runs other scenarios.
  Some of those change `process.env` while they run,
  as PBI 215's, 399's, 437's and 550's steps put a fake `npm` first on `PATH`.
  So every script started ahead takes the environment as it was when the first of them started.
  #726 adds `npm run coverage` (`scripts/coverage.ts`, with its logic in `src/coverage/run.ts`).
  It runs `scripts/bdd.ts` with `--tags "not @local"`, as CI does, and any arguments after `--`, under `NODE_V8_COVERAGE` set to a temp directory of the run's own, which Node passes on to every process under it.
  Once the suite ends it reads the coverage each process wrote of the files under `src/`, and writes `reports/coverage-summary.json` in istanbul's json-summary shape: an entry per source file under `src/`, keyed `src/a.ts`, unit tests left out, and the totals as `total`.
  `src/coverage/summarize.ts` turns V8's block ranges into figures with no coverage library.
  A line is covered when some process ran the innermost range around its first character, and a blank line, a comment, a line of types or closing punctuation alone isn't counted.
  A file's branches come from its parsed source (rolldown's `parseAst`, which vite already brings), so a file has the same branch total in every summary and a run that covers more never shows as a drop: each side of an if, its implicit else too, each side of a ternary, each operand of `&&`, `||` and `??`, and each `case`.
  A side is covered when some process ran the innermost range around its start, and an implicit else when some process ran the if more often than its then side, so a function that took one side of its one if is at 50%.
  A file no process loaded has its lines and branches uncovered.
  `npm run coverage:compare -- <baseline> <new>` (`src/coverage/compare.ts`) exits 1 naming each file whose line or branch percentage fell, with both figures, and 2 when a summary can't be read, naming its path.
  It compares only files both summaries list, and not the totals, since a new file with little coverage lowers those though no file dropped.
  It names each file the baseline lists and the new summary doesn't as no longer in the summary, without changing the exit code.

- [ ] **Step 1:
  Write `package.json`** with `"type": "module"`,
  `"engines": {"node": ">=26.13.0"}`,
  the exact versions from the Tech Stack line,
  and scripts `test`,
  `typecheck`,
  `bdd` (`cucumber-js --import "features/steps/**/*.ts" --format message:reports/bdd.ndjson`, which PBI 390 moves into `scripts/bdd.ts`),
  `start:control` (`node src/main.ts`) and `start:cell` (`node src/cell/main.ts`).
- [ ] **Step 2:
  Write `tsconfig.json`** with `strict`,
  `noEmit`,
  `module: nodenext`,
  `erasableSyntaxOnly`,
  `verbatimModuleSyntax` and `allowImportingTsExtensions`.
  Erasable syntax means no `enum`,
  `namespace` or parameter properties anywhere in the codebase.
- [ ] **Step 3:
  Write one smoke test** `src/core/smoke.test.ts` that asserts `1 + 1 === 2`,
  then run `npm test`.
  Expected:
  1 pass.
- [ ] **Step 4:
  Write the item's scenarios.**
  PBI 1's own feature file,
  `features/pbi-5-project-skeleton.feature`,
  holds one scenario per acceptance criterion,
  and `features/steps/pbi-5.steps.ts` defines their steps.
  One of them runs `npm run bdd` in a scratch copy of the project and checks its report,
  so no separate smoke scenario is needed.
  Run `npm run bdd`.
  Expected:
  every scenario passes,
  and `reports/bdd.ndjson` holds a `testCaseFinished` message for each. cucumber-js 13.3.0 loads the `.ts` step files through Node 26's type stripping with no loader.
- [ ] **Step 5:
  Run `npm run typecheck`.**
  Expected:
  exit 0.
- [ ] **Step 6:
  Write `.factory/config.yml`** in the shape Task 9's `parseRepoConfig` reads.
  `bdd.parse` is `npm run bdd -- --dry-run`,
  which writes the same report and doesn't fail on undefined steps ([cucumber-js](https://raw.githubusercontent.com/cucumber/cucumber-js/main/docs/dry_run.md)),
  `bdd.run` is `npm run bdd -- --tags "not @db and not @local"` (Task 4),
  `bdd.report` is `reports/bdd.ndjson`,
  `commands.test` is `FACTORY_DB_TESTS=skip npm test`,
  and `commands.lint` is the prose lint line from `.factory/dod.md`.
  PBI 22 later changes `bdd.run` to `--tags "not @local"` and `commands.test` to `npm test`,
  once cells have a database (Global Constraints).
- [ ] **Step 7:
  Write `ci.yml`** to run on push and PR with `actions/setup-node` at `26.13.0`,
  `npm ci`,
  `npm run typecheck`,
  `npm test` and `npm run bdd -- --tags "not @local"` (Task 4).
  Docker must be available on the runner for Testcontainers,
  so use `ubuntu-latest`.
  `npm test` and `npm run bdd` each run `scripts/fetch-test-images.ts` first (#1197),
  which downloads the suite's Docker images, `postgres:17` and Testcontainers' reaper, that the machine lacks,
  trying a failed download again after 5, 10 and 20 seconds, 4 tries in all,
  counting one still running after 10 minutes as failed,
  and stops the run before any test with the image and Docker's last error when every try fails.
  With `FACTORY_PG_BIN` set it asks Docker for nothing,
  and with `FACTORY_DB_TESTS=skip`, which skips the DB tests on a machine with the `docker` command but no daemon, it asks Docker for nothing too.
  Keep each machine's `reports/bdd.ndjson` as the artifact `bdd-report-<machine>`, whether the scenarios passed or failed,
  and join them as the run's `bdd-report` when a machine failed and every machine's report has its end of run,
  so the factory can later judge a commit's scenarios from CI's run.
  Give the step that runs `npm test` a limit of 15 minutes and the one that runs `npm run bdd` 45 (#1282).
  Put them on the steps, since GitHub ends a job past its own limit as cancelled and not as failed
  (`docs/superpowers/spikes/2026-12-26-ci-time-limits.md`),
  and keep them together at least 30 minutes below `ci_pending_minutes`, which `src/config/ci-time-limits.test.ts` checks.
  Add `reports/` to `.gitignore`.
  Once `ci.yml` is on `main`,
  add its job to `main`'s required status checks beside `lint`.
- [ ] **Step 8:
  Commit** `chore: project skeleton with a Gherkin runner`.

---

### Task 2: Local platform on Aspire

Phase 0a runs the whole walking skeleton on the owner's machine before anything touches Azure.
An Aspire AppHost starts every dependency,
so `aspire run` brings up the factory.
Azure comes in Task 19.

**Files:**
- Create:
  `aspire-apphost/apphost.mts` and the files `aspire init --language typescript` scaffolds with it (`aspire.config.json` at the root and the `aspire-apphost/` package),
  `cell/Dockerfile`,
  `Dockerfile`,
  `.dockerignore`,
  `spike/hello.ts`,
  `spike/sdk-oauth.ts`,
  `spike/db-probe.ts`,
  `docs/superpowers/spikes/2026-11-local-platform.md`,
  `features/pbi-6-local-platform.feature`,
  `features/steps/pbi-6.steps.ts`

**Interfaces:**
- Produces:
  the local resources below,
  which Tasks 4,
  12,
  13 and 15 run against,
  the three spike scripts,
  which Task 19 reuses in Azure,
  and the local spike record,
  which Tasks 6,
  11 and 14 read before they start.

- [ ] **Step 1:
  Install Node 26.13.0 locally.**
  The plan pins Node 26,
  while the machine has v24.20.0 (`node --version`).
  Aspire's own prerequisite is "Node.js 20.19+,
  22.13+,
  or 24+" ([aspire.dev](https://aspire.dev/get-started/prerequisites/)),
  so Node 26 meets both.
- [ ] **Step 2:
  Scaffold the AppHost.**
  Run `aspire init --language typescript --non-interactive --suppress-agent-init --skills none --skill-locations none` at the repo root.
  Aspire CLI 13.6.4 creates `aspire-apphost/apphost.mts` in its own npm package,
  writes `aspire.config.json` at the root,
  and adds `aspire:*` scripts to the root `package.json`.
  Then add the integrations with `aspire add Aspire.Hosting.PostgreSQL` and `aspire add azure-storage`.
  They generate the typed SDK under `aspire-apphost/.aspire/modules/`,
  which is gitignored and regenerated.
  CI regenerates it with `aspire restore`,
  from `@microsoft/aspire-cli` pinned at the SDK version,
  then runs `tsc -p tsconfig.apphost.json --noEmit` and `eslint apphost.mts` in `aspire-apphost/`,
  so a change that breaks the AppHost's compile fails the `ci` check (PBI 303).
  The TypeScript AppHost keeps the repo in one language,
  and it carries every resource below.
- [ ] **Step 3:
  Declare the resources** in `apphost.mts`:
  - Postgres 17 with a data volume and one database:
    `addPostgres("pg")`,
    then `withImageTag("17")`,
    then `withDataVolume()` on it with a volume name ending in `-data` and unique to the checkout,
    then `addDatabase("factory-db", { databaseName: "factory" })`.
    Aspire's default image is Postgres 18,
    whose async-I/O read path wedged on the ARM64 Docker host:
    backends spun forever in `WaitReadBuffers`,
    ignored cancel,
    and pulled every later page read in with them.
    17 matches the test containers,
    the cell image and Azure.
    The tag comes before `withDataVolume()`,
    which picks the data path from it,
    and the volume is new because 17 can't open an 18 data directory ([aspire.dev](https://aspire.dev/integrations/databases/postgres/postgres-host/)).
    The volume is what keeps items,
    runs and events across restarts,
    because a container with the default session lifetime is disposed of when the AppHost stops ([aspire.dev](https://aspire.dev/app-host/resource-lifetimes/)).
  - The storage emulator with a data volume and blobs:
    `addAzureStorage("storage").runAsEmulator({ configureContainer: async (azurite) => { await azurite.withDataVolume(); } }).addBlobs("blobs")`,
    which runs Azurite ([aspire.dev](https://aspire.dev/integrations/cloud/azure/azure-storage-blobs/azure-storage-blobs-host/)).
  - Secret parameters:
    `claude-oauth-token`,
    `github-project-token`,
    `cell-secret` and `github-webhook-secret`,
    each `addParameter(name, { secret: true })`.
    Values come from user secrets or from environment variables named `Parameters__<name>` with each dash written as a single underscore,
    such as `Parameters__claude_oauth_token` ([aspire.dev](https://aspire.dev/fundamentals/external-parameters/)).
  - Plain parameters:
    `dev-login`,
    the owner's GitHub login;
    `github-app-id`;
    `github-app-key-path`,
    the path to the App's `.pem`,
    which control,
    the cell API and the worker get as `GITHUB_APP_KEY_FILE` and read into `GITHUB_APP_KEY` (issue #207);
    and `claude-token-created-at`,
    the date you ran `claude setup-token`.
  - Aspire keys user secrets by checkout path,
    so every checkout and worktree starts with none,
    and `aspire secret path --apphost <checkout>` names a different file for each.
    On `aspire run` the Aspire dashboard asks for each parameter with no value,
    and its **Save to user secrets** box writes it into that checkout's file (issue #207).
    `pwsh scripts/set-local-secrets.ps1` changes a value later.
    Aspire CLI 17 answers `aspire secret path` with `<profile>\.aspire\secrets\aspire-<hash>\Development.json`,
    so the script saves to `<appdata>\Microsoft\UserSecrets\aspire-<hash>\secrets.json`,
    the file the AppHost reads, and keeps the file's other keys (issue #483).
    It refuses a path inside the checkout and writes nothing then.
  - A `migrate` Node resource,
    `addNodeApp("migrate", "..", "spike/db-probe.ts")`,
    that waits for the database with `waitFor`.
    Task 4 swaps in `src/store/migrate-cli.ts`.
    Aspire gives each Node app an installer resource that runs `npm install` in its folder.
    Both apps share the repo root,
    and two installs there at once fail with `EBUSY` on Windows,
    so `migrate` alone installs.
  - A `control` Node resource that runs after `migrate` exits,
    through `waitForCompletion(migrate)`,
    which the TypeScript AppHost documents as `await operator.waitForCompletion(podinfo);` ([aspire.dev](https://aspire.dev/llms-full.txt)).
    It has `withNpm({ install: false })`,
    and `withHttpEndpoint({ port: 7400, env: "PORT" })`,
    so the port cells use never moves ([aspire.dev](https://aspire.dev/app-host/typescript-apphost/)).
    It runs `spike/hello.ts` until Task 15 swaps in `src/main.ts`.
  - A `keycloak` resource,
    added in step 5a of the control plane redesign (2026-11-07 design,
    §07 and §11,
    PBI 169):
    `addKeycloak("keycloak", { port: 7430 })` with `withRealmImport("./keycloak")` and `withoutHttpsCertificate()`,
    from the `Aspire.Hosting.Keycloak` integration ([aspire.dev](https://aspire.dev/integrations/security/keycloak/)).
    That integration ships only preview builds,
    so `aspire.config.json` pins the preview that matches the SDK version,
    `13.6.4-preview.1.26523.11`,
    not `13.6.4`,
    which has no stable release and fails the package restore.
    It stays on 7430 under `FACTORY_FLOAT_PORTS=1` too,
    because the issuer URL contains the port and users are keyed on the issuer.
    Under `FACTORY_FLOAT_PORTS=1` migrate still asks the running Keycloak for its issuer rather than assume 7430,
    so the seeded owner follows wherever Keycloak answers (step 5c,
    PBI 171).
    It has no data volume,
    so every start imports the realm again.
    The AppHost adds it only when `executionContext().isRunMode()` is true,
    as with the dev login,
    because the realm is a dev identity with a committed password,
    a direct-grant client and no TLS.
    So nothing published from this AppHost carries the dev realm,
    and a published deploy uses whatever identity provider it's configured with.
    `withoutHttpsCertificate()` keeps Keycloak itself on plain http.
    On a machine that trusts the ASP.NET Core developer certificate,
    Aspire otherwise gives Keycloak that certificate,
    and Keycloak serves only HTTPS on 7430,
    where the API's and the BFF's http issuer finds nothing.
    The realm import,
    `aspire-apphost/keycloak/factory-realm.json`,
    holds the `factory` realm with `sslRequired` set to `none` for plain http on localhost.
    It has four parts:
    - The `dashboard` client,
      a public client with PKCE,
      whose redirect URIs,
      web origins and post-logout redirect URIs name only `http://localhost:7400`.
      Until #482 they covered 7403 too,
      so the BFF's move at the cut-over didn't break sign-in,
      but nothing has listened on 7403 since step 9a (#281),
      and anything that later did would be handed people's sign-ins.
      The untagged scenarios in `features/pbi-482-dashboard-client-only-7400.feature` read the realm import.
    - The `factory-e2e` client,
      a public client with direct access grants on,
      so tests get a real token with no browser.
      It's the only client with direct access grants.
      Every other client sets `directAccessGrantsEnabled` to `false`.
    - An audience mapper on each client that puts `factory-api` in access tokens' `aud`.
      The AppHost sets the same value as `API_AUDIENCE` on `control` until the API takes it over in step 6.
    - The test owner `owner`,
      with a fixed local-only password and a fixed id,
      which migrate seeds as an owner (step 5c,
      PBI 171).

    The untagged scenarios in `features/pbi-169-keycloak-local.feature` read the AppHost and the realm import.
    The `@local` ones need Docker and the Aspire CLI,
    so the owner runs them.
  - A `bff` Node resource,
    added in step 7a of the control plane redesign (2026-11-07 design,
    §04,
    §10 and §12,
    PBI 288),
    that runs `src/bff/main.ts` after `migrate` exits.
    It has `withNpm({ install: false })` and `withHttpEndpoint({ port: 7400, env: "PORT" })`,
    on 7403 until step 9a (PBI 281) moved it to 7400,
    and floats under `FACTORY_FLOAT_PORTS=1` like the other services.
    It gets `FACTORY_DB_URI`,
    `OIDC_CLIENT_ID` as `dashboard`,
    `OIDC_SCOPES` as `openid`,
    `BFF_SESSION_KEY` from the secret parameter `bff-session-key`,
    which takes 32 random bytes in base64 such as `openssl rand -base64 32`,
    and `BFF_ORIGIN` built from its own endpoint.
    Under `aspire run` its `OIDC_ISSUER` is the Keycloak realm,
    `http://localhost:7430/realms/factory`,
    its `OIDC_CLIENT_SECRET` is empty because the realm's `dashboard` client is public,
    and it waits for Keycloak.
    Published,
    the issuer and the secret come from the parameters `oidc-issuer` and `oidc-client-secret`.
    The scenarios in `features/pbi-288-bff-entry-point.feature` read the AppHost.
  - Start checks (PBI 205).
    Under `aspire run`,
    `apphost.mts` hands `builder.build().run()` to `runAppHostStart` in `src/apphost/node-start.ts`,
    which runs `startAppHost` from `src/apphost/start.ts` first,
    so the checks finish before any resource starts.
    On `main` it runs `git pull --ff-only` in the repo root and stops on a failed pull with git's stderr.
    The AppHost has loaded `aspire-apphost/apphost.mts` and `src/apphost/` before it pulls,
    so it reads `git rev-parse HEAD` before the pull and,
    after one that succeeds,
    stops the start before any resource starts when `git diff --name-only <before> HEAD -- aspire-apphost/ src/apphost/` lists anything (PBI 957).
    Its message names each listed file and says to run `aspire run` again.
    The checkout stays at the pulled commit, so the next start's pull finds nothing new and the resources start.
    When git can't run that diff, it warns and carries on.
    On any other branch,
    or none,
    it warns and pulls nothing.
    A test run,
    with `FACTORY_FLOAT_PORTS=1` as the BDD suites for PBIs 6,
    89 and 156 start the AppHost,
    runs no git at all,
    so it never moves the checkout or waits on a credential prompt (PBI 208).
    `nodeStartDeps` hands the start the AppHost's `FACTORY_FLOAT_PORTS`.
    Then,
    when `docker version` fails,
    it launches Docker Desktop from where Windows installs it,
    per user and machine-wide,
    polls every 3 seconds and stops after 3 minutes.
    A stopped start prints its message and exits with code 1.
    `apphost.mts` loads the module through a path held in a variable,
    so `tsconfig.apphost.json`,
    rooted in `aspire-apphost/`,
    never compiles `src/`.
    `src/apphost/start.test.ts`, `features/pbi-205-apphost-pull-and-docker.feature` and `features/pbi-957-apphost-change-pulled-stops-the-start.feature` cover the checks against fake git,
    Docker and clock,
    and `src/apphost/node-start.test.ts` covers the real deps.
    Cell image at start (PBI 206).
    `appHostResources()` in `src/apphost/start.ts` lists the resources whose order the start decides:
    `cell-image` waits for nothing,
    and the worker waits for `migrate` and `cell-image`.
    `apphost.mts` mirrors it under `aspire run` with a Node app named `cell-image` that runs `src/apphost/cell-image-main.ts` in the repo root,
    and the worker's `waitForCompletion(cellImage, { exitCode: 0 })`.
    That process runs `buildCellImage` from `src/apphost/cell-image.ts`,
    which reads `git status --porcelain` and,
    when it's empty and `git rev-parse HEAD` succeeds,
    labels the image `org.opencontainers.image.revision=<HEAD>`,
    then runs `docker build --progress=plain -f cell/Dockerfile -t factory-cell:local .` in the repo root,
    streaming each line to the resource's console.
    A non-zero exit,
    or a docker CLI that can't run,
    throws `CellImageFailed`,
    and the process exits with 1.
    `src/apphost/cell-image.test.ts`,
    `src/apphost/start.test.ts`,
    `src/apphost/node-start.test.ts` and `features/pbi-206-apphost-cell-image-resource.feature` cover it.
- [ ] **Step 4:
  Wire the environment.**
  Both `migrate` and `control` get:
  - `FACTORY_ENV=local` and `FACTORY_DEV_LOGIN` from `dev-login`,
    set only when `executionContext().isRunMode()` is true ([aspire.dev](https://aspire.dev/app-host/typescript-apphost/)),
    so nothing published from this AppHost carries them.
  - `FACTORY_DB_URI` from the database's `uriExpression()`,
    a `postgresql://` URI that `pg` reads.
    Passing the database resource itself would give a key-value connection string,
    which `pg` can't parse.

  Under `aspire run`,
  `migrate` also gets `FACTORY_FLOAT_PORTS` as `1` or `0` (step 5c,
  PBI 171).
  Only under `FACTORY_FLOAT_PORTS=1` does it get a reference to `keycloak` through `withReference()`,
  which sets `services__keycloak__http__0` to where Keycloak answers,
  and wait for Keycloak.
  With pinned ports migrate never asks Keycloak,
  so neither it nor control and the worker,
  which wait for migrate,
  wait on Keycloak.

  `control` also gets:
  - `FACTORY_BLOB` from the blob resource's `ConnectionString`.
    For Azurite that string holds a `BlobEndpoint` on `localhost` ([aspire.dev](https://aspire.dev/integrations/cloud/azure/azure-storage-blobs/azure-storage-blobs-connect/)),
    on a port Aspire picks,
    which a cell container can't reach as written.
    Under `aspire run` that string signs with the published `devstoreaccount1` key,
    so PBI 84 builds `FACTORY_BLOB` in the AppHost instead,
    from Azurite's own key and its blob endpoint's port (Task 13).
  - The four secrets as `CLAUDE_CODE_OAUTH_TOKEN`,
    `GITHUB_PROJECT_TOKEN`,
    `CELL_SECRET` and `GITHUB_WEBHOOK_SECRET`,
    plus `GITHUB_APP_ID`,
    `CLAUDE_TOKEN_CREATED_AT`,
    and `GITHUB_APP_KEY_FILE`,
    the `.pem` path that control reads into `GITHUB_APP_KEY` (issue #207).
  - `FACTORY_POLICY_DIR=./policy`.
  - `CELL_IMAGE=factory-cell:local`.
  - `CELL_CONTROL_URL=http://host.docker.internal:7400` and `CELL_BLOB_HOST=host.docker.internal`,
    so cell containers reach the control plane and Azurite through Docker Desktop.
    `CELL_BLOB_HOST` names the host only,
    because Aspire maps Azurite to a port of its own choosing,
    which the connection string carries.
- [ ] **Step 5:
  Register the GitHub App and the project token.**
  - Register the factory GitHub App on the personal account.
    Repository permissions:
    write on contents,
    pull requests and issues,
    read on actions,
    checks,
    commit statuses and metadata.
    No organization permissions.
    Read on actions lets the control plane read a failed GitHub Actions job's log:
    a red main's bug item names the tests that failed through `checkLog` (PBI 255),
    a CI failure on the factory's own commit goes back to Green with them (PBI 292),
    and the cell API hands the waiting stage the log's last lines (PBI 232).
    An App registered before PBI 255 lacks it,
    so the owner adds Actions:
    read in the App's settings and then accepts the new permission on the installation,
    since GitHub holds a changed permission until the installation accepts it.
    Until then each log read gets 403,
    which the control plane logs,
    a red main's bug item names no failing tests,
    and a CI failure goes back to Green with its checks' names and URLs but no failing tests or log lines.
    To re-run a failed GitHub Actions job once before a red CI is charged (PBI 233),
    the App needs write on actions.
    Without it GitHub refuses the re-run with 403,
    and the failure is charged as before,
    with a message saying the check couldn't be re-run.
    Leave its webhook inactive for now,
    because GitHub can't reach a local machine.
    Phase 0a runs on the 5-minute poll,
    and Task 19 turns the webhook on.
  - Register it through GitHub's App Manifest flow,
    since no API creates an App outright.
    A local page posts the manifest to `https://github.com/settings/apps/new`,
    and the owner presses Create.
    GitHub redirects to `localhost` with a code,
    and `gh api -X POST /app-manifests/{code}/conversions` returns the App id,
    private key and webhook secret ([GitHub](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)).
    The private key goes into a `.pem` file,
    which has to stay at that path.
    The App id,
    the file's path and the webhook secret go straight into the AppHost's user secrets,
    under the keys `Parameters:github-app-id`,
    `Parameters:github-app-key-path` and `Parameters:github-webhook-secret`.
  - Install the App on this repo only.
    Record the App id and the installation id.
  - Set `github-project-token` to the owner's `gh` CLI OAuth token,
    read with `gh auth token` and written straight into the user secrets.
    That's the owner's decision on 2026-11-06,
    in place of a `project`-only classic token.
    `gh` can't mint a narrower token,
    since "The minimum required scopes for the token are:
    `repo`,
    `read:org`,
    and `gist`" (`gh auth login --help`),
    so the control plane holds far more than board access,
    which spec §9 records.
    The token has no expiry,
    and neither a new `gh` login nor `gh auth logout` revokes it:
    "This command does not revoke authentication tokens" (`gh auth logout --help`).
    The only way to revoke the control plane's copy is to revoke the GitHub CLI's access in GitHub's settings,
    which signs out every `gh` session.
  - Run `claude setup-token` for the Claude token.
  - Set all five secret parameters,
    `bff-session-key` among them,
    and the four plain ones.
    Aspire prompts for any parameter left without a value:
    "If no value is found,
    the dashboard or CLI prompts for the value" ([aspire.dev](https://aspire.dev/fundamentals/external-parameters/)).
  - **Bot assignment probe.**
    Try to assign the App's bot user to an issue in this repo:
    `gh api repos/<o>/<r>/issues/<n>/assignees -f assignees[]=<app-slug>[bot]` with an installation token.
    Record whether GitHub accepts it.
    Task 6 reads the result.
- [ ] **Step 6:
  Write the spikes.**
  - `spike/db-probe.ts` connects with `FACTORY_DB_URI`,
    adds a row to a `probe_runs` table,
    prints the row count and exits 0.
    The count going up by one across a restart is what proves the data volume.
  - `spike/hello.ts` is a `node:http` server on `PORT` with these routes:
    - `GET /`,
      which returns every request header that starts with `x-ms-client-principal`;
    - `POST /webhooks/github`,
      which verifies `X-Hub-Signature-256` with `crypto.timingSafeEqual` and returns 204 or 401;
    - `POST /internal/cells/ping`,
      which returns 204;
    - `GET /probe/sas`,
      only when `FACTORY_ENV=local`,
      which returns a write-only SAS URL for a new blob signed from `FACTORY_BLOB`,
      with its host name swapped for `CELL_BLOB_HOST`.
      Task 12's `/upload-url` makes the same swap locally;
    - `GET /probe/env`,
      only locally,
      which returns the names of its environment variables and never their values;
    - `GET /probe/runs`,
      only locally,
      which returns the `probe_runs` count.
  - `spike/sdk-oauth.ts` calls `query({ prompt: "Reply with the word ready.", options: { model: "claude-haiku-5-5", maxTurns: 1, settingSources: [] } })` and prints each message's `type`,
    then the result's `subtype`,
    `is_error`,
    `total_cost_usd` and `modelUsage`.
    With the argument `sandbox` it runs the sandbox probe instead:
    `query()` with `sandbox: { enabled: true, failIfUnavailable: true, network: { allowedDomains: ["api.github.com", "github.com", "registry.npmjs.org"], strictAllowlist: true } }`,
    asking it to run `curl -sI https://example.com` and then `curl -sI https://api.github.com`.
- [ ] **Step 7:
  Run it.**
  `aspire run`.
  Expected:
  - The Postgres and Azurite containers are healthy.
  - `migrate` exits 0.
  - `control` serves `spike/hello.ts` on port 7400.

  Stop and start `aspire run` once,
  and confirm `migrate` connects to the same database.
  Record in the spike file the exact env var names each resource received for the database and blobs,
  and whether the TypeScript AppHost carried every resource above.
- [ ] **Step 8:
  Cell container probes.**
  Write `cell/Dockerfile` on `node:26.13.0-bookworm` with `git`,
  `curl`,
  `bubblewrap`,
  `socat` and `tini`,
  and PowerShell 7 as `pwsh` from its release archive for the machine's architecture (#764),
  so the repo's PowerShell scripts and the scenarios that run them work in a cell as on CI's runner.
  `ENTRYPOINT ["/usr/bin/tini", "--"]` makes tini the cell's first process (PBI 486),
  so it collects every process handed to it once it exits and runs the image's `CMD`, the cell's own program.
  Build it for this machine's own architecture:
  `docker build -f cell/Dockerfile -t factory-cell:local .`.
  That image stays local and is never pushed.
  Then,
  from inside a `factory-cell:local` container:
  - `curl -fsS -X POST $CELL_CONTROL_URL/internal/cells/ping`.
    Expected: 204.
  - Fetch `/probe/sas` from the control plane,
    then `curl -fsS -X PUT -H "x-ms-blob-type: BlockBlob" --data hi "<url>"`.
    Expected: 201.
    A SAS signature covers the account,
    container and blob,
    and not the host,
    so the swapped host should still verify.
    That's an inference this probe checks.
  - `spike/sdk-oauth.ts` with `CLAUDE_CODE_OAUTH_TOKEN` passed as `-e CLAUDE_CODE_OAUTH_TOKEN`.
    Expected:
    `subtype: "success"`.
    If the SDK refuses the token,
    run `claude -p "Reply with the word ready." --output-format json` in the same image,
    which §14 names as the fallback,
    and record which one works.
  - `spike/sdk-oauth.ts sandbox`.
    Expected:
    example.com blocked,
    api.github.com allowed.
    If the result is `error_during_execution` because bubblewrap can't start under Docker Desktop,
    record that.
    The egress allowlist then needs another mechanism,
    and locally the owner chose Task 13's egress proxy.
    A direct `bwrap --ro-bind / / --dev /dev true` in the container already fails with "Creating new namespace failed:
    Operation not permitted",
    under the default `docker run` and with `--security-opt seccomp=unconfined` too.
- [ ] **Step 9:
  Record and commit.**
  Write each probe's expected and actual result to `docs/superpowers/spikes/2026-11-local-platform.md`,
  then commit `chore: local platform on Aspire`.

---

### Task 3: State machine

**Files:**
- Create:
  `src/core/states.ts`,
  `src/core/states.test.ts`

**Interfaces:**
- Produces:
  - `type ItemState = "Eligible" | "NotReady" | "Queued" | "InProgress" | "SignOff" | "NeedsInput" | "InReview" | "Accepted" | "Done" | "Failed" | "Abandoned" | "Split" | "FeatureChangeRequest"`
  - `type ItemEvent = "readiness_failed" | "item_edited" | "ready" | "claimed" | "scenarios_written" | "blocked" | "pr_opened" | "changes_requested" | "merged" | "approvals_met" | "dod_verified" | "dod_failed" | "retries_exhausted" | "timed_out" | "lease_expired" | "usage_limited" | "policy_changed" | "requeued" | "reopened_signoff" | "reopened_question" | "criteria_changed" | "withdrawn" | "returned" | "split_filed" | "children_done" | "rechecked" | "rule_change_approved" | "rules_edited" | "feature_change_requested" | "feature_change_decided" | "ci_superseded" | "requeued_merged" | "ci_pending" | "attempt_failed" | "cell_died" | "merged_while_queued" | "stalled" | "ci_finished" | "taken_off_board" | "back_on_board"`.
    `approvals_met` is reserved for Phase 1.
    In Phase 0 a merge is `merged`,
    whether a person made it or the factory did once a person approved (PBI 181).
    `rechecked` moves a Failed item back to Accepted when its re-check no longer charges its merge with breaking main (PBI 369).
    `requeued_merged` moves a Failed item to Accepted when a person re-queues it after its PR merged (PBI 440).
    Only the re-queue fires it,
    never the factory's own re-check.
    `rule_change_approved` moves a NotReady item to Eligible once the owner approves its rule changes,
    and `rules_edited` moves a Queued, InProgress, SignOff, NeedsInput, InReview or FeatureChangeRequest item to Eligible when its rules section no longer reads as approved (PBI 395).
    `attempt_failed` moves an InProgress item to Queued when a stage attempt failed on its push and its failed report ends the claim (PBI 634),
    unless the report makes `PUSH_FAILURES_TO_FAIL` such claims in a row at one stage,
    when `retries_exhausted` moves the item to Failed instead.
    `feature_change_requested` moves an InProgress item to FeatureChangeRequest when a stage after sign-off asks to change a locked feature file (PBI 364).
    An item waiting there takes `withdrawn` to Abandoned,
    `criteria_changed` to Queued,
    `rules_edited` to Eligible
    and `merged` to Accepted,
    as an InProgress item does (PBI 364).
    `merged_while_queued` moves a Queued item to Accepted
    when a person merges its PR while it waits to be claimed at address or pr-review (#596).
    It isn't `merged`,
    since PBI 7's table of the edges `merged` takes leaves Queued out.
    `feature_change_decided` moves a FeatureChangeRequest item to Queued once the Product Owner approves or turns down its request,
    and the run resumes at the stage that asked,
    or for pr-review at the open-pr or address stage it ran under (PBI 365).
    `ci_finished` moves a NeedsInput item to Queued once the poller answers its pending-CI question itself,
    after CI on the commit the question names passed or failed (#964).
  - `function next(from: ItemState, event: ItemEvent): ItemState | null`,
    which returns null for an edge the diagram doesn't draw.
  - `function overrideTo(from: ItemState, to: ItemState): ItemState`,
    which always succeeds.
    The caller logs it as an override event.

- [ ] **Step 1:
  Write the failing table test.**
  It asserts every edge in the spec §5 diagram,
  plus the withdrawal and criteria-change moves that §5's "Backlog changes" bullet describes in prose:

```ts
const edges: [ItemState, ItemEvent, ItemState][] = [
  ["Eligible", "readiness_failed", "NotReady"], ["NotReady", "item_edited", "Eligible"],
  ["NotReady", "policy_changed", "Eligible"],
  ["Eligible", "ready", "Queued"], ["Queued", "claimed", "InProgress"],
  ["SignOff", "claimed", "InProgress"], ["NeedsInput", "claimed", "InProgress"],
  ["InProgress", "scenarios_written", "SignOff"], ["InProgress", "blocked", "NeedsInput"],
  ["InProgress", "pr_opened", "InReview"], ["InReview", "changes_requested", "Queued"],
  ["InReview", "merged", "Accepted"], ["InProgress", "merged", "Accepted"], ["NeedsInput", "merged", "Accepted"],
  ["InReview", "approvals_met", "Accepted"], ["Accepted", "dod_verified", "Done"],
  ["Accepted", "dod_failed", "Failed"], ["InProgress", "retries_exhausted", "Failed"],
  ["NeedsInput", "timed_out", "Abandoned"], ["SignOff", "timed_out", "Abandoned"],
  ["InProgress", "lease_expired", "Queued"], ["InProgress", "usage_limited", "Queued"],
  ["InProgress", "ci_superseded", "Queued"],
  ["InProgress", "ci_pending", "Queued"],
  ["InProgress", "attempt_failed", "Queued"],
  ["NeedsInput", "ci_finished", "Queued"],
  ["InProgress", "cell_died", "Failed"],
  ["InProgress", "stalled", "Queued"],
  ["Queued", "taken_off_board", "NeedsInput"], ["InProgress", "taken_off_board", "NeedsInput"],
  ["InReview", "taken_off_board", "NeedsInput"], ["NeedsInput", "back_on_board", "InReview"],
  ["Failed", "requeued", "Queued"], ["Abandoned", "requeued", "Queued"],
  ["Abandoned", "reopened_signoff", "SignOff"], ["Abandoned", "reopened_question", "NeedsInput"],
  ...(["Queued", "InProgress", "SignOff", "NeedsInput", "InReview", "FeatureChangeRequest"] as const).flatMap((s) => [
    [s, "withdrawn", "Abandoned"], [s, "criteria_changed", "Queued"]] as [ItemState, ItemEvent, ItemState][]),
  ["Eligible", "withdrawn", "Abandoned"], ["NotReady", "withdrawn", "Abandoned"], ["Abandoned", "returned", "Eligible"],
  ["NotReady", "split_filed", "Split"], ["Split", "children_done", "Done"], ["Abandoned", "split_filed", "Split"],
  ["Failed", "rechecked", "Accepted"], ["Failed", "requeued_merged", "Accepted"],
  ["InProgress", "feature_change_requested", "FeatureChangeRequest"], ["FeatureChangeRequest", "merged", "Accepted"],
  ["FeatureChangeRequest", "feature_change_decided", "Queued"],
  ["Queued", "merged_while_queued", "Accepted"],
  ["NotReady", "rule_change_approved", "Eligible"],
  ...(["Queued", "InProgress", "SignOff", "NeedsInput", "InReview", "FeatureChangeRequest"] as const).map((s) => [s, "rules_edited", "Eligible"]),
];
for (const [from, ev, to] of edges) test(`${from} --${ev}--> ${to}`, () => assert.equal(next(from, ev), to));
test("undrawn edge is null", () => assert.equal(next("Done", "claimed"), null));
test("answer alone does not move state", () => assert.equal(next("NeedsInput", "ready"), null));
```

  Every move that needs a cell again goes to Queued,
  or to a waiting state,
  and then through `claimed`,
  because the item holds no slot until it's claimed.
  That covers `changes_requested`,
  `criteria_changed` and `usage_limited`.
  `criteria_changed` starts a new run,
  per Run contract 7.
  The spec draws "SignOff to InProgress" and "NeedsInput to InProgress" directly.
  Here both go through `claimed`,
  and the answer itself is recorded on the `question` row.
  `reopened_signoff` and `reopened_question` return a re-queued Abandoned item to waiting when its question is still open,
  unless a person closed its PR unmerged,
  when the question closes and the item resumes at open-pr (PBI 194).
  Eligible and NotReady also have a `withdrawn` edge to Abandoned,
  and `returned` takes an Abandoned item back to Eligible,
  never to Queued,
  so a withdrawn item that gets its label back meets the readiness gate again (PBI 168).
  `split_filed` takes a NotReady parent whose split is filed to Split (PBI 225).
  Split's one edge out is `children_done`,
  to Done,
  once every child filed for it is Done (PBI 226).
- [ ] **Step 2:
  Run `node --test src/core/states.test.ts`.**
  Expected:
  FAIL,
  module not found.
- [ ] **Step 3:
  Implement `next` and `overrideTo`** in `src/core/states.ts` as a lookup table keyed `` `${from}:${event}` ``.
- [ ] **Step 4:
  Run the test.**
  Expected:
  every case passes.
- [ ] **Step 5:
  Commit** `feat(core): PBI state machine`.

---

### Task 4: Schema and store basics

**Files:**
- Modify:
  `aspire-apphost/apphost.mts`,
  so `migrate` runs `src/store/migrate-cli.ts` in place of `spike/db-probe.ts`.
  In local mode `migrate-cli.ts` still adds a `probe_runs` row,
  so PBI 2's restart scenario keeps passing.
- Create:
  `db/migrations/001_init.sql`,
  `src/store/db.ts`,
  `src/store/items.ts`,
  `src/store/events.ts`,
  `src/store/runs.ts`,
  `src/store/migrate-cli.ts`,
  `src/store/test-db.ts`,
  `src/store/items.test.ts`.
  `migrate-cli.ts` is the migrate entry point,
  for the `migrate` resource locally and the migrate job in Azure.
  It runs `migrate()`,
  then upserts one `repo` row and one `backlog_source` row for each entry in the YAML file at `FACTORY_SOURCES`,
  default `config/sources.yml`,
  and skips that step when the file is absent.
  Each entry names `repo`,
  `installationId`,
  `owner`,
  `projectNumber` and `fieldMap`,
  so a fresh database knows its board without a manual insert.
  An entry may also name `trustedBot`,
  the App's bot login,
  such as `rick-s-software-factory[bot]`.
  Each run writes it to the repo's `trusted_bot`,
  so a changed login replaces the old one.
  An entry without it leaves `trusted_bot` as it was (PBI 95).
  When `FACTORY_APP_PRINCIPAL` is set,
  which only the Azure migrate job does,
  it makes that Entra principal a member of `factory_app` (Task 19).
  Step 1 of the control plane redesign (2026-11-07 design,
  §08) adds one principal setting per service:
  `FACTORY_BFF_PRINCIPAL` maps onto the new `factory_bff` role,
  which reaches only `session`,
  and `FACTORY_API_PRINCIPAL`,
  `FACTORY_WORKER_PRINCIPAL` and `FACTORY_CELL_API_PRINCIPAL` map onto `factory_app`.
  `FACTORY_APP_PRINCIPAL` maps only when none of the four is set.
  Migration `007_additive_schema.sql` adds that step's schema:
  `user.issuer` beside a nullable `provider`,
  with a check that each user has one or the other and a unique `(issuer, subject)`,
  the `session`,
  `outbox`,
  `worker_heartbeat` and `run_file` tables,
  `run.acceptance_criteria`,
  and usage on the outbox's sequence for `factory_app`.
  Nothing reads them yet.
  When `FACTORY_ENV=local` it also upserts the dev owner from `FACTORY_DEV_LOGIN`,
  with provider `dev`,
  the owner role,
  `product_owner` and `github_login` set to the same login,
  so the local dashboard works after every start and the owner's own PR reviews count under Run contract 10.
  Step 5c of the control plane redesign (2026-11-07 design,
  §08,
  PBI 171) adds the Keycloak realm's test owner beside it,
  with or without a dev login:
  an owner keyed by the realm's issuer and the subject the realm import fixes for the user with a password,
  with no provider and no GitHub login.
  A demoted test owner is made an owner again.
  `src/store/keycloak-owner.ts` reads the realm import and works out the issuer.
  With pinned ports the issuer is `http://localhost:7430/realms/factory`,
  and Keycloak isn't asked.
  Under `FACTORY_FLOAT_PORTS=1` it is the `issuer` from the realm's OpenID discovery document at `services__keycloak__http__0`.
  If Keycloak doesn't answer there,
  migrate exits 1 with an error naming Keycloak and seeds no one,
  rather than guess.
  When its first argument is the word `seed-owner`,
  it hands the remaining `key=value` words to `scripts/seed-owner.ts` from Task 15.
  Arguments carry no leading dashes,
  because `az containerapp job start --args` reads any dash-prefixed word as one of its own options.
  It exits 1 on any word it doesn't recognise,
  so a mistyped seed never passes as a plain migration.
  Step 9 (PBI 282) ends the dev owner.
  Locally, migrate works out the Keycloak owner's issuer and subject before it applies the migrations,
  and hands them to `migrate()` as transaction-local settings.
  Migration `025_user_drop_provider.sql` reads them.
  In one transaction it moves the dev owner's GitHub login and every reference to it onto the Keycloak owner,
  deletes the dev owner,
  drops `provider` and makes `issuer` not null.
  Any user it can't move,
  a provider-only user or a dev owner outside a local run,
  stops the migration with an error naming `seed-owner issuer=`.
  The error lists each such user,
  and `seed-owner issuer=<url> subject=<id> replaces=<provider>:<subject>` is the way out,
  one run for each.
  seed-owner applies the migrations before 025 first,
  gives the named user that issuer and subject in place through `factory_rekey_user` from `024_user_rekey.sql`,
  and commits that with the seed before it runs 025,
  so each run makes progress even while another user still stops 025.
  Each fold that deletes a user, 025's of the dev owner or the function's of a provider-only user,
  records the deleted user's id and the user it moved onto in `user_moved` (PBI 489, `024_user_rekey_moved.sql`).
  An event names its human actor by user id and is never rewritten,
  so the activity log, a rule change approval and a feature change decision
  read the actor through `actorJoin` in `src/store/events.ts`,
  and what the deleted user did shows the surviving user's name.
  After the migrations, migrate seeds the Keycloak owner with `FACTORY_DEV_LOGIN` as its GitHub login and as a product owner,
  and no longer upserts a dev owner.
  PBI 485 makes the Keycloak owner a product owner on every local run,
  with or without `FACTORY_DEV_LOGIN`,
  so whoever signs in to a local factory can sign off scenarios.
  A test owner an earlier run left without product owner becomes one on the next run.
  Without a dev login it still has no GitHub login.
  `localOwnerSeed()` in `src/store/migrate-cli.ts` builds the seed's words.
  A published migrate has no `FACTORY_ENV=local`,
  so it seeds no test owner and makes no one a product owner unless `seed-owner` is told `product-owner`.

**Interfaces:**
- Consumes:
  `next`,
  `ItemState`,
  `ItemEvent` from Task 3.
- Produces:
  - `createPool(url?: string): pg.Pool`.
    Locally the caller passes `FACTORY_DB_URI` from Aspire.
    Without a URL it connects as the managed identity,
    using an Entra token from `@azure/identity` `DefaultAzureCredential` with scope `https://ossrdbms-aad.database.windows.net/.default`.
    That path reads `PGHOST`,
    `PGUSER` (the identity's Postgres principal name) and `PGDATABASE`,
    and `DefaultAzureCredential` needs `AZURE_CLIENT_ID` to pick the user-assigned identity.
    Task 19 sets all four,
    on the control app and on the migrate job,
    each for its own identity.
    Every pool it returns has an `error` listener,
    which logs a lost idle connection with its reason and keeps the process running.
    The pool has already dropped that client,
    so the next query opens a fresh connection. pg-pool takes that listener off a client while it is checked out,
    so `createPool` also gives each client its own `error` listener when it connects.
    A connection lost while a client is checked out (`withTx`,
    `migrate`,
    the webhook) is then logged instead of crashing the process.
    The query in flight still rejects,
    and on release the pool drops the dead client because it is no longer queryable.
    That client listener logs only while the client is checked out,
    since the pool listener already logs idle losses (PBI 133).
    Every connection either pool opens sends the startup option `-c jit=off`,
    since the claim order's recursive CTE (PBI 320) crosses Postgres's JIT cost threshold on any table,
    and compiling it cost tens of milliseconds on every scheduler tick.
    `src/store/db.test.ts` checks that a pool's connection shows `jit` off.
  - `migrate(pool): Promise<void>`,
    which applies `db/migrations/*.sql` in name order and tracks them in `schema_migrations`.
  - `withTx<T>(pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T>`,
    plus `runAfterCommit(c, fn)`,
    which queues work that runs only once that transaction commits,
    after the connection is back in the pool,
    and is dropped on rollback.
    A failing job is logged and never turns the committed transaction into an error.
    `runAfterCommit` throws outside `withTx`.
    `transitionItem` and `overrideItem` use it for their console line (PBI 105),
    and `transitionItem` refuses to run outside `withTx` before any write,
    because its row lock and its atomicity depend on that transaction.
  - `appendEvent(c, e: { actor: "agent" | "human" | "system"; actorId: string; itemId: string | null; kind: string; payload: unknown }): Promise<string>`,
    which returns the new event's id.
    It also runs `NOTIFY factory_events`.
  - `writeOutboxRows(c, consumer, eventId: string, itemIds: string[]): Promise<void>` in `src/store/outbox.ts` writes one `outbox` row per item for the event,
    on the caller's transaction,
    and none for no items.
    The consumers are `board_mirror`,
    `decision_announcement` and `comment_commands`.
    Step 3 of the control plane redesign (2026-11-07 design,
    §07,
    PBI 218) has `transitionItem` and `overrideItem` write a board mirror row with their event,
    an applied `decide` a decision announcement row,
    and webhook intake one comment command row per item,
    on any board,
    whose `external_id` a comment names.
    PBI 219's worker handles the rows (see `src/worker/outbox.ts` below).
  - `transitionItem(c, itemId: string, event: ItemEvent, actor: Actor, detail?: Record<string, unknown>): Promise<ItemState>`.
    It throws `IllegalTransition` when `next` returns null.
    It writes `item.state` and the event row in one transaction,
    and applies Run contract 2 to the lease columns.
    `detail` adds fields to the event's payload,
    such as the attempts Task 12 records on `retries_exhausted`.
  - No transition hook exists (PBI 219).
    Board mirroring,
    comment commands and decision announcements all run in the worker from outbox rows.
  - `workOutbox(deps)` in `src/worker/outbox.ts` handles every due outbox row once,
    in `seq` order,
    and returns.
    It takes each row with `for no key update skip locked`.
    A row waits while an earlier row for the same item and consumer is still in the outbox and not set aside,
    so one item's rows run in the order they were written and a failed one holds back only that item.
    A `comment_commands` row also waits while a delivery for its item is still open (PBI 353).
    `writeOutboxRows` takes a shared advisory lock per item (class `COMMENT_INTAKE_LOCK`, 353) before such a row takes its `seq`,
    and `commentIntakeOpen` tries for it without waiting.
    With the lock free,
    the worker looks again for an earlier row of the item's on a fresh snapshot,
    so a later row that commits first still runs after the earlier one.
    A row written during the pass,
    such as the announcement of a decision a comment command made,
    is handled in the same pass.
    Once every effect of a row has succeeded the row is deleted.
    A failed row stays,
    its `attempts` goes up and `next_attempt_at` moves out by `backoffMs`:
    30 seconds,
    doubling up to 30 minutes.
    On its tenth failure (`MAX_ATTEMPTS`) the row gets `failed_at` instead and is set aside:
    it stays in the outbox,
    is never tried again,
    and no longer holds back its item's later rows (PBI 221).
    `runRowEffects(deps, row)` runs one row's effects without deleting it.
    A `board_mirror` row runs `mirror` for its event's `to` and event (`override` for an override).
    A `decision_announcement` row comments `announcement(kind, text)` from the decision event's payload,
    keyed `decision:<event id>`.
    A `comment_commands` row runs `applyComment` for the row's item alone.
    The worker runs `workOutbox` every `OUTBOX_MS` (1 second) as its `working through the outbox` job.
    Migration `016_outbox_cutover.sql` adds `outbox_worker_row (seq)`,
    where `writeOutboxRows` records each row it writes.
    `workOutbox` first deletes,
    unhandled,
    every outbox row not recorded there,
    since a pre-219 process wrote it and its own hooks already acted on it,
    while old and new revisions overlap in a swap.
    Migration `017_outbox_effect.sql` adds `outbox_effect (seq, effect)`,
    whose rows go with their outbox row.
    `mirror` records each board mirror effect there once it succeeds,
    through `recordEffect`,
    and skips the ones `effectsDone` lists,
    so a row handled again after a crash,
    or retried after some of its effects failed,
    sets each status,
    claims,
    releases,
    closes and comments once (PBI 220).
    A record that can't be written fails no call:
    `mirror` logs it as `board mirroring: recording <call> failed for item <id>, row <seq>`
    and counts the call as done,
    so a row whose calls all succeeded is deleted
    and none is made again (PBI 362).
  - `upsertItem(c, item: { sourceId; externalId; title }): Promise<string>`,
    keyed on `(source_id, external_id)`,
    which inserts a new item as Eligible.
    Task 6 widens the input to `FactoryItem`,
    which doesn't exist before it.
  - `startTestDb(): Promise<{ pool: pg.Pool; url: string; stop(opts?: { beforeContainerStop?: () => void }): Promise<void> }>`,
    which uses `@testcontainers/postgresql` with image `postgres:17` and runs `migrate`.
    `stop` ends the pool and waits for every client's socket to close before it stops the database,
    because `pool.end()` resolves while sockets are still closing and Postgres would otherwise end them with 57P01 (#88).
    `beforeContainerStop` runs at that point,
    so a test can check no client is still open.
    When `FACTORY_PG_BIN` is set,
    as it is in a cell (PBI 22,
    Global Constraints),
    it starts no container.
    It runs `initdb` and `pg_ctl` from that directory into a fresh temp directory,
    listening only on a Unix socket there,
    and returns `url` as `postgresql://<user>@/postgres?host=<directory>`,
    which `pg` reads as a socket directory.
    It runs `migrate`,
    and `stop` stops the server and deletes the directory.
    Inside `npm run bdd`,
    it records the server in the run's registry before it starts it,
    the directory `FACTORY_TEST_PG_REGISTRY` names (`src/store/test-db-registry.ts`, PBI 486),
    and `stop` takes the record out.
    Each call gets its own server either way,
    and `stop` drains the pool the same way before stopping either kind.
    It imports `@testcontainers/postgresql` only on the container path,
    because the cell image installs no dev dependencies.
  - `dbTest`,
    the options object every `describe` that calls `startTestDb` passes:
    `{ skip: process.env.FACTORY_DB_TESTS === "skip" && "no Docker daemon here" }`.
    Until PBI 22 this repo's `.factory/` files set the variable for cells.
    After it,
    nothing in the repo sets it,
    and `dbTest` stays only for a machine with neither Docker nor `FACTORY_PG_BIN`.
  - A scenario whose steps need a database is tagged `@db`.
    Until PBI 22,
    this repo's `bdd.run` passes `--tags "not @db and not @local"`,
    so a cell never runs it.
    After it,
    `bdd.run` passes `--tags "not @local"`.
    CI runs every scenario except `@local` ones either way.
  - A scenario that needs Docker,
    the Aspire CLI and the owner's secrets is tagged `@local`,
    such as PBI 2's `aspire run` scenarios.
    Neither a cell nor CI can run it,
    so only the owner's machine does.
    The owner runs every `@local` scenario,
    and the PR records that run,
    whenever a PR adds or changes one or touches `aspire-apphost/`,
    `spike/`,
    `cell/`,
    `Dockerfile`,
    `src/main.ts` or `src/store/migrate-cli.ts`,
    which they exercise.
    Since PBI 185,
    Red expects only the scenarios `bdd.run` selects,
    so an item's `@local` scenarios don't fail its Red in a cell.
    Its other scenarios still prove it red there,
    and the owner's `@local` run covers the rest.
    An item whose every scenario is `@local` still fails Red,
    with "no scenario carrying <tag> runs in the cell",
    so the owner builds it by hand.
    Specify's traceability check still counts `@local` scenarios,
    but since PBI 367 Specify also fails an item when `bdd.run` leaves out every scenario of it that isn't `@regression`,
    or every scenario of one criterion,
    so such a feature fails before sign-off locks it rather than at Red.
    `greenGate` reads the cell's report,
    so it needs every scenario the cell ran to be green,
    and the `@db` ones gate the PR through CI's checks.
    Before PBI 22,
    an item with any `@db` scenario of its own failed Red with "not run in the cell" (Task 10),
    so it waited for PBI 22.
    Since PBI 22 a cell runs `@db` scenarios,
    so they count at Red like any other.
    Red proof never skips a scenario that `bdd.run` selects.

- [ ] **Step 1:
  Write `001_init.sql`** with the §12 tables Phase 0 uses:
  `backlog_source`,
  `repo`,
  `user`,
  `item`,
  `run`,
  `stage_run`,
  `event`,
  `question`,
  `override`,
  `wip_policy` and `policy_result`.
  Use the merged spec's columns,
  plus these Phase 0 columns:
  - `item.held boolean default false`,
    for the hold override.
  - `item.priority int default 0`,
    for factory queue order.
  - `user.product_owner boolean default false`.
    Only product owners sign off scenarios.
  - `user.github_login text unique`,
    which maps item comments to a user.
  - `item.criteria_hash text`,
    the SHA-256 of the acceptance criteria the run started from.
  - `question.reminders_sent int default 0`,
    and `question.closed_at timestamptz`,
    set when a question closes without an answer,
    such as on `criteria_changed`.
    A question is open while both `answer` and `closed_at` are null.
  - `item.backlog_rank numeric`,
    so the scheduler orders by rank as a number,
    not as text.
  - `wip_policy.usage_reserve_at numeric default 0.7` and `wip_policy.usage_paused_until timestamptz`.
  - `run.next_stage text`,
    the resume pointer from Run contract 1.
  - `run.run_number int`,
    counting runs per item,
    for the branch name in Run contract 7.
  - `run.scenarios_sha text` and `run.locked_files text[]`,
    written when Specify posts scenarios.
    `decide` copies `scenarios_sha` into `features_lock_sha` on approve.
  - `run.pr_number int`,
    `run.reviews_seen_at timestamptz` (Run contract 10) and `run.merge_sha text`.
  - `run.resume_at timestamptz`,
    for usage-limit stalls.
  - `run.scenario_notes text[] not null default '{}'`,
    added by `db/migrations/010_scenario_notes.sql` (PBI 152),
    the approving self-review round's scenario notes,
    which `GET /context` returns as `scenarioNotes`.
  - `run.execution_name text`,
    the Container Apps execution.
  - `question.base_failure jsonb`,
    added by `db/migrations/012_question_base_failure.sql` (PBI 215),
    `{ sha, tests, base }` on a question that blames the base commit,
    and null on every other.
    A question asked before PBI 260 has no `base`,
    and the poller reads it as `main`.
  - `stage_run.answered_at timestamptz`,
    added by `db/migrations/035_stage_run_answered_at.sql` (#1102),
    when the owner answered the question the attempt's agent was briefed with,
    and null on an attempt whose brief carried no answer.
  - `question.pending_ci jsonb`,
    added by `db/migrations/033_question_pending_ci.sql` (#941),
    `{ stageId, sha, fixed?, seen?, rerun?, sessionAgain?, results? }` on the pending-CI question,
    the wait the first claim after its answer takes up as its `ciWait`,
    and null on every other.
  - `main_break` and `run.waits_on_branch text`,
    added by `db/migrations/013_main_break.sql` (PBI 255).
    A `main_break` row is a merge commit that broke a branch:
    its repo,
    branch,
    `merge_sha` (unique per repo),
    the charged `item_id` and its `pr_number`,
    `failed_checks` as `[{ name, url, tests }]`,
    the bug item's `bug_external_id` once filed and `bug_item_id` once the poller holds it,
    and `cleared_at` and `cleared_sha` once CI passes on a later commit, or on a re-run of the broken one.
    `cause_comment_due`, added by `db/migrations/035_main_break_cause_comment.sql`, is set as the break clears when its bug item has no run with a `merge_sha`, or isn't linked yet, so its comment waits for the link.
    The tick then comments once on the bug item's issue with `causeStandsComment`,
    naming the green commit and saying the cause still stands,
    keyed `break-cleared:<break id>`,
    and clears the flag, so a comment that fails is retried next tick (#1058).
    The bug item stays where it is.
    A withdrawn bug item, one in Abandoned, gets no comment, and its flag stays set, so it gets the comment if it's re-queued.
    `main_rerun`, added by `db/migrations/039_main_rerun.sql` (#1019), is a check the factory re-ran once on a merge commit on main before recording a break:
    its repo, `merge_sha` and `check_name` as the key,
    the failed first run's `first_url` and the `tests` its log named,
    `requested_at`,
    `refused` when the host didn't re-run it,
    `flaky_filed_at` once the tests of a re-run that passed are filed as flaky,
    and `settled_at` once the merge is charged with the check not passed on its re-run, so a later pass never files its tests as flaky.
    `run.waits_on_branch` names the branch an Accepted item waits on because its merge commit failed only checks its first parent failed too,
    or because a person re-queued the Failed item after its PR merged (PBI 440),
    and is null on every other run.
  - `run.features_missing text[]`,
    added by `db/migrations/024_run_features_missing.sql` (PBI 440).
    It holds the feature files a re-queued merged item's run added or changed that are gone from the branch it waits on,
    at the newest commit there that contains its merge and on which CI passed.
    It's null when none is known to be missing,
    and Run detail says the item's feature files are no longer on main while it's set.
  - `question.closed_note text`,
    added by `db/migrations/013_question_closed_note.sql` (PBI 262),
    why a question closed unanswered,
    such as the factory's merge of the item's PR while it waited in NeedsInput.
    Null otherwise.
  - `stage_run.ci_failure jsonb`,
    added by `db/migrations/014_stage_run_ci_failure.sql` (PBI 292),
    `{ sha, checks: { name, url, failingTests }[], rerunNotes?: string[] }` on a Green attempt the cell reported as fixing a CI failure,
    and on a failed open-pr, address or pr-review attempt that found the item's own CI failure (PBI 315),
    and null on every other.
    Floor and Run detail show it as fixing CI only on a Green row,
    and `/context` reads it off every row for `failedCiHeads`.
    `rerunNotes` are the cell's notes about re-running that commit's checks,
    such as a check GitHub refused to re-run and why,
    carried to a later claim through `failedCiHeads` (PBI 420).
    `POST /stage` takes it as `ciFailure`,
    cutting each string to 500 characters and keeping at most 20 checks, 20 tests a check and 20 re-run notes,
    and gives 400 for one of another shape, a re-run note that isn't a string included.
    Floor and Run detail link each check's `url`,
    so a `url` that doesn't start with the run's repo URL and a slash gets 400,
    or one that doesn't start with `https://github.com/` for a run with no repo yet,
    as a `prUrl` that differs does.
    So a cell can't put a `javascript:` link on the dashboard.
    The views also link only an https URL and show any other check as plain text.
  - `stage_run.retry_carry jsonb`,
    added by `db/migrations/019_stage_run_retry_carry.sql` (PBI 393),
    `{ tried, findings }` on a failed attempt whose cell ended its claim at that attempt boundary,
    under a drain or a restart being prepared,
    or on a green attempt stopped with `ciPending` after Green had spent a try or had findings to brief (PBI 550),
    and null on every other.
    A feature change request the Product Owner turns down sets it on the run's last attempt too,
    as `{ tried: 0, findings }` with the note in one finding (PBI 365).
    `POST /stage` takes it as `retryCarry` on a `failed` report,
    or on a `stopped` one that has `ciPending` (PBI 550),
    and drops it on any other report,
    keeping at most 50 findings of 4,000 characters each,
    and gives 400 for one of another shape,
    or whose `tried` is negative or not a whole number.
    `tried: 0` is taken:
    a first green try briefed with findings,
    as one PR review sent back to Green,
    that stops on running CI carries it (PBI 784).
    `/context` reads it off the next stage's last attempt for `retry`,
    or at open-pr,
    pr-review or address off the run's last attempt when that one is green's or pr-review's (PBI 365).
  - `ci_rerun(run_id, sha, checks text[], requested_at)`,
    primary key `(run_id, sha)`,
    added by `db/migrations/018_ci_rerun.sql` (PBI 233).
    Each row is a commit whose failed checks a cell asked `POST /rerun-checks` to re-run,
    so a commit's checks are re-run once at most across restarts.
  - `run.feature_change jsonb`,
    added by `db/migrations/020_feature_change_request.sql` (PBI 364),
    with FeatureChangeRequest added to `item_state_check`,
    holds the run's feature change request:
    each file's `path`,
    the stage's `reason`,
    its text at the lock commit as `before` and the stage's version as `after`.
    It's null when the run made none.
    The item page shows it while the item is in FeatureChangeRequest.
  - `run.feature_change_reminders smallint not null default 0`,
    added by `db/migrations/022_feature_change_reminders.sql` (PBI 366),
    counts the reminders sent for the run's open feature change request.
    `requestFeatureChange` sets it back to 0.
  - `item_rewrite`,
    added by `db/migrations/023_item_rewrite.sql` (PBI 439),
    holds each rewrite proposed for an item a person wrote,
    one row per `(item_id, text_hash)`:
    the proposed `body`,
    null when the coding model's reply carried none,
    the `current` body it rewrites,
    `proposed_at`,
    and `accepted_at` with `accepted_by`,
    `withdrawn_at`,
    and `rechecked_at` once the worker has checked an accepted one again.
  - `item.rule_changes jsonb`,
    added by `db/migrations/019_item_rule_changes.sql` (PBI 395),
    holds what the item's last readiness check read from its `## Changes the factory's rules` section:
    each entry's `place`,
    `before`,
    `after` and `problem`,
    an empty list for an item with no such section,
    and null until a check has read it.
  - `stage_run.report_ref text`,
    the BDD report a red or green stage uploaded.
  - `db/migrations/012_close_orphaned_attempts.sql` (PBI 239) changes no schema.
    It closes every `started` attempt whose run has a later attempt by `started_at` or has ended,
    setting it to `stopped`,
    with `ended_at` of when the migration ran and the `LEASE_RAN_OUT` message.
    Cells that died before PBI 239 left those rows open.
    The newest attempt of an open run stays started,
    since its cell may still be running.
  - `webhook_delivery(id text primary key, received_at timestamptz)`,
    for dedupe.
  - `backlog_source.owner_type`,
    `owner_login`,
    `project_number` and a unique `url`,
    and `repo.installation_id` with a unique `url`,
    which `migrate-cli.ts` upserts from the sources file.
    `backlog_source.cursor` holds Task 8's poll cursor.
    `backlog_source.board_count`,
    added by `029_board_count.sql`,
    holds how many items Task 8's last board read held (PBI 520).
    `backlog_source.full_count` and `backlog_source.short_cursor`,
    added by `033_short_read_cursor.sql`,
    hold the count of the last read in full and the cursor from before the first short read since it (PBI 578).
    `item.board_missed_at` and `item.off_board_from`,
    added by `033_item_board_miss.sql`,
    hold an item's first board miss and the state a second miss moved it to NeedsInput from (PBI 583).
  - `wip_policy` starts with one row,
    `mode = 'fixed'` and `current_wip = 1`,
    which Task 13 reads.
  - `item.readiness_policy_sha text`,
    for the re-gate in Run contract 11.

  Skip `increment` and `approval`,
  which belong to Phase 1.
  The migration also creates role `factory_app` with the grants Task 19 names.
  Locally the control plane connects as Aspire's database user,
  so the append-only grant is enforced only in Azure.
  The test below checks the grant itself.
  Its `event` grant is `SELECT, INSERT` only.
- [ ] **Step 2:
  Write failing tests** in `items.test.ts` against `startTestDb()`:
  - `transitionItem` moves Eligible to Queued on `ready` and writes exactly one event with `kind = "transition"` and `payload = { from: "Eligible", to: "Queued", event: "ready" }`.
  - `transitionItem` on `Done` with `claimed` throws `IllegalTransition`,
    and both the item and the event table are unchanged.
  - `upsertItem` called twice with the same `(source_id, external_id)` returns the same id.
  - **Generations.**
    A transition out of InProgress raises `lease_generation` by 1 and clears `lease_owner` and `lease_expires`.
    A transition between two non-InProgress states leaves all three untouched.
  - **Append-only.**
    Connected as `factory_app`,
    an `UPDATE event` fails with a permission error.
  - **Migrate entry point.**
    Running `migrate-cli.ts` twice with `FACTORY_ENV=local`,
    `FACTORY_DEV_LOGIN=octo` and a sources file with one entry leaves one `repo` row,
    one `backlog_source` row and one owner `octo` with `product_owner` and `github_login = 'octo'`.
    Without `FACTORY_ENV`,
    it seeds no user.
- [ ] **Step 3:
  Run `node --test src/store/items.test.ts`.**
  Expected:
  FAIL.
- [ ] **Step 4:
  Implement** `db.ts`,
  `events.ts`,
  the item functions in `items.ts`,
  and the empty `runs.ts` exports used later.
- [ ] **Step 5:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 6:
  Commit** `feat(store): schema, transitions and event log`.

---

### Task 5: Leases and claiming

**Files:**
- Create:
  `db/migrations/002_item_blocked_by.sql`,
  which adds `item.blocked_by text[] not null default '{}'`,
  the item's open dependencies by external id.
  Task 8's poller fills it.
- Modify:
  `src/store/items.ts`
- Test:
  `src/store/leases.test.ts`

**Interfaces:**
- Produces:
  - `claimNext(c, owner: string, now: Date): Promise<{ itemId: string; runId: string; generation: number } | null>`
  - `renewLease(c, itemId: string, generation: number, now: Date): Promise<"ok" | "lost">`
  - `expireLeases(c, now: Date): Promise<string[]>`,
    which returns the items it sent back to Queued.
  - `releaseLease(c, itemId: string, generation: number): Promise<void>`
  - Constants `LEASE_RENEW_MS = 60_000` and `LEASE_EXPIRY_MS = 300_000`.

- [ ] **Step 1:
  Write failing tests:**
  - **Claim order.**
    `claimNext` picks the bug item of a `main_break` that still stands before anything else (PBI 255).
    With `bugOnly`, it picks nothing else (PBI 562).
    Then it picks an item that counts as Start now,
    then every item whose own `bug_label` is set,
    or that is a `main_break`'s `bug_item_id`, standing or cleared (#1058),
    then the rest (PBI 514).
    PBI 1080: `CLAIM_KEYS` follows a wider reach than the one that lends priority and the final-stage group, `reach_open`,
    which passes through a Failed dependency too, since a Failed item is still an open dependency.
    So an item that an item with an active `start_now` override depends on, directly or down a chain of open dependencies, counts as Start now (`sn`),
    with `sn_from` naming each such item,
    and an item that an unfinished bug item, a Failed one included, depends on the same way sorts among the bug items (`bug_first`),
    though its own `bug` stays false.
    `openDependencies` lists an item's open dependencies down the chain, each with its state, hold, answer and own open dependencies,
    which Run detail of an item marked Start now shows under "Open dependencies".
    Among the bug items,
    and among the rest,
    it picks the final-stage group first,
    then by claim priority,
    1 first (PBI 320).
    Within one bug label,
    group and claim priority,
    it picks a SignOff or NeedsInput item whose `question` has an answer before any Queued item.
    Then it picks the lowest queue key:
    the `at`, `rank` and `tie` in `value` of the item's latest active `move_up` or `move_down` override,
    or else `issue_created_at` in seconds since 1970,
    `backlog_rank` and the id (PBI 265, PBI 514).
    The item `priority` column no longer counts.
    A move's `value` also names the item it passed,
    as `passed`.
    Once each poll has read the board,
    `keepMovesInPlace` resets the key of a moved item that a change left on the wrong side of the item it passed,
    such as an older issue joining between them,
    so it lands just beside that item again (PBI 311).
    No board change ends a move (PBI 514).
    A move that PBI 311's board check ended earlier keeps `cleared_cause = 'board_order'` (migration 016),
    and Run detail still says so.
    It skips `held` items and items with an open dependency,
    which is any item whose `blocked_by` isn't empty.
    An answered item with a newer open question isn't claimable.
    It moves the claimed item to InProgress through `transitionItem(..., "claimed")`.
  - **Generations.**
    Each claim sets `lease_generation` to the previous value plus 1,
    and `lease_expires = now + 300s`.
    That is the claim half of Run contract 2.
  - **Renewal.**
    `renewLease` with the current generation returns `"ok"` and pushes `lease_expires` out.
    With an older generation it returns `"lost"` and changes nothing.
  - **Expiry.**
    `expireLeases(now + 301s)` returns the item,
    moves it to Queued through `lease_expired`,
    and leaves `run.next_stage` unchanged,
    so a new cell resumes there.
    In the same transaction,
    `closeStartedAttempts` sets every `started` `stage_run` row of the item's open run to `stopped`,
    with `ended_at = now` and the message `LEASE_RAN_OUT`,
    "The cell's lease ran out before it reported this attempt."
    Rows that already ended keep what they had.
    `expireLeases` takes how each expired item's cell exited, by item ID, and `closeStartedAttempts` then writes `deadCellMessage`:
    `LEASE_RAN_OUT`,
    the cell's exit code,
    and the last 100 lines it printed (PBI 719).
    Cell API checks that read the lease message use `saysLeaseRanOut`, which matches either.
    A stopped attempt uses up none of the stage's retries (PBI 239).
    An expired `lease_expires` on an item that isn't InProgress is ignored.
  - **Withdrawal (PBI 574).**
    `transitionItem` moving an InProgress item to Abandoned through `withdrawn`
    calls `closeStartedAttempts` in the same transaction with the message `ITEM_WITHDRAWN`,
    "The item was withdrawn while this attempt ran, so the factory stopped it."
    The attempts end at the transition's `at`, or the database's clock when it has none.
    A lease expiry still writes `LEASE_RAN_OUT`.
  - **Taken off the board (PBI 583).**
    `transitionItem` moving an InProgress item to NeedsInput through `taken_off_board`
    calls `closeStartedAttempts` the same way with the message `ITEM_TAKEN_OFF_BOARD`,
    "The item was taken off the board while this attempt ran, so the factory stopped it."
    Its cell was fenced mid-attempt, so the item's next claim starts that stage fresh
    instead of failing the attempt as stalled.
  - **A cell that keeps dying (PBI 549).**
    Each expiry also counts a death on the item's open run,
    in `run.cell_deaths` and `run.cell_death_stage` (migration `031_run_cell_deaths.sql`):
    the stage of an attempt still started,
    or `run.next_stage` when the cell died before it started one.
    A death at the same stage as the last adds 1,
    and one at another stage counts from 1.
    The `CELL_DEATHS_TO_FAIL`th death in a row,
    the third,
    moves the item to Failed through `cell_died` instead,
    with `stageId` and `deaths` in its payload.
    The cell API's `POST stage` sets the count back to 0 when an attempt ends passed or failed.
    The scheduler's `requeue` override also sets `cell_deaths` back to 0 and clears `cell_death_stage` on the open run
    when it takes the item out of Failed or Abandoned,
    so an item that went to Failed through `cell_died` gets three more deaths before it fails again.
    A claim a restart or a drain ends goes through `endClaimForWrapUp`,
    not `expireLeases`,
    so it leaves the count as it is.
    A claim whose cell reported an attempt `stopped`, or called `POST release`,
    and kept the claim under a pause, the kill switch or an operator's stop leaves it too.
    Both routes set `run.cell_stopped_generation` to the claim's lease generation (migration `032_run_cell_stopped.sql`),
    and `countDeath` counts nothing while it equals the item's `lease_generation`.
    The scheduler's kill switch sets it too (PBI 739):
    before it stops each live cell, the tick writes the claim's generation to the run's `cell_stopped_generation`,
    so neither `countDeath` nor `checkStalls` charges the attempt for an exit the factory caused.
  - **A silent attempt (PBI 739).**
    A live cell renews its lease every minute whether or not its agent writes anything,
    so on #582 a silent green attempt 3 held its item until the lease ran out.
    `stage_run.progress_at` (migration `033_stage_run_progress.sql`) holds the attempt's last progress,
    at the cell API's clock:
    each `started` report for the attempt sets it,
    and so does each transcript upload while the attempt is still started,
    since a transcript upload carries the agent's output.
    A lease renewal leaves it alone.
    The engine's `stageMeter` reports progress by sending the attempt's `started` report again,
    at once on the attempt's first agent message,
    and after that on the first message `PROGRESS_REPORT_MS`, a minute, or more after the last report.
    Its `working()` wraps each step the engine runs itself while an attempt is open:
    every command `runCell` runs, so Green's gate, Red's bdd run and the Definition of Done's `run:` commands,
    each poll's wait in `waitForChecks`, so the in-claim CI re-run wait,
    and each call the cell makes on its `RepoHost` (#1166), which `runCell` wraps in a `Proxy` so a write held for GitHub's rate limit is progress while it waits.
    While the step runs it reports every `PROGRESS_REPORT_MS`,
    and at once when the attempt has reported nothing for that long, counting from its `started` report.
    A step that runs while an agent call is going reports nothing,
    so a silent agent is still failed for a stall, and a hung command is bounded by the repo's command limit.
    `ask` tracks the agent call's open tool calls, by `toolCalls`:
    each `tool_use` id an assistant message opens stays open until a user message's `tool_result` answers it.
    While any is open, the agent is waiting on a tool, such as a test run of the repo's full suite,
    and the call reports every `PROGRESS_REPORT_MS` once the attempt has reported nothing for that long,
    even when the agent made several tool calls at once and some answered first.
    An agent call with no open tool call that writes nothing, such as a model request that hangs, reports nothing.
    Since #1247 the call itself also keeps time for these waits, since the cell's clock may be a test's:
    `runAgent` tells `onWaiting` every `WAIT_BEAT_MS`, a minute, of its `sleep` clock while a tool call is open,
    and while its agent's turn has ended with a background command still running, and once as that wait starts.
    `ask` passes an `onWaiting` that reports when a report is due,
    and `stageMeter` spaces the reports `onWaiting` makes by the cell's `now`, which `runCell` passes as `d.now`.
    Every other report keeps `Date.now()` spacing,
    so a CI wait on a test's fast clock doesn't send a report, which repeats the stage's `started` report, on each poll.
    The transcript uploads keep PBI 209's 15-second spacing.
    `settled()` waits for a report in flight,
    so it lands before the attempt's closing report.
    `checkStalls` in `src/scheduler/stall.ts` runs on every tick, after `expireLeases`.
    It fails each `started` attempt of an InProgress item whose `progress_at` is `STALL_TIMEOUT_MS`,
    10 minutes, or more before `now`,
    or whose cell the launcher's `hasExited` says has exited.
    For such a cell it asks the launcher's `exited` how the cell ended (PBI 719).
    While that's null and the launcher's `watching` says its watch on the cell may still read the exit,
    since Docker can say the cell is gone before the watch has read it,
    the attempt waits for a later tick, and one whose watch never ends is left to the stall timeout.
    Once `exited` answers, the failed attempt's message adds the exit code and the cell's last 100 lines.
    When the watch ended without an exit, as when the cell exited while the worker was down and `--rm` removed it,
    or `docker wait` failed, or the launcher has no `exited`, the attempt is failed at once without them, as before PBI 719.
    The attempt ends `failed` at `now`, with a message that gives a stall and names the timeout,
    or says the cell exited without reporting a result,
    and, when the stage has tries left, a `retry_carry` of the tries spent; an attempt that used up the stage's tries carries none, as the engine's doesn't,
    so a re-queue of the Failed item, or a NeedsInput item resumed, gives the next claim the stage's full tries.
    The tries spent are the claim's, as the engine counts them from the carry `/context` hands the claim:
    this attempt plus the failed attempts in a row before it in the claim, counting back to a passed one, and a stopped attempt spends none.
    An attempt from before the item's latest `claimed` transition ends the count,
    adding the `retry_carry` of the stage's last attempt before the claim, when it holds one.
    Green's tries are the claim's, as the engine's `greenTries` counts them,
    since open-pr, pr-review or address sending the item back to green within the claim spends the same budget:
    every earlier green attempt that wasn't stopped and started at or after the item's latest `claimed` transition counts, a passed one too.
    A green attempt from before that claim ends the count, adding the `retry_carry` of the run's last attempt before the claim
    when that was a failed green one, the only carry the cell API hands green across claims.
    With tries left under the SOP's `retries`, the item goes to Queued through `stalled`;
    with none, a stage whose `on_fail` is `needs_input` asks a question and goes to NeedsInput through `blocked`,
    and any other goes to Failed through `retries_exhausted`, with the stall message as the payload's `question`,
    so the board's comment on the move says the attempt stalled.
    An attempt of a step the SOP doesn't list, such as a base `merge`, has one try,
    and its stall asks a question and goes to NeedsInput through `blocked`,
    as a merge the engine can't finish does, rather than to Failed.
    The worker's fenced launcher in `startWorker` passes the docker launcher's `hasExited`, `exited` and `watching` through,
    so the tick's stall check hears that a cell exited, and how.
    Each of those leaves InProgress, so the lease is cleared and its generation goes up,
    and the stalled cell's next renewal gets `lost`.
    An attempt with no `progress_at` is never checked.
    Nor is one whose run's `cell_stopped_generation` equals the item's `lease_generation`,
    which the kill switch, a cell's `stopped` report or a `POST release` sets:
    its cell's exit was the factory's doing, so the attempt is left to lease expiry,
    which ends it `stopped` and spends no try, even when the kill switch is cleared before the lease runs out.
  - **Concurrency.**
    Two concurrent `claimNext` calls with one Queued item return one claim and one null.
    Use `SELECT ... FOR UPDATE SKIP LOCKED`.
- [ ] **Step 2:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 3:
  Implement** the four functions.
  A claim of an item with no open run creates a `run` row at `understand`,
  numbered one above the item's last run.
  A claim of an item with an open run reuses it,
  and when that run's `next_stage` is `address`,
  it sets `run.reviews_seen_at` to the claim's time (Run contract 10),
  unless the item's last transition is `ci_pending` from address,
  where it leaves the mark the claim that began the address run set (#808).
  `reviewsSeenAtClaim` works the mark out.
  `renewLease` also needs the item to be InProgress.
  `releaseLease` clears `lease_owner` and `lease_expires` for the current generation and leaves the generation alone.
  It skips an InProgress item,
  because one with no `lease_expires` would never expire and never be claimed again.
  Every exit from InProgress already clears the lease through `transitionItem` (Run contract 2),
  so no row the factory writes needs `releaseLease`,
  and Task 12 doesn't call it.
  The scheduler fills `sop_version`,
  `config_sha` and `repo_id` right after the claim,
  in Task 13.
- [ ] **Step 4:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 5:
  Commit** `feat(store): leases with generation fencing`.

---

### Task 6: Adapter interfaces, fake and contract suite

**Files:**
- Create:
  `src/adapters/types.ts`,
  `src/adapters/fake.ts`,
  `src/adapters/contract.ts`,
  `src/adapters/fake.test.ts`

**Interfaces:**
- Produces,
  in `types.ts`:

```ts
export type FactoryItem = { sourceId: string; externalId: string; title: string; body: string;
  acceptanceCriteria: string[]; labels: string[]; status: string; rank: number;
  repo: string | null; fields: Record<string, string>; closed: boolean; updatedAt: string;
  createdAt?: string; orderOnly?: string[] };
// fields holds the values of FieldMap.readinessFields, such as { Size: "8" }, and any field named in orderOnly.
// orderOnly names the fields that come through only to order the claims, such as Priority (PBI 320), and that the
// readiness check doesn't judge. judgedFields(fi) is fields without them: the judge's prompt and readinessItemHash use it.
export type FactoryWebhookEvent =
  | { kind: "item_changed"; externalId: string } | { kind: "pr_merged"; prNumber: number; repo: string; mergeSha: string }
  | { kind: "pr_closed"; prNumber: number; repo: string } | { kind: "checks_completed"; sha: string; repo: string }
  | { kind: "comment"; externalId: string; login: string; body: string; commentId: string }
  | { kind: "review"; prNumber: number; repo: string; state: "changes_requested" | "approved" | "commented"; submittedAt: string; author: string; body: string }
  | { kind: "ignored" };
export interface BacklogAdapter {
  capabilities: { webhooks: boolean };
  listEligible(cursor: string | null): Promise<{ items: FactoryItem[]; cursor: string; board?: FactoryItem[]; since?: (cursor: string | null) => FactoryItem[] }>; // board: every item the read found (PBI 470); since: that read's opted-in items changed since an earlier cursor (PBI 578)
  getItem(externalId: string): Promise<FactoryItem | null>;
  readIssue?(externalId: string, repo: string | null): Promise<{ closed: boolean; labels: string[]; closedAs?: "completed" | "not_planned" | "duplicate"; deleted?: true }>; // the issue itself, read directly (PBI 520), how it was closed (PBI 426), and whether it was deleted (PBI 579)
  openDependencies(externalId: string, repo?: string | null): Promise<string[]>; // given the repo, no board read finds the issue first (PBI 470)
  claim(externalId: string): Promise<void>; release(externalId: string, repo?: string | null): Promise<void>; // release given the repo, as comment (PBI 583)
  comment(externalId: string, body: string, dedupeKey: string, repo?: string | null): Promise<void>; // given the issue's repo, no board read finds the issue first (PBI 583)
  setStatus(externalId: string, status: string): Promise<void>;
  linkPr(externalId: string, prUrl: string): Promise<void>;
  close(externalId: string): Promise<void>;
  fileItem(p: { title: string; body: string; labels: string[]; repo: string | null }, dedupeKey: string): Promise<string>; // files a new item, once per key (PBI 255)
  parseWebhook(headers: Record<string, string>, body: unknown): FactoryWebhookEvent;
}
export interface RepoHost {
  cellToken(repo: string): Promise<{ token: string; expiresAt: string }>;
  openOrUpdatePr(p: { repo: string; branch: string; base: string; title: string; body: string }): Promise<{ number: number; url: string }>;
  checksOnHead(repo: string, prNumber: number): Promise<Exclude<CiStatus, "none">>;
  checksOnSha(repo: string, sha: string): Promise<CiStatus>; // CiStatus is "pending" | "success" | "failure" | "cancelled" | "none"; "none": no check has reported on the sha at all; "cancelled": none failed or still runs and one was cancelled (PBI 423)
  failedChecksOnSha(repo: string, sha: string): Promise<{ name: string; url: string; log: string | null }[]>; // PBI 232: the last 100 log lines, capped as logTail does, for the first LOGGED_CHECKS checks; null after those or when the host can't give it
  pendingChecksOnSha(repo: string, sha: string): Promise<string[]>; // PBI 234: each check run not yet completed, by name, and each pending commit status, by context
  onBranch(repo: string, branch: string, sha: string): Promise<boolean>; // the branch head or one of its ancestors (Task 12)
  commitsAfter(repo: string, branch: string, sha: string): Promise<string[]>; // the branch's first-parent commits after sha, oldest first (PBI 260, also read by PBI 255)
  requestReviewers(repo: string, prNumber: number, fallback: string[]): Promise<string[]>; // CODEOWNERS first
  prState(repo: string, prNumber: number, trustedLogins: string[]): Promise<{ merged: boolean; mergeSha: string | null; open: boolean; mergeable: boolean | null; lastChangesRequestedAt: string | null }>;
  closePr(repo: string, prNumber: number, comment: string): Promise<void>;
  readFile(repo: string, ref: string, path: string): Promise<string | null>;
  commitFiles(p: { repo: string; branch: string; message: string; files: { path: string; text: string }[] }): Promise<string>; // one commit of every file on the branch's head, the ref moved without force, answering the new sha (PBI 365), or the head's when every file already reads the same there (PBI 412)
  defaultBranchSha(repo: string): Promise<string>;
  openReviewComments(repo: string, prNumber: number): Promise<ReviewComment[]>; // every comment in the PR's unresolved review threads, then the standing review summaries (Run contract 10)
  prReviews(repo: string, prNumber: number): Promise<Review[]>; // the PR's submitted reviews, oldest first, so the PR review finds the last round the factory posted (PBI 318)
  mergeView(repo: string, prNumber: number): Promise<MergeView>; // GitHub's mergeable_state, the head, the body and the approvers (PBI 181)
  prCommitMessages(repo: string, prNumber: number): Promise<string[]>; // each of the PR's commits' messages, oldest first, which GitHub's squash body carries; apart from mergeView, so only a merge about to happen reads them (#1132)
  checkRuns(repo: string, sha: string): Promise<CheckRun[]>; // each check run on the sha: { name, status: "pending" | "success" | "failure" | "cancelled", url }, a cancelled run reported as its own status (PBI 255)
  checkLog(repo: string, sha: string, check: string): Promise<string | null>; // the named check's log, or null when the host keeps none (PBI 255)
  firstParent(repo: string, sha: string): Promise<string | null>; // the main commit a merge commit was merged onto (PBI 255)
  holdsCommit?(repo: string, sha: string, ancestor: string): Promise<boolean>; // whether sha holds ancestor, through compare (#1073)
  mergeIntoBranch?(p: { repo: string; branch: string; baseSha: string; headSha: string }): Promise<string>; // the branch moved by force, or created, at a scratch commit with baseSha's tree on baseSha, headSha merged into it through POST /merges, then the branch moved to a commit of the merge's tree with parents baseSha and headSha; answers that commit, so no push lands on baseSha or headSha (#1073)
  branchMerge?(repo: string, branch: string): Promise<{ sha: string; baseSha: string | null; headSha: string | null } | null>; // the tip, and the pair a two-parent tip merged (#1073)
  deleteBranch?(repo: string, branch: string): Promise<void>; // a branch already gone changes nothing (#1073)
  checkAttempts?(repo: string, sha: string, check: string): Promise<number>; // every run of the check on the sha, its re-runs included, through filter=all (#1073)
  mergePr(repo: string, prNumber: number, p: { method: "squash"; headSha: string | null; commitTitle?: string; commitMessage?: string }): Promise<MergeResult>; // a refusal returns { merged: false, reason }, never throws (PBI 181); commitTitle and commitMessage replace GitHub's squash subject and body (#1132)
}
export type MergeView = { mergeState: MergeState; headSha: string | null; body: string; approvedBy: string[]; title?: string }; // approvedBy: each reviewer whose latest review that isn't a plain comment approves; title, the PR's title that GitHub's squash subject carries, is #1132's
export type MergeResult = { merged: true; sha: string } | { merged: false; reason: string };
export type ReviewComment = { threadId: string; path: string | null; line: number | null; author: string; body: string }; // a summary has no path
```

  `contract.ts` exports `backlogContract(name: string, make: () => Promise<ContractTarget>)`,
  where `ContractTarget` is `{ adapter: BacklogAdapter; seed(item: Partial<FactoryItem>): Promise<string>; comments(externalId: string): Promise<string[]> }`.
  `BacklogAdapter` has no method that lists comments,
  so `comments` is how the dedupe case reads them,
  and Task 7's GitHub `make` reads the issue's comments.
  It registers `node:test` cases under the names the PBI 6 scenarios check,
  so a renamed or missing case fails the scenario.
  It also exports `OPT_IN_LABEL = "factory"` and `CLAIM_MARKER = "factory:in-progress"`.

- [ ] **Step 1:
  Write the contract suite.**
  Each case runs against the adapter that `make` returns:
  - `listEligible` returns only open items carrying the opt-in label.
    A closed item,
    such as one the factory closed at Done,
    never comes back as new work.
  - Calling `comment` twice with the same `dedupeKey` leaves one comment,
    which is the spec §10 idempotency rule.
  - `claim` followed by `getItem` shows the factory's in-progress marker,
    and `release` clears it.
  - `setStatus("Done")` round-trips through `getItem().status`.
  - `parseWebhook` on an unknown payload returns `{ kind: "ignored" }` and never throws.
  - `close` followed by `getItem` shows `closed: true`.
- [ ] **Step 2:
  Write `fake.test.ts`**,
  which calls `backlogContract("fake", ...)`.
  Run it.
  Expected:
  FAIL.
- [ ] **Step 3:
  Implement `fake.ts`** as an in-memory map.
  `fakeBacklog()` returns a `ContractTarget`,
  so `fake.test.ts` passes it straight to `backlogContract`.
  Its cursor is a change counter,
  so a `listEligible` from the returned cursor sees only items changed since.
  Its `openDependencies` returns what `setDependencies(externalId, open)` last set for that item,
  and an empty list before that.
  It also exports `fakeRepoHost()`,
  an in-memory `RepoHost` holding PRs,
  checks,
  files and review comments,
  which the tests in Tasks 7 to 17 use.
  Tests set its state directly:
  `prs`,
  `checks` by `repo@sha`,
  `files` by `repo@ref:path`,
  `heads` by repo and `reviewComments` by `repo#number`.
  A review comment marked `resolved: true` sits in a resolved thread,
  so `openReviewComments` leaves it out,
  which is the case Task 7 asserts.
  The backlog stores deep copies,
  so a test's input and the items it reads back never share arrays with the fake's state.
  A new comment bumps the item's `updatedAt`,
  as it does on GitHub,
  so a test sees what a comment does to an `updatedAt` dedupe key.
  The claim marker is a `factory:in-progress` label.
  The bot assignment probe in Task 2 Step 5 decides whether the GitHub adapter also assigns the App.
- [ ] **Step 4:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 5:
  Commit** `feat(adapters): interfaces, fake adapter, contract suite`.

---

### Task 7: GitHub adapters and webhook intake

**Files:**
- Create:
  `src/adapters/github/backlog.ts`,
  `src/adapters/github/backlog.test.ts`,
  `src/adapters/github/repo-host.ts`,
  `src/adapters/github/repo-host.test.ts`,
  `src/adapters/github/backlog.contract.test.ts`,
  `src/adapters/github/timed.ts`,
  `src/adapters/github/timed.test.ts`,
  `src/watcher/webhook.ts`,
  `src/watcher/webhook.test.ts`.
  Callers build each installation's App with `pacedApps` from `src/sources.ts`, on `githubOctokit` from `src/adapters/github/rate-limit.ts` (#1168),
  and the App that signs only as itself with `jwtApp` from the same module,
  so every client an App makes has GitHub's 30-second limit.
  Callers never pass an App `TimedOctokit` itself, since its clients keep to no hold:
  the one App on it is `jwtApp`'s, built on a subclass of `TimedOctokit` that refuses to hand out an installation's client.

**Interfaces:**
- Consumes:
  `BacklogAdapter`,
  `RepoHost` and `backlogContract` from Task 6,
  and `appendEvent` from Task 4.
- Produces:
  - `githubBacklog(cfg: { app: App; installationId: number; owner: { type: "user" | "org"; login: string }; projectToken: string | null; projectNumber: number; fieldMap: FieldMap }): BacklogAdapter`,
    with `capabilities.webhooks = true`.
    It resolves the project's node id once,
    through GraphQL `user(login:)` or `organization(login:)` and `projectV2(number:)`,
    so `config/sources.yml` holds only the number the board's URL shows.
    - **Events.**
      Issue,
      PR,
      check and dependency events come from the App webhook.
      Project item changes come only through the 5-minute poll.
      A user-owned project has no `projects_v2_item` webhook,
      and an organization's names an item node rather than an issue number,
      so `parseWebhook` maps it to `ignored` and the next poll picks the change up.
    - **One board read per poll (PBI 470).**
      Each read pages through the whole board,
      100 items a page.
      `listEligible` hands back every item it found as `board`,
      so the poller reads the board once a poll.
      `openDependencies` given the item's repo asks GitHub about that one issue and pages through no board.
      `readIssue` reads one issue over REST,
      `GET /repos/{owner}/{repo}/issues/{issue_number}`,
      and answers whether it's closed and which labels it carries (PBI 520).
      A closed issue also says how it was closed, from its `state_reason`: completed, not planned or a duplicate (PBI 426).
      One closed before GitHub kept a reason says nothing.
      A deleted issue answers as closed, with no labels and `deleted: true` (PBI 579):
      one GitHub answers 410 Gone or 404 for while `GET /repos/{owner}/{repo}` reads with `has_issues: true`.
      Any other failed read throws: a 404 in a repo that answers 404 too,
      since GitHub answers 404 for a repo the App can no longer see,
      or a 410 or 404 in a repo with Issues turned off,
      since GitHub answers 410 for every issue in such a repo.
      With no repo given or known from the last read, it throws rather than read the board again.
      `claim`,
      `comment`,
      `setStatus` and the adapter's other writes find an item's repo and project item in what the last read saw,
      and read the board again for an item that read didn't see.
      `setStatus` also reads the board again when GitHub refuses the project item the last read saw,
      as it does once an issue is taken off the board and put back with a new project item,
      and writes the one the fresh read finds.
      The issue number is the item's `externalId`,
      so a board holding one number from two repos resolves it to its first copy,
      in the adapter's writes and in the poller's lookups alike.
      A page whose answer holds no project node fails the read with an error that names the board,
      such as `the board acme project 7`,
      and says GitHub's answer had no project,
      never a `TypeError`.
      The poll fails and the next one tries again.
    - **Tokens.**
      Board reads and writes use `projectToken` when `owner.type` is `user`,
      and the App's installation token when it's `org`.
      Issue comments,
      labels and closing go through the App in both cases.
    - **Test.**
      A user-owned config with a null `projectToken` throws at construction,
      naming the missing secret.
  - `githubRepoHost(app: App, installationId: number): RepoHost`,
    used only in the control plane,
    which holds the App key.
    - **`onBranch`.**
      `GET /repos/{o}/{r}/compare/{sha}...{branch}` answers `status: "ahead"` when the branch contains the sha and `"identical"` at its head,
      and `"diverged"` or `"behind"` otherwise,
      so only the first two are true.
      The probe on this repo:
      `compare/5d86133...main` gave `ahead` and `compare/9a850c6...main`,
      a commit only on a factory branch,
      gave `diverged`.
    - **CI on a red main (PBI 255).**
      `checkRuns` reads one page of 100 check runs,
      and a completed run passes when its conclusion is `success`,
      `neutral` or `skipped`.
      It reports a completed run that was `cancelled` as `cancelled`,
      which proves nothing either way,
      since GitHub cancels a push's run when the next push to the branch starts under `concurrency: cancel-in-progress`.
      So a check cancelled on the first parent reads as one that never ran there,
      and a merge that failed it is charged with the break,
      while a merge whose only unpassed runs were cancelled isn't charged and waits on main.
      Any other conclusion,
      `timed_out` for one,
      reads as `failure`.
      `checkLog` finds the named check run on the sha and reads `GET .../actions/jobs/{id}/logs`,
      since a GitHub Actions check run's id is its job's.
      A check another App reports has no such log,
      and GitHub expires old ones,
      so a 404 or 410 reads as null.
      A 403 means the App lacks Actions:
      read,
      so it's thrown,
      and `pollMergedCi` logs it and names no test.
      `firstParent` is `parents[0]` of `GET .../commits/{sha}`.
      `githubBacklog`'s `fileItem` opens an issue in the item's repo with the caller's labels and the board's opt-in label,
      puts `<!-- factory:<dedupeKey> -->` at the top of its body,
      and adds it to the board in the Eligible status,
      or NotReady's.
      A retry finds the App's own issue with that marker through `findIssues` and files none,
      but still adds it to the board.
    - **`commitsAfter` (PBI 260).**
      The same compare,
      `{sha}...{branch}`,
      lists the commits the branch holds after the sha when its `status` is `"ahead"`.
      Any other status,
      or a sha GitHub doesn't know,
      gives an empty list.
      Compare also lists a PR's own commits that came in through a merge commit,
      and their checks come from PR CI,
      so `commitsAfter` keeps only the first-parent line:
      from the head (the newest listed commit that no listed commit has as a parent) it follows each commit's first parent back to the sha,
      and returns that line oldest first.
      Unpaged,
      one compare lists only the 250 oldest commits,
      so when `total_commits` is larger it reads the last two pages of 100 instead,
      which hold the newest.
      `fakeRepoHost` treats its `branches` list as the first-parent line and returns the entries after the sha in it for `repo@branch`,
      and none for a sha that isn't there.
    - **`checksOnSha` and `none`.**
      `none` means `GET .../commits/{sha}/check-runs` and `GET .../commits/{sha}/status` both report `total_count: 0`.
      A `githubRepoHost` that never returns `none` leaves the cell API answering `pending` for good,
      instead of `none` after 10 minutes.
    - **A cancelled run (PBI 423).**
      A completed run whose conclusion is `cancelled` neither failed nor passed,
      in every read of a commit's checks.
      `checksOnSha` answers `failure` when a run failed,
      then `pending` while one still runs
      or while a check suite on the commit that holds a run hasn't completed (#1175),
      then `cancelled` when one was cancelled,
      and `success` only when every run passed,
      was skipped or ended neutral.
      `failedChecksOnSha` and `rerunChecksOnSha` leave a cancelled run out,
      so it's never named or re-run as failed,
      and `ciChecksOnSha` gives it the conclusion `cancelled`.
      `timed_out` and `action_required` still read as `failure`.
      `pollMergedCi` takes a merge commit that reads `cancelled` as one whose only unpassed runs were cancelled,
      so it waits on main uncharged,
      as `compareWithParent`'s `cancelled` does.
    - **An unfinished check suite (#1175).**
      Once every listed run has completed,
      `checksOnSha` reads `GET .../commits/{sha}/check-suites`.
      A suite whose status isn't `completed` and that holds a run,
      by its `latest_check_runs_count` or a listed run's `check_suite.id`,
      makes the commit `pending`,
      since GitHub Actions lists a workflow's later jobs only once its first job ends.
      A suite holding no run,
      such as one an installed app opens and never runs,
      doesn't count.
      So the scheduler doesn't claim an item waiting on that CI,
      and Green's gate ends its attempt through `ci_pending` instead of running the suite in the cell.
    - **`failedChecksOnSha` (PBI 232).**
      A failed check is a check run that completed with a conclusion other than `success`,
      `neutral`,
      `skipped` or `cancelled`,
      as `checksOnSha` reads it.
      Its URL is `html_url`,
      else `details_url`.
      Its log is `GET .../actions/jobs/{id}/logs` by the check run's id,
      which for GitHub Actions is its job's id,
      cut to the last 100 lines by `logTail` in `src/adapters/types.ts`.
      `logTail` cuts a line longer than 500 characters (`FAILED_LOG_LINE_CHARS`) to 500 and ends it in "…".
      When the tail is still over 20,000 characters (`FAILED_LOG_CHARS`),
      it drops whole lines from the start until it fits,
      keeping at least the last line.
      Only the first 5 failed checks (`LOGGED_CHECKS`,
      in `src/adapters/types.ts`,
      shared with the engine) have their log read.
      Every later check gets a null log without a download,
      since the finding shows no log for it.
      Any error there,
      such as a 404 for a check from another CI,
      gives a null log,
      and the check is still named.
  - `cellRepoHost(getToken: () => Promise<string>): Pick<RepoHost, "openOrUpdatePr" | "requestReviewers">`,
    used in the cell with the token from `/github-token`.
    Checks reach the cell only through the cell API,
    per Run contract 6.
  - `verifySignature(secret: string, rawBody: Buffer, header: string | undefined): boolean`
  - `handleWebhook(deps: { pool; secret: string; parse: BacklogAdapter["parseWebhook"] }, req: { headers; rawBody: Buffer }): Promise<{ status: 204 | 401 | 200 | 400 }>`.
    A bad signature,
    or an empty secret,
    gets 401 with nothing written.
    A signed body with no delivery id or no JSON gets 400.
    Otherwise the delivery id and one event of kind `webhook`,
    with payload `{ deliveryId, githubEvent, event }` where `event` is `parse`'s `FactoryWebhookEvent`,
    go in one transaction:
    204 the first time,
    200 and no event for a redelivery.
  - A `comment` dedupe marker counts only in a comment by a bot user,
    so a person can't post a guessable key first and suppress the factory's comment.
- `FieldMap` mirrors the spec:
  `{ acceptanceCriteriaHeading: string; statusField: string; statusFor: Record<ItemState, string | null>; optInLabel: string; sprintField: string | null; readinessFields: string[] }`.
  `readinessFields` names board fields,
  such as Size,
  that the readiness check passes to the judge,
  so `dor.md` can refer to them.
  `statusFor` names the board status for each factory state,
  and a null entry leaves the board alone.
  For example,
  Queued maps to "Todo",
  InProgress,
  SignOff and NeedsInput map to "In Progress",
  InReview maps to "In Review",
  Done maps to "Done",
  and Eligible maps to null.

- [ ] **Step 1:
  Write failing tests:**
  - `verifySignature` returns true for `sha256=` plus the HMAC-SHA256 hex digest of the body.
    It returns false for a one-character change,
    a missing header and a `sha1=` header.
  - Calling `handleWebhook` twice with the same `X-GitHub-Delivery` stores one `webhook_delivery` row and one event.
    The second call returns 200 with no event.
  - `handleWebhook` with a bad signature returns 401 and writes nothing.
  - `cellToken` sends `permissions: { contents: "write", pull_requests: "write", issues: "write" }` and `repositories: [repo]`,
    and the body has no `statuses` or `checks` key.
    Assert this against a stubbed `app.octokit.request`.
  - `parseWebhook` maps an `issue_comment` with action `created` to `{ kind: "comment" }`,
    and a `pull_request_review` with action `submitted` to `{ kind: "review" }` with the review's state lowercased and its author's login.
    A comment or review by any bot user,
    the App's own included,
    maps to `ignored`,
    so the factory never reacts to its own posts.
  - `requestReviewers` returns the CODEOWNERS owners of the changed files when the repo has a CODEOWNERS file,
    and `fallback` when it has none or names nobody but the PR author.
  - `prState` reports `lastChangesRequestedAt` as the `submitted_at` of the newest review in state `CHANGES_REQUESTED` whose author is in `trustedLogins`,
    and null when there is none.
    A newer `CHANGES_REQUESTED` review from a login outside the list leaves it unchanged (Run contract 10).
    So does one with an empty summary whose only comments sit in threads the `trustedBot` opened (PBI 130),
    or in threads resolved by the time it's read (PBI 258).
    So does one its author approved the PR after,
    as `notApprovedOver` decides from each reviewer's newest `APPROVED` review (PBI 490).
    `lastChangesRequested` names that review or thread comment,
    with its author,
    body and submitted time (PBI 258).
    That is the poller's backstop for a missed review webhook,
    under Run contract 10.
  - `openReviewComments` returns every comment,
    with its author,
    from the PR's unresolved review threads,
    and none from resolved ones.
    Assert this against a stubbed GraphQL `reviewThreads` reply that has one resolved and one unresolved thread.
    `fakeRepoHost` from Task 6 passes the same case.
    The control plane uses it to build `/context`'s `trustedComments` (Task 12).
    After the thread comments it adds each standing summary,
    per Run contract 10,
    read from the same query's `reviews`.
    `standingSummaries` in `src/adapters/types.ts` holds that rule once for both adapters,
    and a test covers an approval,
    a later comment-only review,
    a dismissal,
    an empty summary and mixed-case logins.
- [ ] **Step 2:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 3:
  Implement.**
  - `verifySignature` uses `crypto.createHmac` and `crypto.timingSafeEqual` after a length check.
  - The backlog adapter reads Project v2 items through GraphQL `node(id:) { ... on ProjectV2 { items } }`.
  - Acceptance criteria come from the list under the `acceptanceCriteriaHeading` heading in the issue body.
  - Dependencies come from `GET /repos/{o}/{r}/issues/{n}/dependencies/blocked_by`,
    filtered to open issues.
  - `comment` stores the `dedupeKey` as an HTML comment,
    `<!-- factory:KEY -->`,
    and checks for it before posting.
- [ ] **Step 4:
  Run the unit tests.**
  Expected:
  PASS.
- [ ] **Step 5:
  Run the contract suite against GitHub.**
  `backlog.contract.test.ts` calls `backlogContract("github", ...)` against a sandbox Project on your personal account,
  using `github-project-token`,
  and only when `FACTORY_GH_CONTRACT=1` is set.
  It seeds issues in `FACTORY_GH_REPO`,
  a sandbox repo the App is installed on,
  `ricksu978/factory-sandbox`.
  It refuses a repo with a `.factory/config.yml`,
  because the live board auto-adds this repo's `factory` issues,
  and a poller could take test issues as real work.
  Run it with that variable.
  Expected:
  every contract case passes.
- [ ] **Step 6:
  Commit** `feat(github): backlog and repo host adapters, webhook intake`.

---

### Task 8: Poller and watcher loop

**Files:**
- Create:
  `src/watcher/poller.ts`,
  `src/watcher/poller.test.ts`

**Interfaces:**
- Consumes:
  `BacklogAdapter`,
  `upsertItem`,
  `transitionItem`,
  and `gate`,
  `parseRepoConfig` and `loadPolicy` from Task 9.
- Produces:
  `pollOnce(deps: { pool; adapter: BacklogAdapter; repoHost: RepoHost; judge: (item: FactoryItem, dor: Policy) => Promise<string>; sourceId: string }): Promise<{ seen: number; cursor: string }>`.
  It writes the gate's verdicts to `policy_result`,
  and stores `item.readiness_policy_sha` from `readinessSha` over the six raw readiness texts and the readiness logic (Run contract 11),
  which it also passes to `gate` as `ctx.readinessSha`.
  The optional `deps.logic: ReadinessLogic` names that logic and defaults to `readinessLogic()` from `src/agent/run.ts` (PBI 149).
  Also `POLL_INTERVAL_MS = 300_000`.
- Each `pollOnce` does seven things,
  in this order:
  - moves each Abandoned parent split before PBI 225 to Split through `split_filed` (PBI 228):
    one withdrawn from Eligible or NotReady,
    with a split kept for it in `item_split` whose children `filedFromMarkers` finds among its sub-issues.
    The move records those children,
    as PBI 226's does.
    It runs first,
    so step 1 never sends such a parent back to Eligible when its label is back,
    and step 1 skips one whose sub-issues this step couldn't read;
  - lists new and changed eligible items from the cursor.
    The listing is the poll's one board read,
    made before the first step,
    and when the backlog hands back its `board`,
    each later step looks its items up there,
    not through `getItem`,
    and passes `openDependencies` the item's repo from it.
    An issue number on the board twice, from two repos, resolves to its first copy, as the adapter's writes do.
    An item missing from that read isn't withdrawn on that alone (PBI 520):
    step 3 reads its issue through `readIssue`,
    with the repo the item stores,
    and withdraws it only if the issue is closed or has lost the opt-in label.
    A deleted issue counts as closed,
    so its item is withdrawn, its PR closed and its WIP slot freed (PBI 579).
    A read that fails or finds no issue leaves the item put, and the poll logs it.
    A read that holds fewer than 90% of the items in `backlog_source.board_count`,
    the count the last read held,
    throws an error naming both counts before step 0,
    so nothing is withdrawn or closed and the cursor stays put.
    Every read's count is kept in `board_count`,
    a short one's included,
    so a board that really shrank is held to its new count by the next poll.
    A short read, and each read after it that holds fewer than 90% of `full_count`,
    the count of the last read in full,
    keeps the cursor from before the first of them in `short_cursor`,
    since a later read as short as the last moves the cursor past the changes on the pages they left out.
    The first read that holds 90% or more of `full_count` again also lists the opted-in items the read's `since` finds changed since `short_cursor`,
    older than the cursor though they are,
    and once the poll has listed them it clears `short_cursor` and sets `full_count` to that read's count (PBI 578).
    A board that really shrank stays under 90% of `full_count`,
    so a read that holds more than 110% of the last read's count also lists what changed since `short_cursor`,
    and keeps `short_cursor` until a read reaches 90% of `full_count`.
    A board that shrank and holds its new size lists from each poll's cursor alone,
    as does a read within 10% of the last read's count.
    A change made on the board while the poll runs is newer than the cursor the read saves,
    so the next poll lists it (PBI 470);
  - reads `prState` for every InReview item,
    before any withdrawal,
    so a PR merged just before its item closed still counts as a merge;
  - calls `getItem`, or looks in the poll's read, for every item the factory holds in Eligible,
    NotReady,
    Queued,
    InProgress,
    SignOff,
    NeedsInput,
    InReview or FeatureChangeRequest,
    because `listEligible` can't see an item that lost its label or closed.
    An item the poll's read left out is looked up by `readIssue` instead,
    and one whose issue can't be read stays put until the next poll (PBI 520).
    A Queued, InProgress or InReview item left out while its issue is open and labelled has a first miss recorded in `item.board_missed_at` (PBI 583).
    The next poll that leaves it out again posts `offBoardQuestion` on the issue,
    through `comment` with the item's repo and a key on the miss,
    then moves the item to NeedsInput through `taken_off_board`,
    asks the same question there and records the state it left in `item.off_board_from`.
    Leaving InProgress fences the cell, and the PR stays open.
    The move closes the item's started attempts as stopped with `ITEM_TAKEN_OFF_BOARD`,
    so the next claim starts that stage fresh rather than resuming it.
    A read that holds the item clears both columns.
    An item waiting off the board has its question answered with `BACK_ON_BOARD`, `answered_by` left null,
    and goes back to InReview through `back_on_board` when it came from there,
    or waits answered in NeedsInput for `claimNext` at its run's next stage.
    While `off_board_from` is set the item isn't answered for `claimNext`, whoever answered its question,
    and keeps no WIP slot of its own as PR work (PBI 711), though its PR still counts toward review capacity.
    Closing its issue or removing its label withdraws it on the next poll, as for any item.
    Timing out to Abandoned keeps `off_board_from`,
    and so does `reopened_question`, the move back to NeedsInput with the question open again and its clock reset.
    A re-queue makes that move, and so does a late answer on an item that timed out off the board:
    `decide` leaves the question open, resets its `asked_at` and `reminders_sent`,
    and its announcement says the item waits until it's back on the board.
    So no cell claims the item, and a read that holds it again answers the question as above.
    An answer while the item waits off the board is recorded,
    but the next poll that still leaves it out asks the question again (`askAgain`),
    so it stays under Waiting on you with a fresh 5-day limit.
    Any other move out of NeedsInput or Abandoned, or to a state other than Queued, InProgress, InReview or NeedsInput, clears both columns.
    A Split parent's child therefore closes only on its own issue's word;
  - writes `openDependencies` into `item.blocked_by` for every Queued,
    SignOff and NeedsInput item,
    so `claimNext` skips an item while any dependency is open,
    a reopened one included (Task 5);
  - runs `gate` on every Eligible item;
  - moves each Split parent whose filed children are all Done to Done (PBI 226),
    counting a child whose issue was closed as completed as Done, whatever state the factory holds it in (PBI 426),
    and keeps the children it finds for a Split parent with none kept in `split_child`,
    such as one split before PBI 227,
    so Floor and Run detail show it as "Split into" (PBI 227).
- The moves below leave InProgress where the item was running,
  so `transitionItem` fences the old cell per Run contract 2.

- [ ] **Step 1:
  Write failing tests** with the fake adapter:
  - A new labelled item becomes an `item` row in Eligible.
  - An edit to a NotReady item moves it to Eligible through `item_edited`.
  - A Done item that loses its label is left alone.
  - The cursor persists in `backlog_source.cursor`,
    so a second `pollOnce` with no changes upserts nothing.
  - A paused `backlog_source` is skipped.
  - **Dependencies.**
    A Queued item whose `openDependencies` returns `["12"]` gets `blocked_by = {12}`,
    and the next poll,
    with the list empty,
    clears it.
  - **Gate.**
    An Eligible item that passes `gate` moves to Queued through `ready`,
    with `item.blocked_by` set to its `openDependencies` in the same write,
    so a blocked item is never claimable before the next poll reads them (PBI 237).
    One that fails moves to NotReady through `readiness_failed` with a reasons comment.
    The gate's `configValid` comes from `parseRepoConfig` on the repo's `.factory/config.yml` at the default branch.
    Its `dor` comes from `loadPolicy` on the same commit,
    and `dodExists` is whether `loadPolicy(..., "dod")` returned a file.
  - **Criteria change.**
    An InReview item whose criteria now hash differently from `item.criteria_hash` moves to Queued through `criteria_changed`.
    An item waiting in FeatureChangeRequest moves the same way, and so does any item the poller holds Queued or later (PBI 364).
    In the same transaction:
    - `item.criteria_hash` takes the new value,
      so the next poll sees no change and fires nothing more;
    - a new `run` row,
      numbered one above the item's last run,
      starts at `understand` on a new branch,
      per Run contract 7;
    - its PR is closed with a comment,
      and the open question,
      if any,
      closes.

    The item gets a comment saying the scenarios need a new sign-off.
    The same holds from Queued,
    InProgress,
    SignOff and NeedsInput,
    and a second `pollOnce` after the change fires nothing.
  - **Withdrawal.**
    An InProgress item returned by `getItem` with the label gone,
    or with `closed: true`,
    moves to Abandoned through `withdrawn`,
    which fences its cell.
    An InReview item does the same.
    Either way the poller closes the run's PR if it's still open,
    with a comment that names the kept branch,
    since Run contract 8's hook only arrives in Task 12.
  - **Withdrawal before the queue.**
    An Eligible or NotReady item with the label gone,
    or closed,
    moves to Abandoned through `withdrawn` and is never gated.
    Given its label back,
    an item withdrawn from NotReady moves to Eligible through `returned` and is gated in the same poll.
    One withdrawn from Queued stays Abandoned (PBI 168).
  - **Conflict or requested changes.**
    An InReview item whose PR reports `mergeable: false`,
    or a `lastChangesRequestedAt` after `run.reviews_seen_at`,
    moves to Queued through `changes_requested`,
    with `run.next_stage = "address"`.
    Two tests cover the edges:
    - **Addressed review.**
      After address has run,
      a review older than its claim leaves the item in InReview on the next poll.
    - **Review during address.**
      A review submitted while address was running requeues the item on the first poll after it returns to InReview.
    - **Stranger's review.**
      A changes-requested review from a login that maps to no allowlisted user leaves the item in InReview,
      because the poller passes only allowlisted `github_login` values to `prState`.
      The same review from the dev owner's login requeues the item to address.
  - **Policy change.**
    After any readiness input changes on the default branch,
    so `readinessSha` no longer matches `item.readiness_policy_sha`,
    the next `pollOnce` moves every NotReady item to Eligible through `policy_changed`.
    The gate then runs as usual,
    and an item that now passes moves to Queued.
    A repo on the default file gets the same re-gate when a change to `policy/dor.md`,
    `scenarios.md`,
    `pr-review.md` or `risk.md` merges to `main`,
    on the poll after the worker fetches it,
    because the default's sha is the SHA-256 of its text as `main` holds it (PBI 261).
    `policy/` is cell-side,
    so neither process restarts and Floor asks for no restart.
    A deploy that changes the judge's prompt or the split prompt,
    or raises `READINESS_VERSION`,
    re-gates every NotReady item the same way,
    once,
    and a restart with the same logic re-gates nothing (PBI 149).
    Adding a missing `dod.md`,
    or fixing a `pr-review.md` that held a `run:` line,
    re-gates too,
    and posts a fresh comment.
  - **Judge failure.**
    A `judge` that throws,
    as `haikuJudge` does on a usage limit (Task 11),
    leaves that item in Eligible with no comment.
    The same `pollOnce` still gates the other items,
    reads every `prState` and saves its cursor,
    so a limit that lasts days never stops merge or withdrawal detection.
  - **Unanswered split.**
    When `gate` returns an oversized item's split with `splitUnanswered(out.split)` true,
    a coding-model run that failed or threw,
    `pollOnce` throws for that item before `move`,
    so it stays Eligible,
    like a failed judge run,
    and the next poll gates it and asks for the split again.
    The gate has already posted the readiness comment for a not-ready item,
    once per item text and policy (Task 9).
    The test fails the coding model on the first two polls.
    The item stays Eligible after each,
    and the second posts no second "gave no answer" comment,
    though the fake backlog's `comment` bumps `updatedAt` as GitHub does.
    The coding model answers on the third poll,
    which posts one proposal and a readiness comment without the no-answer line,
    and moves the item to NotReady.
  - **Missed merge.**
    An InReview item whose PR reports `merged: true` moves to Accepted through `merged`,
    recording `merge_sha`.
    An InProgress item whose open run has a `pr_number` does the same,
    as the `pr_merged` webhook does in Task 17 when a person merges during address (PBI 142).
    Without this the item stayed InProgress,
    went back to open-pr,
    and every cell failed on the merged branch.
    A NeedsInput item whose open run has a `pr_number` does the same,
    since a run can ask its question after the PR opened,
    and the move closes the item's open question unanswered,
    so the dashboard stops asking for an answer (PBI 194).
    A FeatureChangeRequest item whose open run has a `pr_number` does the same,
    since a person may merge its PR while it waits on the owner (PBI 364).
    A Queued item whose open run has a `pr_number` does the same through `merged_while_queued`,
    since a person may merge its PR while it waits to be claimed at address or pr-review,
    and the scheduler passes such an item over (#596).
    The PRs of all five states are read before withdrawal,
    so a merge that closed the board item still counts as a merge.
  - **Closed PR.**
    An InReview,
    InProgress,
    NeedsInput,
    FeatureChangeRequest or Queued item whose PR reports `open: false` and `merged: false` moves to Abandoned through `withdrawn`,
    as the `pr_closed` webhook does in Task 17.
    Without this,
    Phase 0a,
    which has no webhooks,
    would keep such an item in InReview and in the waiting count for good.
    Only an InReview item goes back to address on a conflict or a requested change,
    so a NeedsInput item whose PR is still open keeps waiting on its question,
    unless it waits on `NO_REVIEW_TEXT` (PBI 305 below).
    A NeedsInput item withdrawn this way keeps its open question,
    and a re-queue closes it and resumes at open-pr (the Re-queue variants in Task 13),
    so the next poll doesn't withdraw it again over the same closed PR (PBI 194).
  - **Base passed (PBI 260).**
    A NeedsInput item that isn't held,
    whose open `needs_input` question carries a `base_failure`,
    is re-queued once CI passes on a newer commit of its base.
    The poller asks `commitsAfter(repo, base, sha)` for the commits after the one the cell failed on and reads `checksOnSha` on up to the 20 newest of them,
    newest first,
    skipping `pending` and `none`,
    and stops at the first that has a verdict:
    `success` answers the question and `failure` leaves it open,
    since the base is red again.
    Each commit's CI is read once per poll.
    CI on the failing commit or an older one,
    a newer commit still pending or failing,
    a pass behind a newer failure,
    or another branch's CI leaves the question open.
    When one passed,
    the poller answers the question in one transaction,
    re-reading the item and question under a lock.
    The answer names that commit and says CI passed on it,
    `decision` is `answer` and `answered_by` stays null,
    since no person gave it.
    The same transaction logs a system event of kind `requeued_after_base_passed` with `{ sha, base, failedSha, questionId }`.
    The item stays in NeedsInput at its `next_stage`,
    and the scheduler claims it as it claims any answered item.
    That claim merges the base,
    even at red, green or self-review with no PR open,
    so the fix reaches the branch and a conflict that arose while it waited goes through the usual merge attempt.
    The answer is `basePassedAnswer` in `src/core/questions.ts`.
    `/context` marks a decision that answered a question with a `base_failure`, the poller's or a person's,
    with `decision.baseFailure`, which makes the claim merge the base (PBI 754).
    A second poll finds the question answered and logs nothing.
    A held item is skipped,
    so the first poll after its release answers it.
    A question with no `base_failure` waits for a person,
    as before.
  - **Pending CI finished (#964).**
    After the base-passed step,
    a NeedsInput item that isn't held,
    whose newest open question is the pending-CI question,
    gets that question answered once CI on the commit it names has finished.
    The commit is `question.pending_ci.sha`,
    or for a question asked before #941 the one `pendingCiShaOf` in `src/core/questions.ts` reads from its body,
    which `pendingCiQuestion` wrote under the flat 60-minute cap or the repo's `ci_pending_minutes`.
    `pendingCiOutcome` reads `checksOnSha` on it:
    `success` is a pass,
    and `failure` is a failure only when `pendingChecksOnSha` names no check still running.
    When `pending_ci.rerun` names a re-run,
    neither counts until `ciChecksOnSha` lists each re-run check as finished and none still shows its old run (#974, #1053).
    Anything else,
    still running,
    only cancelled checks unpassed,
    or a read that throws,
    leaves the question for the next poll.
    The poller then re-reads the item and question under a lock,
    answers with `pendingCiAnswer(sha, outcome)`,
    which names the commit and says CI passed or failed on it,
    with `decision` `answer` and `answered_by` null,
    and moves the item to Queued through `ci_finished`,
    a system transition whose payload holds `{ questionId, sha, outcome, pendingCi }`.
    A question with no `pending_ci` gets `{ stageId, sha }` from the run's `next_stage`,
    so `/context` hands the next claim the wait as its `ciWait` as for a newer question,
    and `claimNext` reads the wait off `ci_finished` as it does off `blocked`.
    That claim goes on as after a pass on the commit,
    or back to green with its failed checks,
    charging no retry for the wait.
    A person's answer, a Hold or another poll that came first wins,
    a held item is answered on the first poll after its release,
    and the item leaves Floor's "Waiting on you" once it's Queued.
    The worker prints `PENDING_CI_ANSWER_LINE` as it starts,
    and the poller logs a line naming the item, the commit and how CI ended each time it answers.
  - **No review text (PBI 305).**
    In step 2,
    a NeedsInput item that isn't held,
    whose open `needs_input` question is `NO_REVIEW_TEXT` ("no trusted review text to address",
    from `src/core/questions.ts`,
    which the address stage threw before PBI 258 made an empty address pass,
    so only an item left waiting on it from then has it),
    is re-queued at address when its PR reports `mergeable: false` or a `lastChangesRequestedAt` after the question's `asked_at`.
    `mergeable: null`,
    GitHub not having worked it out yet,
    isn't a conflict,
    and `prState` already leaves out strangers and threads the factory's own review opened.
    `requeueForAddress` runs one transaction after the PR is read,
    re-reading the item and question under a lock,
    so a person's answer,
    a Hold or another poll that came first wins.
    The answer names the PR and says it conflicts with its base,
    `main` as the cell API's base,
    or that a trusted review asked for changes on it and at what time,
    or both.
    `decision` is `answer` and `answered_by` stays null.
    The run's `next_stage` is set to `address`,
    and the same transaction logs a system event of kind `requeued_for_address` with `{ questionId, prNumber, reason, base }` for a conflict or `{ questionId, prNumber, reason, at }` for a review.
    A PR that both conflicts and has a new review logs one event,
    with `reason: "conflict"` and the review's `at` too.
    The scheduler claims the answered item as it claims any.
    A question on anything else keeps the item waiting,
    as before.
  - **An older "CI failed" question (PBI 317).**
    In the same branch of step 2,
    a NeedsInput item that isn't held,
    whose newest open `needs_input` question passes `olderCiFailedQuestion` from `src/core/questions.ts`,
    is re-queued at green.
    That is a question asked before `CI_TO_GREEN_SINCE`,
    2026-11-15T05:50:19Z,
    when PBI 292 shipped as PR #309,
    whose body passes `onlyCiFailures`:
    "Address failed:" followed by one finding per line,
    `- <text>`,
    each one reading `CI failed on <commit>`,
    perhaps followed by what the commit was.
    Address still asks that same question when CI fails on the addresser's own fix on every retry,
    and that one isn't answered:
    the run blocked before it posted its thread replies,
    so a person's answer,
    which leaves `next_stage` at address,
    reruns address and the replies go out.
    A re-queue to green would skip address and leave the reviewer's threads unanswered,
    and the address claim already set `reviews_seen_at`,
    so the review would never send the item back.
    A question asked after the cutoff by a factory still running pre-PBI 292 code waits for a person,
    as before.
    `requeueForGreen` re-reads the item and question under a lock after the PR is read,
    as `requeueForAddress` does,
    so a person's answer,
    a Hold or another poll that came first wins.
    The answer is `CI_BACK_TO_GREEN`,
    `decision` is `answer` and `answered_by` stays null.
    The run's `next_stage` is set to `green`,
    and the same transaction logs a system event of kind `requeued_for_green` with `{ questionId, prNumber }`.
    A question that names anything besides CI failures keeps the item waiting.
    When the scheduler claims the item,
    the cell gets `CI_BACK_TO_GREEN` back as its decision at `green` with a PR.
    Before it merges the base,
    it reads `GET /ci-checks` on the branch's head as cloned,
    the PR's head now,
    through `ciFailed`,
    so a failure the base shares still blocks on the base.
    Green's first attempt is then reported with that `ciFailure`,
    and its findings are `ciFindings` of the failed checks,
    as for a new failure under PBI 292.
    A head whose CI names no failed check leaves Green with no findings.
  - **The factory's merge.**
    An InReview or NeedsInput item (PBI 262) that isn't held,
    whose PR neither merged,
    closed nor went back to address in this poll,
    and whose board item is still eligible with the criteria it was signed off on (`criteriaHash` matches `criteria_hash`,
    or that is null),
    is merged by the poller when `mergeView` reads `clean`,
    `approvedBy` names at least one allowlisted reviewer (the poller filters it against the same `trusted` logins it uses for requested changes,
    by `loginKey`,
    so a stranger's approval never merges),
    and the body's `## Definition of Done` section holds no unticked line.
    The cell's last Definition of Done check at the PR's head must also fail no line (PBI 985):
    `failedDodAtHead` in `src/watcher/merge.ts` reads the run's `policy_result` rows with `file` `dod` and a `checked_sha`,
    and `decidingDodCheck` picks the check that decides:
    the rows with `checked_sha` the head `mergeView` read when there are any,
    so a line that failed at an older head doesn't hold the merge once the cell has checked the head,
    and otherwise the rows at the commit of the run's newest row,
    so a head no check ran at (a person's push or GitHub's Update branch) doesn't lift a hold until a cell checks it.
    `lastCheckFailures` keeps the failed lines of the chosen rows with the newest `at`,
    since a check's rows share one.
    A line left for the person who merges (`status` `person`) isn't a failure,
    since its unticked box already holds the merge.
    While a line fails,
    the poller neither logs an attempt nor calls `mergePr`,
    the item stays where it is with its question open,
    and `run.merge_withheld`,
    added by `db/migrations/034_run_merge_withheld.sql`,
    holds `prNumber`,
    `headSha` (the PR's head),
    `checkedSha` (the commit the deciding check ran at) and `lines`,
    each failed line's number,
    text and reason.
    The poller writes it only when it changes,
    printing `poller: not merging PR #N while Definition of Done line L fails at its head SHA`,
    or `... fails at CHECKED, the last commit checked, while no check has run at its head SHA` when the two differ,
    and clears it once no line fails at the PR's head.
    `floor` carries it as `merge_withheld` on the item's question or review row under "Waiting on you",
    and the row says the factory won't merge `PR #N` while those lines fail at its head,
    naming each line as `line N` with its text and the head in full;
    when `checkedSha` differs from `headSha`,
    the row says instead that the lines fail at `checkedSha`,
    the last commit checked,
    while no check has run at its head.
    The worker prints `poller: merges no PR while a Definition of Done line fails at its head` as it starts.
    The factory ticks each line it checked,
    so an unticked one is left for the person who merges,
    and a box outside that section never counts.
    A required check pending or failing reads as `blocked` or `unstable`,
    and a trusted review requesting changes sends the item to address first,
    so each holds the merge.
    Before the merge,
    the poller logs a system event of kind `factory_merge_attempt` with `repo`,
    `prNumber`,
    `headSha` and `approvers` in its own committed write,
    and for a NeedsInput item also `waitingIn`,
    `question` and `questionId`,
    naming the question it waits on (PBI 262).
    A merge GitHub made while the call failed (a 5xx or a timeout after the merge,
    or a commit that failed afterwards) then still logs `factory_merged`,
    from the attempt's approvers and,
    for a NeedsInput item,
    its `waitingIn` and `question`,
    with the named question's `closed_note` set as on a direct merge,
    when the poller's merged branch or the `pr_merged` webhook moves the item,
    as long as no `factory_merged` or `factory_merge_refused` for the PR came after the item's latest attempt.
    `mergePr` squash-merges at the head `mergeView` read,
    with the item row locked and its state and hold read again under the lock,
    so a claim or a Hold that lands first stops the merge.
    Just before the merge the poller reads the PR's commits' messages through `prCommitMessages`,
    and sends `commitTitle` and `commitMessage` only when `squashMessage` (`src/core/skip-ci.ts`, #1132) finds a skip-CI marker in the PR's title or a commit's message.
    They are then the message GitHub would write:
    the title with the PR's number,
    and each commit's message as a `* ` item,
    or, for a PR with one commit, that commit's subject with the PR's number and the rest of its message,
    each with `dropSkipMarkers` applied,
    and the poller logs that it sent them.
    `prCommitMessages` leaves out merge commits, as GitHub's squash message does.
    With no marker it sends neither,
    so GitHub writes its own squash message.
    A merge moves the item to Accepted through `merged`,
    records `merge_sha` and logs a system event of kind `factory_merged` with `repo`,
    `prNumber`,
    `mergeSha` and `approvers`,
    the allowlisted approvers only.
    A NeedsInput item's open question closes unanswered on that move,
    as on a person's merge (PBI 194),
    with `closed_note` naming the PR and the merge commit,
    and its `factory_merged` also holds `waitingIn: "NeedsInput"` and `question`,
    the body of the question it waited on.
    An InReview item's holds neither (PBI 262).
    A refusal,
    such as GitHub's "Head branch was modified",
    leaves the item in its state and logs `factory_merge_refused` with `repo`,
    `prNumber` and GitHub's message as `reason`,
    and the next poll tries again.
    An InProgress item is never merged,
    so a run still in pr-review or address finishes first (PBI 181).
    When the repo's config at the base's tip names a `merge_check`,
    `mergeIfReady` first asks `mergeCheck` (`src/watcher/merge-check.ts`) whether the PR may merge (#1073).
    A head `holdsCommit` says holds the base's tip merges as before, once `deleteBranch` has removed any `merge-check/pr-<number>` an earlier check left there,
    and so does every PR on a host without the merge check's calls.
    Otherwise `branchMerge` reads `merge-check/pr-<number>`,
    and when its tip isn't the merge of the PR's current head into the base's current tip,
    `mergeIntoBranch` has GitHub make that merge there through its API,
    never pushing the branch at the base's tip or the head.
    Its scratch commit and GitHub's merge carry `[skip ci]`, so only the last commit, the one with the pair as parents, runs CI,
    and a run that `merge-check.yml`'s `concurrency` rule cancels on the branch's next push lands only on such a last commit from an earlier pair, never reading `cancelled` on main's tip.
    When GitHub can't merge the pair, as on a conflict, `mergeIntoBranch` deletes the branch before it rethrows, and the next poll reads the PR again.
    Once the merge is made, the poller logs
    `poller: PR #<n> in <repo> is behind main, so the merge check "<check>" runs on <sha>, ...`, and the PR waits.
    The check is read on the merge commit with `ciChecksOnSha`,
    and while it lists no check by that name the poller logs, at each poll, the PR, the merge commit and the check it waits for.
    A pass merges the PR at the head the view read, and `mergeIfReady` deletes the branch once `mergePr` answers `merged: true`,
    so a refused merge keeps the pass for the next poll.
    A PR a person merges or closes, or the factory closes, has `dropMergeCheckBranch` delete its `merge-check/pr-<number>` where the poller, the webhook or the factory's close sees it,
    so a check still running then leaves no branch behind.
    A cancelled run has `mergeIntoBranch` merge the same pair again, so GitHub runs the check on a new commit.
    A failure is re-run once through `rerunChecksOnSha`, recorded in `ci_rerun` under the run and the merge commit,
    and once `checkAttempts` counts a second run that finished after the ask, or `RERUN_DEADLINE_MS` has passed with none,
    an InReview item moves to Queued through `changes_requested`,
    with `next_stage` set to `green` and a cause of kind `merge_check_failed` naming the check, the merge commit, the head, the base's tip and the check's output.
    `mergeCheckChangeDetail` stores that output, in the cause and in Green's finding, with `withoutNul` putting U+FFFD in place of each NUL, since Postgres stores no NUL in text or jsonb (#1249).
    `logText` in the GitHub repo host does the same to every job log it reads, so a failing test's name or a failed check's log tail holds no NUL either.
    `mergeCheck` leaves the branch on a failure, and `mergeChecked` in the poller deletes it once `sendBackForMergeCheck` returns,
    so a send-back the store refuses throws, and the next poll reads the same failed merge, asks for no second re-run, and stores it with no new merge of the pair.
    The worker prints `MERGE_CHECK_SEND_BACK_LINE` as it starts, since a send-back is rare.
    An item that isn't InReview, such as a NeedsInput one, stays where it is and keeps the branch,
    so a later poll reads that failed merge again and has GitHub make no new merge for CI to run on.
    The cell API's `/context` hands that event's finding to Green as `retry` until a Green attempt has started since,
    and the claim merges the base, since the PR is open.
    A PR GitHub still reads `unknown` but that meets every other condition has its check started,
    and a pass keeps the branch until a poll reads the PR `clean` and merges it.
    The worker prints `MERGE_CHECK_LINE` as it starts, since the check acts only on a ready PR behind its base.
    `npm run merge-check` (`scripts/merge-check.ts`) is this repo's quick check:
    a cucumber-js dry run of the scenarios in `features/**/*.feature` that CI runs, all but `@local`, with the suite's support code and step definitions,
    which names each step two definitions match with the files that define it,
    and each step no definition matches with the feature files that use it (`src/bdd/ambiguous-steps.ts`),
    and fails on those and on a tree cucumber-js can't load, such as a feature file that doesn't parse.
    Where the tree has a `tsconfig.json` it then runs `npm run typecheck` and `npm test`,
    and it exits 1 when any of the three fails.
    The merge check's scenarios build a scratch tree with no `tsconfig.json`, so they get the dry run alone.
    An item that lost its label,
    closed or changed criteria is left for step 3,
    which closes its PR unmerged.
    Until Phase 1 enforces the risk tiers,
    branch protection's single approval is the bar for every PR,
    whatever its shadow tier.
  - **Abandoned split parent (PBI 228).**
    A parent split by the poller has its `split_filed` event removed and is withdrawn from NotReady to Abandoned,
    as a parent split before PBI 225 was.
    With its label back,
    the next two polls move it to Split once through `split_filed`,
    the judge isn't asked about it,
    and once both children are Done it moves on to Done and is closed.
    It stays Abandoned when one child is missing from its sub-issues,
    or when its last move to Abandoned was a timeout.
  - **Split parent done (PBI 226).**
    A Split parent whose two filed children are Done,
    each with a run whose PR merged,
    gets one comment opening with `SPLIT_DONE_HEADING` that pairs each child with its PR,
    is closed,
    and moves to Done through `children_done`.
    Later polls post no second comment.
    A filed child that's Failed,
    or that the factory doesn't hold,
    keeps the parent Split,
    open and without that comment.
    A sub-issue added by hand doesn't count.
    A child the factory doesn't hold in Done has its issue read with `readIssue`,
    in the repo its URL names,
    and one closed as completed counts as Done,
    whatever state the factory holds it in (PBI 426).
    `closedChildren` in `src/store/splits.ts` marks it `byHand`,
    and `splitDoneComment` lists it as closed by hand,
    with no PR link.
    A child closed as not planned or as a duplicate,
    or whose issue is open,
    counts only as the factory holds it.
    So does one whose issue GitHub answers with 404,
    or with 410 Gone as it does for a deleted issue,
    so an issue GitHub no longer shows doesn't hold back a parent whose children the factory closed.
    Any other failed read,
    such as a 502,
    throws:
    the parent stays Split,
    with no comment,
    and the next poll reads the issue again,
    so one failed read can't close a parent as though a child finished by hand were Not Done.
    A parent whose `split_filed` event recorded no children,
    as one split before PBI 226 did,
    has them found by `filedFromMarkers` in `src/gate/file-split.ts`:
    for each split kept for it in `item_split`,
    newest first,
    the poller looks for each child's split marker in the bodies of the parent's sub-issues that the App opened,
    as `subIssues` lists them,
    with no search of the repo,
    and takes the first split whose children are all found.
    The test drops the children from that event,
    makes the board's `findIssues` find nothing,
    as for children older than the repo's newest 100 issues,
    adds a sub-issue by hand,
    and checks that the parent stays Split while one marked child is Failed,
    then moves to Done with one comment naming both children and their PRs once both are Done.
    A second test removes one marked child from the parent's sub-issues,
    and the parent stays Split with both children Done.
    A poll with no board to look on,
    or a parent with no kept split,
    leaves it Split too.
  - **Split into kept late (PBI 227).**
    A Split parent with no `split_child` rows,
    as one split before PBI 227 or moved to Split without filing,
    gets the children step 5 finds for it kept with `keepSplitChildren`,
    in the order of the split:
    from its `split_filed` event's `children`,
    or,
    when that has none,
    from `filedFromMarkers`,
    so a sub-issue added by hand stays out.
    The test deletes the parent's rows and polls,
    and the rows come back as filed.
    It deletes them again,
    drops the children from the event,
    adds a sub-issue by hand and polls,
    and the same rows come back,
    with the parent still Split.
- [ ] **Step 2:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 3:
  Implement `pollOnce`.**
  The control plane calls it every 5 minutes and also on each `item_changed` webhook event,
  which Task 7's intake stores as an event of kind `webhook` whose `payload.event.kind` is `item_changed`.
  - The eligibility label is `fieldMap.optInLabel` from `backlog_source.field_map`,
    the field Task 7's adapter lists by,
    or `factory` when it's unset.
    An Eligible or NotReady item that lost the label or closed moves to Abandoned through `withdrawn` before the gate runs,
    so it's never gated and leaves Floor's Not ready items under "Waiting on you".
    A listed item that's Abandoned,
    whose last move there was a withdrawal from Eligible or NotReady,
    moves back to Eligible through `returned` and is gated in the same poll.
    One abandoned any other way,
    or withdrawn from Queued or later,
    stays Abandoned (PBI 168).
    `upsertItem` also takes the item's `rank` into `item.backlog_rank`,
    and its `repo` into `item.repo` as `owner/name`,
    or null for a board item in no repo.
    Migration `008_item_repo.sql` adds the column.
    Each item the poll reads back with `getItem` has its `item.repo` refreshed too,
    so an item held from before the column gets its repo from the next poll that reads it,
    whatever its state.
    An item whose read fails keeps what it had (PBI 137).
    `upsertItem` also stores the issue's `createdAt` in `item.issue_created_at`,
    added by migration `011_item_issue_created_at.sql`,
    and an upsert without one keeps what was stored (PBI 187).
  - Every item is handled on its own.
    A failure,
    such as `getItem`,
    `prState` or the judge throwing,
    is logged and that item waits for the next poll,
    while the rest of the poll runs and the cursor is saved.
    An `IllegalTransition` means another poll or a webhook moved the item first,
    and counts as done.
  - A withdrawal or criteria change closes the run's PR before the item moves,
    so a failed close leaves the item where the next poll repeats it.
    When the board item is gone,
    the repo comes from `run.repo_id`.
  - Every NotReady item is checked each poll.
    It moves to Eligible through `item_edited` when `readinessItemHash`,
    over its title,
    body,
    criteria,
    fields and repo,
    differs from `item.readiness_item_hash`,
    which the gate records with `readiness_policy_sha`.
    So a person's edit re-gates it,
    and the factory's own board writes,
    such as `setStatus`,
    don't.
    Open dependencies aren't in the hash,
    since they don't decide readiness (PBI 237):
    a dependency closing re-gates nothing.
    Otherwise it moves through `policy_changed` when `readinessSha` changed.
  - When any listed item fails to go in,
    the cursor isn't saved,
    so the next poll lists it again.
    The rest of the poll still runs.
  - The readiness inputs are read once per repo per poll,
    at the default branch head.
    A repo with no `repo` row is unknown,
    and its items fail the gate's unknown-repo rule.
    A read that fails skips that repo's gating until the next poll.
  - `criteriaHash(criteria)`,
    exported from `poller.ts`,
    is the SHA-256 of the criteria as JSON.
    Task 13 writes `item.criteria_hash` with it,
    and the poller skips the criteria check while it's null.
- [ ] **Step 4:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 5:
  Commit** `feat(watcher): polling with cursor`.

---

### Task 9: Repo config, SOP loader, policy files and readiness gate

**Files:**
- Create:
  `src/config/repo-config.ts`,
  `src/config/sop.ts`,
  `src/gate/readiness.ts`,
  `src/policy/policy.ts`,
  and a `*.test.ts` next to each.
  Also `policy/dor.md`,
  `policy/scenarios.md`,
  `policy/pr-review.md` and `policy/risk.md`.

**Interfaces:**
- Produces:
  - `parseRepoConfig(yamlText: string | null): RepoConfig`,
    where `RepoConfig = { sensitivePaths: string[]; reviewers: string[]; webTools: WebTool[]; bdd: { parse: string; run: string; report: string }; commands: { test: string; lint: string; setup?: string; setupCache?: string }; failedRecheckHours: number; commandTimeoutMinutes?: number }` and `type WebTool = "WebSearch" | "WebFetch"`.
    Defaults:
    `sensitivePaths: []`,
    `reviewers: []` and `webTools: []`,
    read from the YAML key `web_tools`.
    A missing `bdd` or `commands` key throws `ConfigError` naming the key.
    `commands.setup` may be left out,
    and an empty one throws `ConfigError` naming `commands.setup`.
    `commands.setupCache` is the YAML key `commands.setup_cache`, and may be left out (PBI 1076).
    A present one must name a folder under the cell user's home, such as `.npm`,
    relative and with no `..`,
    or it throws `ConfigError` naming `commands.setup_cache`.
    `failedRecheckHours` is the YAML key `failed_recheck_hours`,
    8 (`DEFAULT_FAILED_RECHECK_HOURS`) when it's missing or isn't a number above zero.
    It never throws,
    so a wrong value there can't make the whole config invalid (PBI 369).
    `failedRecheckHours(yamlText)` reads that key alone,
    8 for a null text,
    so the scheduler isn't stopped by a config that's wrong elsewhere.
    `commandTimeoutMinutes` is the YAML key `command_timeout_minutes`,
    15 (`DEFAULT_COMMAND_TIMEOUT_MINUTES`) when it's missing.
    A value that isn't a whole number above zero throws `ConfigError` naming it (PBI 399).
    `liveEvidenceHours` is the YAML key `live_evidence_hours`,
    24 (`DEFAULT_LIVE_EVIDENCE_HOURS`) when it's missing.
    A value that isn't a whole number above zero throws `ConfigError` naming it,
    and the readiness gate's failed config line quotes that error, so it names the key (PBI 960).
    `liveEvidenceHours(yamlText)` reads that key alone, 24 when it's missing or wrong.
    `ciPendingMinutes` is the YAML key `ci_pending_minutes`,
    60 (`DEFAULT_CI_PENDING_MINUTES`) when it's missing,
    and a value that isn't a whole number above zero throws `ConfigError` naming it too (PBI 853).
    `mergeCheck` is the YAML key `merge_check`, trimmed, unset when it's missing,
    and a value that isn't a non-empty string throws `ConfigError` naming it (#1073).
    `mergeCheckName(yamlText)` reads that key alone, null when it's missing or wrong or there's no config.
    The readiness check's reason for an invalid config carries the error's text after "No valid .factory/config.yml in this repo: ",
    so it names the setting that's wrong.
    `ciPendingCapMs(yamlText)` reads that key alone, in milliseconds, 60 minutes for a null text or a wrong value,
    for the scheduler and Floor, which read it from a waiting repo's config.yml on `main` through `RepoHost.readFile`
    only for a wait whose ci_pending transition recorded no `capMinutes`.
    A wait that recorded one is held by that cap, the one its cell waited under.
  - `loadSop(yamlText: string): Sop`,
    which validates stage ids,
    `models.coding` and `models.triage`.
    A stage `model` must name a key in `models`.
    The valid ids are `STAGE_IDS`:
    `understand`,
    `specify`,
    `sign-off`,
    `red`,
    `green`,
    `self-review`,
    `open-pr` and `address`,
    each at most once.
    Those are Task 14's prompts plus `sign-off`,
    which no cell runs.
    A stage's optional `timeout`, such as `90m` or `2h`, must read as whole minutes or hours,
    and `timeoutMinutes` gives it in minutes (#756).
    The engine stops a stage's own agent call still running at that limit, counted from the call's start on the cell's clock,
    and the attempt fails as timed out.
    Inside a stage's retries the next attempt runs, and anywhere else the item is blocked.
    An address attempt whose addresser ends by saying it failed fails too, and nothing it left is pushed or posted.
  - In `src/policy/policy.ts`,
    per Run contract 11:
    - `type Criterion = { index: number; text: string; run: string | null }` and `type Verdict = { index: number; criterion: string; status: "passed" | "failed" | "person"; reason: string }`.
      `person` is valid only in `dod.md`,
      and anywhere else it counts as `failed`.
    - `type Policy = { name: "dor" | "scenarios" | "pr-review" | "risk" | "dod"; source: "repo" | "default"; sha: string; text: string; criteria: Criterion[] }`.
      `criteria` is empty for `scenarios` and `risk`.
    - `loadPolicy(read: (path: string) => Promise<string | null>, name: Policy["name"]): Promise<Policy | null>`.
      `read` returns null only on a 404 and throws on any other error.
      `loadPolicy` returns null only for a missing `dod.md`,
      and throws `PolicyError` when a file other than `dod.md` holds a `run:` line.
    - `parseCriteria(markdown: string): Criterion[]`
    - `parseJudgement(reply: string, policy: Policy): Verdict[]`,
      keyed by index per Run contract 11
    - `readinessSha(texts: Record<"dor" | "scenarios" | "pr-review" | "risk" | "dod" | "config", string | null>): string`,
      which hashes the six texts in that key order,
      each with its byte length in front and `-;` for null,
      per Run contract 11.
      An optional second argument,
      `logic: ReadinessLogic = { judgePrompt: string; version: number; splitPrompt: string }`,
      adds the judge's prompt,
      the version and the split prompt (PBI 159) after the files,
      each length-prefixed,
      and `READINESS_VERSION` is the code's current version (PBI 149).
      The caller reads the raw texts once,
      before any `loadPolicy`,
      so a file that later throws still counts.
  - `gate(item: FactoryItem, ctx: { readinessSha: string; dor: Policy | null; dodExists: boolean; configValid: boolean; repoKnown: boolean; openDeps: string[]; judge: (item: FactoryItem, dor: Policy) => Promise<string>; adapter: BacklogAdapter; policyErrors?: string[] }): Promise<{ ready: boolean; results: Verdict[] }>`.
    `dor` is null when the repo is unknown,
    or when loading it threw,
    and the engine's rules fail the item before any policy is read.
    `adapter` is where the gate posts its comment.
    `policyErrors` holds the message of each `PolicyError` the caller hit loading the five files,
    and each becomes a named reason.
  - Tests pass a fake `judge`.
    The real one,
    `haikuJudge`,
    comes in Task 11.
  - Write the four default files under `policy/`.
    `dor.md` holds three criteria:
    every acceptance criterion can become a Given/When/Then scenario,
    the scope is clear enough to build without guessing,
    and the item fits one Sprint.
    `scenarios.md` holds the spec's business-language rules.
    `pr-review.md` holds the rubric the vendored reviewer used to carry:
    correctness and security,
    what the linked item asks for,
    and following the repo's `AGENTS.md`,
    `CLAUDE.md` or `CONTRIBUTING.md`.
    `risk.md` holds the examples column of the spec's Risk tiers table,
    as guidance.

- [ ] **Step 1:
  Write failing tests:**
  - `parseRepoConfig(null)` throws `ConfigError("bdd")`.
    A repo with no config can't run BDD,
    so it can't be ready.
  - `web_tools: [WebSearch]` gives `webTools: ["WebSearch"]`,
    and `web_tools: [Bash]` throws `ConfigError("web_tools")`,
    so a typo can't widen what a cell may do.
  - `gate` rule checks run first,
    and the judge isn't called when any rule fails.
    Rules:
    - The DoD file is missing:
      "No .factory/dod.md in this repo".
    - The repo config is missing or invalid:
      "No valid .factory/config.yml in this repo".
    - There are zero acceptance criteria.
      The engine keeps this rule because scenarios trace to criteria.
    - The repo is unknown.
  - A judge reply with every criterion passed but `flags: ["asks for credentials"]` makes the item not ready,
    and the results include the flag.
    This is Review Focus 1.
  - A judge reply that doesn't parse fails every criterion with "readiness check output unreadable".
  - **Policy loading.**
    - With no `.factory/dor.md` in the repo,
      `loadPolicy` returns the factory's `policy/dor.md` with `source: "default"`.
    - With one,
      it returns the repo file with `source: "repo"`,
      and none of the default's text.
    - With no `.factory/dod.md`,
      it returns null.
  - **Criteria.**
    - `parseCriteria` on a file with two `- [ ]` lines,
      prose and a nested `- [ ]` returns the two top-level lines only.
    - `` - [ ] E2E suite passes `run: npm run e2e` `` parses with `run: "npm run e2e"`.
    - `` - [ ] Tests pass.
      `run: npm test` `ci: ci` `` parses with `run: "npm test"` and `ci: "ci"` (PBI 229).
  - **Judgement.**
    - `parseJudgement` on a reply that omits index 2 marks criterion 2 failed with "not judged",
      even when the model paraphrased the criterion's text elsewhere.
    - A reply with index 1 both passed and failed records a fail.
  - **Command placement.**
    A `dor.md` holding a `run:` line makes `loadPolicy` throw `PolicyError`,
    and the item stays NotReady with "dor.md:
    run:
    lines are allowed only in dod.md".
  - **Read errors.**
    A `read` that throws a 500 makes `loadPolicy` throw,
    and it never returns the default.
  - **Readiness hash.**
    `readinessSha` changes when any one of the six texts changes,
    including a `pr-review.md` that `loadPolicy` rejects,
    and stays the same when none does.
    A null `dod.md` and an empty `dod.md` give different hashes.
  - **Repo wording.**
    With a repo `dor.md` whose only line is "Has a Size of 5 or less",
    and an item whose readiness field Size is 8,
    the fake judge's failure for that line becomes the item's NotReady comment,
    word for word.
- [ ] **Step 2:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 3:
  Implement.**
  - The gate parses the judge's reply with `parseJudgement`,
    plus a last line `{"flags":[]}`.
    The item is ready only when every `dor.md` criterion passed and `flags` is empty.
    The caller writes every result to `policy_result` with a null `run_id`.
    An engine rule or a flag comes back as a failed verdict with index 0,
    so it sits in the same results and the same comment.
    Every `{"flags":[...]}` line in the reply counts,
    so an echoed empty one can't cancel a real flag.
    A reply with no flags line fails the item as unreadable,
    even when `dor.md` has no criteria.
    The gate comments the failed lines by name,
    in the repo's own words,
    through `ctx.adapter.comment`,
    under `dedupeKey = "readiness:" + item.updatedAt + ":" + ctx.readinessSha`,
    so a re-gate after any readiness input changes posts a new comment.
    The one exception is the comment for an oversized item whose split the coding model didn't answer (below),
    which is keyed on what a factory comment can't move.
    It never edits the item,
    except that filing a split takes the parent's opt-in label off (PBI 144,
    below) and a filed child that fails `dor.md` lines has its body rewritten once (PBI 264,
    below).
    An owner-only failure,
    a readiness flag or a missing App permission (`ownerOnly` in `src/gate/repair.ts`),
    is listed with `ownerAction`'s line saying what the owner has to do.
    `ctx.missingPermissions`,
    each permission the App lacks on the repo by GitHub's name,
    fails the item as an engine rule with criterion `app permission`,
    which raised `READINESS_VERSION` to 3.
    The poller sets it per repo from `repoHost.missingPermissions`,
    which on GitHub reads `GET /repos/{owner}/{repo}/installation` and names each of `CELL_PERMISSIONS` the installation holds below the level asked.
    A repo missing any adds them to its readiness sha,
    so the owner granting one re-gates the items it failed.
  - **Rule changes (PBI 395).**
    `src/gate/rule-changes.ts` parses the item's `## Changes the factory's rules` section into `RuleChange`s,
    one per `### Spec §N` or `### <policy path>` heading,
    each with its `**Before**` and `**After**` quotes.
    `checkRuleChanges` holds each Before to `main` through `ctx.factoryRules`,
    which the poller builds from `PollDeps.factoryRepo`,
    the worker's `factoryRepoAt` over its checkout's remote-tracking refs.
    A spec section's HTML is read as prose,
    a block tag parting words and an inline one not,
    and the Before must appear in it as whole words.
    The judge's last line carries `"rules":[...]`,
    each rule it finds the item changes.
    After the judge,
    an entry with no Before,
    no After or a Before off `main` adds a failed `rule change` verdict naming its section.
    A found rule the section misses fails the `dor.md` line whose text names the factory's rules,
    its reason naming the sections to cover,
    or adds a `rule change` verdict when no line does.
    `judgedRuleNames` reads every place an entry names, each `§N` and each path, as its own rule,
    and keeps a §6 stage's name from an entry such as `§6 address stage`,
    and a few words naming a rule from one such as `§5 NotReady state`,
    so the reason names the stage or rule (PBI 687).
    A found entry that is a plain §7 or §8 is never one to cover, since `isFactoryRule` leaves out WIP and scheduling and the dashboard,
    but one that says more than §7 or §8 and names no other place the engine can read, such as `§7 and the state machine`, is one to cover, through the `rule` that `judgedRuleNames` sets on it, whatever else the judge named and whether or not the item's section holds;
    and when the item has no rules section at all (`rulesSection` is null),
    `onlyOutsideRules` finds every entry of the judge's raw list names §7 or §8 and nothing else,
    and the judge either passed the line or failed it for a reason `namesOtherRule` finds names no other rule,
    the engine sets the rules line to passed with its own reason.
    When every found rule is §7 or §8 and that pass doesn't apply, and no section holds against `main`, each found §7 or §8 is one to cover after all, so the line fails and asks for the section, whatever the judge said of it.
    `entryPlaces` reads a second number after `§N` only under `§§`, and a word as a path only under `policy/` or `.factory/` or as a bare `.md` name,
    and `onlyOutsideRules` and `namesOtherRule` both treat the rules `dor.md` names in words (a stage, the state machine and its states, leases, the scenario lock, red proof, approval counting, path floors, a policy file) as another rule.
    `rewrite`, which `proposeRewrite`, `repairChild` and `checkChildren` all go through,
    then gives the coding model `dor.md` without that line when the whole body has no section and passed it,
    and drops any rules section from the body it returns,
    returning null, so the item's body is left alone, when nothing but that section was there.
    When the section has entries,
    none of them off,
    and it covers every found rule,
    the engine sets that line to passed with its own reason whatever the judge said of it (PBI 414),
    so a judge that fails it for a missing approval leaves the item waiting for the approval instead,
    and an approved item goes on.
    When everything else passed and the section's `ruleChangesHash` isn't `ctx.ruleApproval`,
    the latest approval's hash,
    a failed `rule change approval` verdict leaves the item waiting.
    The poller stores what the gate read as `item.rule_changes` in the move's transaction,
    and the readiness comment key gains `:rules-approved` once the approval matches.
    Step 3 moves a Queued or later item through `rules_edited` when its parsed section is non-empty and its hash isn't the approved one,
    or when it has no section but the last readiness check stored rule changes,
    so deleting an approved section has the judge check the item again.
    That check stores no rule changes,
    so the next poll leaves the item Queued.
    The same holds for an InProgress, SignOff, NeedsInput, InReview or FeatureChangeRequest item:
    step 3 closes its open PR, then ends its open run with outcome `rules_edited` and closes its open questions in the move's transaction,
    and step 2 doesn't merge the PR of an item whose rules section no longer reads as approved,
    so nothing built from the edited section ships.
    #638: `GET /internal/cells/:runId/context` hands the cell the item's body as `itemBody`, read from the board item, only while its rules section's hash is the one the owner last approved,
    and `src/cell/approved-text.ts` gives Green's and the PR addresser's briefs an `## Owner-approved text` block,
    one `### <label>` entry per heading with its After exactly as the item gives it, its quote lines kept (`ruleChangeAfters`),
    and a `## Using approved wording` section that says owner-approved text is used word for word, never split or added to, and reported when it can't be used as written.
    `missingApprovedText` holds each After to the spec section or policy file in the cell's work tree with `placeHolds`,
    read as a Before is read,
    and `missingTextBlock` puts each one the branch lacks under `## Owner-approved text the branch lacks` in the self-reviewer's and the PR addresser's briefs,
    asking for a finding or a fix and saying the branch keeps `main`'s newer words where `main` changed the same sentence after the approval and adds what the After adds.
    The block doesn't change how self-review passes.
    Holding the section's Before to `main` and holding an item that changes the rules for the owner are engine rules,
    so PBI 395 raised `READINESS_VERSION` to 4.
    The engine passing the rules line (PBI 414) is an engine rule too,
    so PBI 414 raised `READINESS_VERSION` to 5.
    PBI 687's pass for a §7 or §8 item is one too,
    so `READINESS_VERSION` is 6,
    and each raise re-checks every NotReady item under the new rules.
    This repo's `.factory/dor.md` rules line says that what a stage does is what its row in the §6 stage table says, so a change leaving every row's words true, such as what a stage records, logs or shows, or the wording of an agent's brief, changes no rule (PBI 604).
    It's policy text, not engine logic,
    so `READINESS_VERSION` stays as it is,
    and the new text changes the readiness sha, which re-checks the repo's NotReady items.
  - **Oversized items (PBI 143).**
    The judge's last line is `{"flags":[...],"oversized":true|false}`.
    The gate reads `oversized` from the last flags line,
    and only a literal `true` counts.
    It never becomes a verdict,
    so it can't fail the item.
    `gate` returns `oversized` and `split`.
    With `ctx.split` set and the item oversized,
    `proposeSplit` in `src/gate/split.ts` runs the SOP's `models.coding` in judge mode,
    with `maxTurns: 1` and a 2-minute timeout.
    It asks for one JSON line `{"children":[{"title","body","criteria":[...],"needs":[...]}]}`.
    The gate passes `ctx.dor`,
    the `dor.md` the judge was given (the repo's own or the factory default),
    to `proposeSplit`,
    and `splitPrompt(item, dor)` carries its text and each criterion as a JSON line,
    as `judgePrompt` does,
    and asks for each child's body to meet every criterion.
    It also asks each child's body to name the parent and cite every spec section or plan task that child itself implements or changes,
    even when the parent's body doesn't cite it (PBI 202).
    `checkSplit` accepts only 2 to 4 children,
    each with a title (its whitespace,
    newlines included,
    collapsed to single spaces,
    since it becomes a heading),
    a body,
    at least one criterion and a `needs` list naming earlier children only,
    with every parent criterion going to exactly one child.
    A valid split is posted as its own comment,
    opening with `SPLIT_HEADING`,
    under `dedupeKey = "split:" + splitKey(item, split)`,
    which is `itemTextHash(item)`,
    a colon and the SHA-256 of the prompt the coding model gets for the item,
    rendered with `TEMPLATE_DOR` in place of the team's `dor.md` (PBI 202),
    so a policy change,
    `dor.md` included,
    or a board write posts no second proposal,
    and a new split prompt posts one fresh proposal (PBI 159).
    When filing keeps splits in the database (`ctx.split.file` and `ctx.splits` set),
    the key is `"split:" + itemTextHash(item)` alone,
    from the first gate that saves the split:
    a saved split is never replaced,
    so a new prompt would only post the same children again.
    `split.prompt(item, dor)`,
    unset in `main.ts`,
    renders that prompt in place of `splitPrompt`,
    and must match `logic.splitPrompt`,
    which the readiness sha covers.
    The deploy that ships PBI 159 changes both the sha and the key,
    so each NotReady oversized item gets one more proposal,
    once.
    An invalid split,
    an unreadable reply or a failed run posts none,
    and a not-ready item's readiness comment says "a split couldn't be proposed because" and the reason.
    For a failed or thrown run the reason is "the coding model gave no answer".
    `splitUnanswered(split)` is true for that outcome.
    Its readiness comment goes under `dedupeKey = "readiness:split-unanswered:" + itemTextHash(item) + ":" + ctx.readinessSha`,
    not the `updatedAt` key,
    because on GitHub posting a comment bumps the issue's `updatedAt`,
    and the item is gated again on the next poll,
    so an `updatedAt` key would post the comment again on every poll while the coding model stays down.
    It posts once per item text and policy,
    and the later gate that gets an answer posts its own readiness comment under the usual key,
    without the no-answer line.
    `proposeSplit` keeps each outcome other than a failed run in `split.seen`,
    by the same key and capped at `SPLIT_SEEN_MAX`,
    so re-gating text it already split doesn't call the coding model again.
    That map lives only in memory,
    so a filing's split is also kept in the database (see "Filing a split").
    `main.ts` builds one `split: { sop, agent: runAgent, seen: new Map(), effort, codingModel }` and passes it to every poll.
    `codingModel` reads the coding model setting with `currentCodingModel` before each split or rewrite call,
    and the call names it, or the SOP's `models.coding` while none is set (#1404).
    `effort` reads the effort setting with `currentEffort` before each split or rewrite call,
    so each runs at the setting as it is then (PBI 319).
    One that can't be read sends nothing,
    and the split stays due.
  - **Filing a split (PBI 144).**
    With `ctx.split.file` set and `ctx.splits` given,
    the gate first reads the split kept for the item's text with `ctx.splits.get(item)`.
    A kept split is the one filed,
    and the coding model isn't asked,
    so after a restart,
    when `split.seen` is empty,
    a filing that stopped partway is finished with the children it started with.
    With none kept,
    the gate asks `proposeSplit`,
    and keeps a valid answer with `ctx.splits.keep(item, children)` before it files any child.
    `keep` keeps nothing when a split is kept already and returns the kept one,
    which is then filed.
    A kept split is never replaced.
    The poller backs `ctx.splits` with `keptSplit` and `keepSplit` from `src/store/splits.ts`,
    over the `item_split` table from `db/migrations/009_item_split.sql`:
    one row per `(item_id, text_hash)`,
    with `text_hash` being `itemTextHash(item)`,
    holding the children as `jsonb`,
    written with `on conflict do nothing`.
    A new item text is a new row,
    so an edited parent gets a new split.
    The gate then reads `priorFiling(parent, children, board)` in `src/gate/file-split.ts`,
    which returns the parent's sub-issues and each child already found by its marker,
    or null when the parent is already split another way.
    It then posts the proposal.
    Its last line says the factory files each child only when `priorFiling` returned a filing.
    A parent already split another way gets the proposal-only wording,
    and nothing is filed.
    With a filing,
    the gate passes the split and that filing to `fileSplit`,
    so the board isn't read twice.
    `fileSplit` works through a `SplitBoard`.
    It keys the split on `splitKey(parent)` from `src/gate/file-split.ts` (not the proposal's `splitKey` in `split.ts`),
    a hash of the parent's id and `itemTextHash`.
    Each child's body is the proposal's body,
    its criteria as a list under `## <acceptanceCriteriaHeading>`,
    then a line naming the parent with the marker `factory-split-<key>-<n>`.
    `childBody` first runs `withoutSection(body, heading)`,
    which drops every section of the proposal's body under that heading,
    at any level and in any letter case,
    up to the next heading,
    so the parent's criteria are the body's only criteria section and the adapter reads them,
    not the model's.
    A body with no such section comes back unchanged,
    and a body that was only that section leaves just the parent's criteria.
    `splitPrompt` tells the model to leave acceptance criteria out of each child's body,
    because the factory adds them (PBI 249).
    `priorFiling` reads the parent's sub-issues and looks up each child by its marker with `findIssues`.
    When any sub-issue isn't one of those children,
    the parent is already split and nothing is filed.
    `fileSplit` reads it itself when the caller passes none.
    Otherwise,
    for each child in order,
    it files the child unless found,
    passing `[optInLabel]` to `createIssue` so the child carries the opt-in label from the moment it's filed (PBI 237),
    links it as the parent's next sub-issue unless it is one,
    adds it to the board in `backlogStatus` unless it has a status there,
    and adds each `needs` blocker it lacks.
    A child found already filed is never labelled again,
    so a label the owner took off stays off.
    A parent the factory filed,
    which `factoryFiled(parent)` reads from the split marker in its body,
    files its children with no label,
    so a split of a factory-filed child waits for the owner.
    Then it posts one comment linking to every child,
    under `dedupeKey = "split-filed:" + key`,
    from `filedComment(filed, optInLabel, optedIn)`:
    opted-in children "carry the label and have entered the factory",
    and removing a child's label withdraws that child;
    otherwise none of them carries it,
    and takes the opt-in label off the parent,
    in that order,
    so a parent never loses its label before its comment is up.
    Any failed write throws,
    so the poller leaves the parent Eligible and the next poll finishes the filing.
    A filed split returns `filed: true` and `ready: false` with no readiness comment,
    so the parent moves to NotReady and never reaches Queued.
    In the same transaction the poller moves it on through `split_filed` to Split,
    which `db/migrations/012_item_split_state.sql` adds to `item.state`'s check.
    The poller never withdraws,
    returns or re-gates a Split item,
    whatever happens to its label or the readiness inputs,
    and Run detail ends its total time at Split (PBI 225).
    `fileSplit` returns the filed children,
    as `ChildIssue`s in order,
    or null when the parent is already split another way,
    and `gate` returns them as `children`.
    The poller keeps them in the `split_filed` event's payload as `children`.
    Its last step reads each Split item's children with `filedChildren` from `src/store/splits.ts`,
    then `doneChildren`,
    which returns each child's title,
    URL and PR,
    the newest merged run's `pr_number` and `pr_url`,
    only when every child's `item` row in the same source is Done.
    A child with no row counts as not Done.
    The poller then posts `splitDoneComment` from `src/gate/split-done.ts` under `dedupeKey = splitDoneKey(parent)`,
    `"split-done:" + externalId`,
    closes the parent with `adapter.close`,
    which GitHub's adapter does as completed,
    and only then moves it through `children_done`,
    so a failed write is retried by the next poll.
    A parent whose `split_filed` event has no `children`,
    as one split before PBI 226 did,
    has them found by `filedFromMarkers` in `src/gate/file-split.ts` from the splits kept for it in `item_split`,
    and stays Split only when no kept split has every child's marker among its sub-issues,
    or the poll has no board to look on (PBI 226).
    In the same transaction that moves the parent to Split,
    the poller also keeps the children with `keepSplitChildren` from `src/store/splits.ts`,
    in the `split_child` table from `db/migrations/013_split_child.sql`:
    one row per `(parent_id, position)` with the child's `external_id`,
    `title` and `url`.
    A parent's children are kept once and never replaced.
    Step 5 reads a Split parent's kept children first.
    A parent with none kept,
    such as one split before PBI 227 or moved to Split without filing,
    gets the children step 5 finds for it,
    from the `split_filed` event's `children` or from `filedFromMarkers`,
    kept with `keepSplitChildren` on that poll,
    so Floor and Run detail show it as "Split into" too.
    A parent whose children aren't found yet keeps none,
    and a later poll tries again.
    `splitChildren(pool, parentIds)` reads them back in the order of the split,
    each with the state of the item on the parent's source with the child's `external_id`,
    or null when the factory doesn't hold it (PBI 227).
    `githubBacklog` returns a `splitBoard`:
    `createIssue` sends its labels in the same `POST /repos/{owner}/{repo}/issues` request,
    sub-issues and blocked-by through the REST sub-issue and dependency routes,
    with `subIssues` returning each sub-issue's body and whether this App opened it,
    children found among the repo's newest 100 issues opened by this App's own bot login,
    `<slug>[bot]` from `GET /app`,
    read once with the App's JWT,
    so neither a person nor another App can plant a marker and stop a child from being filed,
    and board placement with `addProjectV2ItemById` then the status.
    `splitFiling(board, fieldMap)` takes the backlog status from `statusFor.Eligible`,
    then `statusFor.NotReady`,
    and returns nothing when neither is set.
    `main.ts` passes each source's filing deps as `split.file`.
  - **Gating split children (PBI 264).**
    With `ctx.split.file` set,
    a split that isn't kept yet goes through `checkChildren` in `src/gate/readiness.ts` before it's kept or filed.
    Each child is judged with `ctx.judge` and the parent's `ctx.dor` as the issue it would be filed as:
    external id `<parent>/split-<n>`,
    the `childBody` it would be filed with and its criteria from the parent.
    A child whose failures are all `dor.md` lines gets one rewrite.
    `rewritePrompt(child, dor, failed)` in `src/gate/repair.ts` opens with `REWRITE_HEADING` and carries the `dor.md` text and criteria word for word,
    the child as fenced JSON and each failed line with the judge's reason,
    and `readRewrite` reads the one `{"body":"..."}` line back.
    The run is the SOP's `models.coding` in judge mode,
    `maxTurns: 1`,
    a 2-minute timeout,
    and it is recorded as a `split` readiness check against the parent.
    A run that fails or throws throws,
    so the item stays Eligible.
    The rewritten child is judged once more.
    When any child still fails,
    nothing is kept or filed,
    the proposal goes up under `dedupeKey = <proposal key> + ":unfiled:" + readinessSha` with a note in each failing child's section listing its failed lines,
    and the parent's own verdicts stand.
    Each child's judgement also goes through `ruleVerdicts`,
    with `awaitApproval` false (PBI 444),
    so a rules section whose Before is off `main`,
    or that misses a rule the judge finds,
    fails the child,
    but no `rule change approval` verdict is added,
    since nobody can approve a child before it's filed.
    The filed child then waits in NotReady for that approval like any item with the section.
    A kept split passed this check before it was kept and isn't judged again.
    A gated item that fails only `dor.md` lines,
    and isn't being split,
    goes to `repairChild`:
    when the board has `authorship` and `editBody`,
    and `mayRewrite` holds (the App opened it,
    its body carries a `factory-split-<key>-<n>` marker,
    and nobody has edited it,
    the App included),
    the coding model rewrites the body before its criteria section (`leadOf`),
    and `keepingCriteria` puts the filed body from that section on,
    word for word,
    after the new text,
    dropping any criteria section the model wrote.
    The gate calls `editBody`,
    reads the item back and gates it once more without repair,
    and returns that result with `item`,
    which the poller hashes for `readiness_item_hash`.
    The GitHub board's `authorship` compares the REST issue's author,
    and each `userContentEdits` editor from GraphQL,
    with the App's own bot login,
    and `editBody` patches the issue's body.
  - **Proposed rewrites (PBI 439).**
    A gated item that fails only `dor.md` lines,
    that the judge didn't find oversized,
    and whose body carries no split marker,
    goes to `proposeRewrite` in `src/gate/readiness.ts` when `ctx.rewrites` is set.
    `ctx.rewrites.asked` reads `rewriteAsked` in `src/store/rewrites.ts` for the item's `itemTextHash`:
    a text with a row already,
    or one that is the body of a rewrite the owner accepted,
    asks nothing,
    and a standing proposal for it still adds `PROPOSED_NOTE` to the readiness comment.
    Otherwise `rewritePrompt(item, dor, failed, "item")` opens with `REWRITE_ITEM_HEADING`,
    carries the body without its criteria section,
    and asks the coding model to keep the body's other sections,
    run as for a split's child.
    `proposedBody` in `src/gate/propose.ts` builds the proposal from the reply:
    the model's body without any criteria or Notes section of its own,
    then the current body's criteria heading and its criteria word for word,
    less each one `untestable` finds,
    a criterion a failed `dor.md` line about testing names in its reason:
    a clause of the reason names the criterion in whole words,
    the clause doesn't find it testable,
    and the criterion isn't only part of a longer criterion the clause names,
    then `## Notes` with the model's own notes and a line for each criterion moved there with the judge's reason.
    PBI 880: `rulesHold` runs `checkRuleChanges` over the proposal's "Changes the factory's rules" section with `ctx.factoryRules`,
    as `ruleVerdicts` does for the item's own section,
    and a proposal with any entry that has a problem is dropped,
    logging `readiness: the rewrite proposed for item <id> quotes a rule that doesn't hold against main, so it isn't kept`,
    and the worker prints `readiness: a proposed rewrite is kept only when its rules section holds against main (#880)` (`RULES_HOLD_LINE`) as it starts, beside the other live evidence lines, so no module prints on import.
    `ctx.rewrites.keep` inserts it into `item_rewrite`,
    with a null body when the reply carried none or the proposal was dropped,
    so the text asks the coding model nothing again.
    Only a kept proposal adds `PROPOSED_NOTE` to the readiness comment.
    The issue isn't edited.
    In step 4 the poller moves a NotReady item through `item_edited` and,
    in the same transaction,
    `withdrawRewrites` withdraws each standing proposal made for another text,
    logging `rewrite_withdrawn` with `{ cause: "item_edited", rewriteId }`.
    The poller sets `ctx.rewrites.fresh` when the item's `readinessItemHash` isn't its stored `readiness_item_hash`,
    so the coding model is asked only when the check first judges a version of the text,
    and a re-check after a policy or logic change asks nothing.
    `READINESS_VERSION` stays 4,
    so an item NotReady before PBI 439 gets a proposal once a person edits it.
  - **Readiness checks (PBI 132).**
    The gate's two AI calls,
    the judge and the split proposal for an oversized item,
    each go through one `recorded` helper.
    It takes the time from `ctx.now` before the call and passes a `spent` callback:
    the judge's own,
    and for the split,
    a wrapper round `split.agent` that reports each run's `{ model, tokensIn, tokensOut, costUsd }`,
    or a spend of nothing when the run throws before it starts.
    Whether the call answers or throws,
    the spend goes to `ctx.recordCheck(item, { ...spend, kind, ranAt })`,
    with `kind` `judge` or `split`.
    The poller's `recordCheck` writes a `readiness_check` row for the item with `recordReadinessCheck` from `src/store/readiness-checks.ts`,
    with the model and the effort the call ran at.
    It throws for a check whose model or effort is missing or blank,
    and stores nothing (PBI 319).
    A call that reports no spend records nothing,
    an engine rule that fails first asks no judge,
    and a split already cached for the item text asks no coding model,
    so neither records anything.
    A `recordCheck` that throws is logged through `ctx.log`,
    `console.error` by default,
    so the call's own reply or error is what the gate sees:
    a reply isn't thrown away and paid for again on the next poll,
    and a usage limit still reads as one.
  - **Readiness check verdicts (PBI 348).**
    A judge call's check also carries its `verdict`,
    a `CheckVerdict` from `src/store/readiness-checks.ts`:
    `{ outcome: "passed" }`,
    `{ outcome: "failed", lines, flags }` with each failed `dor.md` line as `{ criterion, reason }` and each flag's text,
    `{ outcome: "unreadable" }` when the reply has no flags line,
    or `{ outcome: "error" }` when the judge threw.
    `readJudgement` reads the reply into the gate's verdicts and the check's verdict at once,
    and `recorded` takes an optional `{ verdict, child }` that reads the verdict from the call's result,
    or records an error when it threw.
    A judge call on a proposed split child,
    which `checkChildren` records against the parent,
    sets `child` to the child's title.
    Migration `016_readiness_check_verdict.sql` adds the nullable `verdict jsonb` and `child text` columns,
    and `readinessChecks` leaves a null one off the check it returns,
    so a check recorded before the migration has no verdict.
  - **Validate everything at readiness.**
    The caller also runs `loadPolicy` on `scenarios`,
    `pr-review` and `risk`.
    A `PolicyError` from any of the five files fails the item,
    with the error as a named reason,
    so a broken file never reaches a cell.
    The caller passes each message in `ctx.policyErrors`,
    and passes `dor: null` when `dor.md` was the file that threw.
- [ ] **Step 4:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 5:
  Commit** `feat(gate): repo config, SOP loader, readiness gate`.

---

### Task 10: BDD evidence: red, green and the lock

**Files:**
- Create:
  `src/bdd/messages.ts`,
  `src/bdd/lock.ts`,
  `src/bdd/messages.test.ts`,
  `src/bdd/lock.test.ts`,
  `src/bdd/fixtures/*.ndjson`

**Interfaces:**
- Produces:
  - `classify(ndjson: string): Map<string, { name: string; tags: string[]; verdict: "red" | "green" | "crash"; reason: string }>`,
    keyed by pickle id.
  - `redGate(results, pbiTag: string, expected: string[], listed = expected.length): { ok: boolean; findings: string[] }`,
    which is ok only when every scenario tagged `pbiTag` is red,
    except a `@regression` one,
    which must be green,
    and every name in `expected` appears in `results`.
    `expected` is the names of the item's scenarios in the report of `bdd.run` run with `--dry-run` added,
    and `listed` counts every one of the item's scenarios the unfiltered `bdd.parse` report lists. cucumber-js emits a test case only for a scenario its filter selects,
    and `classify` builds results from test cases,
    so the dry run lists exactly what `bdd.run` selects,
    wherever its filter is set:
    in the command,
    in a profile,
    in an environment variable,
    or in an npm script the command runs with a trailing `--`,
    since `npm run <script>` keeps a trailing `--dry-run` for npm otherwise.
    The report file is removed before the dry run,
    and a dry run that writes none is the attempt's finding.
    So is a report that isn't a dry run's,
    which `notDryRun(report)` in `src/bdd/messages.ts` tells:
    a step that finished other than SKIPPED,
    UNDEFINED or AMBIGUOUS ran,
    as it does when the flag missed cucumber-js and the command ran the suite for real.
    So a scenario the filter leaves out,
    such as a `@local` one,
    isn't expected,
    and one it selects that didn't run fails Red with "not run in the cell: <name>" (PBI 185).
    When the item has scenarios but the filter selects none and none ran,
    Red fails with "no scenario carrying <tag> runs in the cell:
    bdd.run's tag filter leaves out all <n>",
    since nothing then proves the item red.
    Per Run contract 4,
    other scenarios are ignored here.
    Since PBI 961, Red runs `bdd.run` with `--tags "<pbiTag>"` added,
    so other scenarios don't run at Red,
    and CI's run of the full suite at Green checks them.
    Since #820, the engine removes the report just before that run,
    so a report from before the attempt or from the dry run never stands in for one it didn't write.
    A run that writes none fails Red with a finding saying so,
    and every expected scenario is not run.
    A Red attempt that reaches that run keeps `redEvidence` from `redEvidence(...)` in `src/cell/red-end.ts`:
    the report path and each expected scenario's verdict, `not run` for one with none.
    An outline's rows that share a name each get their own entry.
    The engine's `end` refuses to report a Red pass that `redPassRefusal(evidence)` turns down,
    one with no evidence or with a `not run` or `crash` verdict in it, and blocks the item instead.
    Before any of that, `redEndQuestion(lastMessage, titles)` reads how the agent ended.
    `sop/prompts/red.md` asks for a line that starts `QUESTION:`
    from an agent that couldn't read the run's results or needs an answer,
    and that line counts whatever the rest of the message says.
    It asks nothing when it is empty, when all it says is "none", "nothing", "no question", "no questions" or "N/A",
    or when it sits inside a code block.
    The rest of the check is for a message without a line that counts.
    A last message that says it couldn't read the run's results,
    or was refused them, without going on to say it read them another way or on a later try,
    or that asks anything outside code, tables, quoted text and the names in `titles`, the item's own scenarios, on any line,
    with a `?` or a plain request such as "let me know how",
    pushes the attempt's work and blocks the item in Needs input with the message whole,
    whatever the report holds.
    Saying the work is stopped until the owner answers, such as "waiting for your go-ahead", asks too.
    So does leaving a choice to the owner, such as "I'm not sure how to go on" or "it's up to you whether I stub it",
    unless the agent goes on to say what it did about it.
    So does asking the owner to unblock a read, such as "please allow the read of the output file",
    and saying the agent needs permission or access, such as "I need permission to read the output file".
    Never having seen the results, such as "I haven't seen the run's results", is an unread result,
    and so is not being certain the scenarios fail.
    Saying what the results don't hold, such as "I did not get any results with an undefined step", is not.
    The ending is read after `keepLock` restores any locked feature file the agent edited,
    and before that edit fails the attempt, so the question isn't lost and says the edit was undone.
    An empty output from "the command" is the product's when the message says outright that the scenarios fail,
    or puts it down to a stub or to what isn't built yet.
    An empty output from the run is still an unread result.
    A report service, a results component or a logs table is the product's, not the run's results.
    A run summary with a failed count, such as "3 scenarios (3 failed)", shows the agent read the run wherever it sits in the message,
    unless the message goes on to a later run it couldn't read.
    An open-ended offer, such as "let me know if you'd like me to change anything", asks nothing,
    and not being able to confirm a later pass, or one of other items' scenarios or the full suite's tests, isn't an unread result.
    Nor is not knowing how `@local` scenarios end, since Red never runs them,
    whether the message names them there or says "they" just after naming them.
    "Other scenarios" are other items' when the message says all the item's own fail, or names the full suite earlier in the sentence.
    When the message says outright that the scenarios fail,
    a sentence that names what refused a read, such as "the hook denies reading the output file", is about the product,
    unless it names "me", "my", "us" or "our", says the agent's own Read or Bash tool was refused, or names the run's results, output, report or logs as the run's.
    So a message that says "the Read tool was denied on the output file" still goes to Needs input,
    even when it also says "all three scenarios fail on their Then".
  - `greenGate(results): { ok: boolean; findings: string[] }`,
    which is ok only when every scenario in the suite is green.
  - `traceability(results, criteriaCount: number, pbiTag: string): string[]`,
    which lists every `@ac-N` with no scenario tagged `pbiTag`.
  - `matchesLock(repoDir: string, lockSha: string, files: string[]): Promise<boolean>`,
    which diffs only the locked files.
  - `restoreLock(repoDir: string, lockSha: string, files: string[]): Promise<string[]>`,
    which checks out from the lock commit every locked file that differs from it at HEAD,
    a deleted one included,
    stages it and returns its paths (PBI 152).
    The caller commits.

- [ ] **Step 1:
  Write fixtures.**
  `fixtures/verdicts.ndjson` is a real cucumber-js run,
  trimmed to the `pickle`,
  `testCase`,
  `testCaseStarted` and `testStepFinished` messages,
  with each error message cut to its first line so no local path is committed.
  Its scenarios cover:
  - a Then step `FAILED`,
    which is red,
    and an `And` after a Then `FAILED`,
    which is red too;
  - all steps `PASSED`,
    which is green;
  - an `UNDEFINED` step,
    which is a crash;
  - an `AMBIGUOUS` step,
    which is a crash;
  - a When step `FAILED`,
    which is a crash;
  - a Given `PENDING`,
    which is a crash;
  - a failed `Before` hook ahead of a failing Then,
    which is a crash.

  An empty report gives no results at all.
  Red then fails every expected scenario with "not run in the cell: <name>",
  the owner's call at PBI 10's sign-off.

  Statuses come from `TestStepResult.status` (`UNKNOWN`,
  `PASSED`,
  `SKIPPED`,
  `PENDING`,
  `UNDEFINED`,
  `AMBIGUOUS`,
  `FAILED`).
  Step kind comes from the pickle step `type` (`Context`,
  `Action` or `Outcome`).
  Both are defined in `cucumber/messages` `jsonschema/messages.schema.json`.
- [ ] **Step 2:
  Write failing tests.**
  Each fixture maps to the verdict above.
  - `redGate` fails with the finding "scenario passes before any behaviour exists: <name>" when any scenario is green at Red,
    which is spec §6 Red proof.
  - **`@regression`.**
    A scenario that also carries `@regression` restates behaviour that already holds,
    so `redGate` needs it green.
    A red or crashed one fails Red with "regression scenario doesn't pass before the build: <name>: <verdict>: <reason>".
    So a new-behaviour scenario tagged `@regression` still fails Red,
    as long as its Then asserts.
    One whose Then asserts nothing passes both gates.
    Self-review's check that every step asserts,
    and the Sign-off view's mark on the tag (Task 15),
    are what catch that.
    An item whose every scenario is `@regression` fails with "every scenario carrying <tag> is @regression,
    so Red proves nothing".
    That finding needs every name in `expected` to have run.
    When a filter kept some out of the cell,
    only "not run in the cell" is reported,
    since the scenarios that ran don't show the whole item.
    `greenGate` doesn't look at the tag.
    PBI 21's AC-3 was the first criterion of this kind,
    and a factory cell would have blocked that item without the tag.
  - `redGate` fails with "not run in the cell: <name>" when a name in `expected` is missing from `results`,
    even when every scenario that did run is red.
    A scenario the `bdd.run` filter leaves out isn't in `expected`,
    so it never gets this finding (PBI 185).
  - `traceability` with three criteria and `@pbi-482` scenarios tagged only `@ac-1` and `@ac-3` returns `["@ac-2"]`,
    even when an `@pbi-481` scenario carries `@ac-2`.
  - **Second item.**
    `redGate(results, "@pbi-482", ["<each @pbi-482 scenario name>"])` is ok when the `@pbi-482` scenarios are red and an earlier item's `@pbi-481` scenarios are green.
    This is the case that would otherwise block every item after the first.
  - `matchesLock` returns false after a test commit edits a locked `.feature` file.
    It returns true after a commit that only adds a step definition,
    and true after a merge that adds another item's feature file.
  - `restoreLock` puts back an edited and a deleted locked file,
    returns both paths and keeps every other change,
    so `matchesLock` is true once the caller commits.
    When the lock holds it returns an empty list and stages nothing (PBI 152).
- [ ] **Step 3:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 4:
  Implement.**
  - **`classify`.**
    Join `testCase.testSteps[].pickleStepId` to `pickle.steps[].type`.
    A scenario is red when its first non-`PASSED` step is `FAILED` and of type `Outcome`.
    A hook step has no pickle step,
    so a failed hook is a crash.
    A retried scenario counts from its last attempt.
    A step with no result,
    as when a killed runner leaves the report cut short,
    is a crash,
    so a truncated report never yields a false red or green.
  - **`redGate`.**
    Besides its findings above,
    a crashed scenario of the item fails Red with "scenario crashed instead of failing on a Then: <name>: <reason>".
    It counts names rather than only matching them,
    because a Scenario Outline's rows share one name and an Examples-level `@db` tag can keep some rows out of the cell.
    An item with no scenarios in either list fails with "no scenario carries <tag>".
  - **`greenGate`.**
    A report with no scenarios fails with "the report holds no scenarios".
  - **`unfinishedRun`.**
    A report with `testRunStarted` and no `testRunFinished` was cut short.
    It gives the names of the scenarios whose latest attempt started and didn't finish,
    and null for a whole report or one with no `testRunStarted`.
    The engine's `bddRunUnfinished` turns it into Red's and Green's one finding for such a run,
    "the BDD run didn't finish", naming those scenarios,
    in place of `redGate`'s and `greenGate`'s findings,
    so an unfinished scenario is never reported as failing or crashed (PBI 399).
  - **`matchesLock`.**
    Run `git diff --quiet <lockSha> HEAD -- <files...>` through `execFile`.
    Exit 1 means a locked file changed or was deleted.
    It throws on any other git error,
    such as an unknown `lockSha`,
    and on an empty file list,
    which would diff the whole tree.
  - **`restoreLock`.**
    Run `git diff --name-only -z --no-renames <lockSha> HEAD -- <files...>`,
    then `git checkout <lockSha> -- <changed...>` when any differ.
    It throws on an empty file list,
    as `matchesLock` does.
- [ ] **Step 5:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 6:
  Commit** `feat(bdd): red and green from Cucumber Messages, lock check`.

---

### Task 11: Agent runner

**Files:**
- Create:
  `src/agent/run.ts`,
  `src/agent/run.test.ts`,
  `src/agent/run.live.test.ts`

**Interfaces:**
- Produces:

```ts
export type AgentResult = { ok: boolean; text: string; costUsd: number; tokensIn: number; tokensOut: number;
  model: string; limit: { resetsAt: number } | null; usage: { utilization: number; resetsAt: number | null } | null;
  transcript: string };
export function runAgent(a: { prompt: string; model: string; effort: Effort; cwd: string; agent?: string;
  maxTurns?: number; mode: "cell" | "judge"; webTools?: WebTool[]; signal: AbortSignal }, send?: Send): Promise<AgentResult>;
export function foldMessages(msgs: AsyncIterable<SDKMessage>): Promise<Omit<AgentResult, "model">>;
export function agentOptions(a: /* runAgent's argument */): Options; // the SDK options for a's mode
export function haikuJudge(sop: Sop, run: typeof runAgent | undefined, effort: () => Promise<Effort>): (item: FactoryItem, dor: Policy, spent?: (s: JudgeSpend) => void) => Promise<string>; // raw reply; gate() parses it
```

  This is the only module that imports `@anthropic-ai/claude-agent-sdk`.
  Every call names its model and its effort (PBI 319),
  which `agentOptions` passes as the SDK's `model` and `effort`.
  `runAgent` throws before `send`,
  the SDK's `query` unless a test passes its own,
  when either is missing or blank,
  or the effort isn't one of `EFFORTS`,
  with an error that names what's missing,
  so no call runs at a default nobody chose.
  `assertNamed` in `src/store/effort.ts` holds that check,
  which the cell engine and `recordReadinessCheck` share.
  `haikuJudge` reads its `effort` reader before each call,
  so each judge call runs at the setting as it is then.
  `haikuJudge` calls `runAgent` with `model: sop.models.triage`,
  `maxTurns: 1`,
  `mode: "judge"` and a 2-minute timeout.
  It runs in the control plane,
  which holds the App key and database access,
  while reading untrusted item text,
  so judge mode carries none of the cell's freedoms.
  Its prompt puts the repo's `dor.md` in the instructions,
  lists each criterion as a JSON line with its index,
  and puts the item text,
  with its readiness fields,
  as JSON in a fenced data block that it treats as requirements to weigh,
  never as commands.
  The fence is one backtick longer than the longest backtick run in the data,
  so item text can't close it.
  It asks for one JSON line per `dor.md` criterion,
  per Run contract 11,
  then a last line `{"flags":[],"oversized":false}`,
  where `oversized` says whether the item is too big for one Sprint (PBI 143).
  `flags` covers requests for credentials,
  CI or workflow changes,
  and access outside the repo,
  as spec §9 requires.
  Since PBI 433 the prompt asks for those flags only when a cell would need the thing to build or test the item.
  A feature that stores or uses credentials,
  or reads and writes other repos,
  once it runs is no flag when the item's tests use stand-ins,
  and an item that asks a person to change a workflow,
  or asks a cell to use a real credential,
  is still flagged.
  The new words change the readiness logic's fingerprint,
  so every NotReady item is checked again (PBI 149).
  Since PBI 444 the prompt also says a change to the factory's rules that still needs the owner's approval is never a flag,
  since the engine asks the owner for that approval itself,
  and that change to the prompt re-checks every NotReady item in the same way.
  That check is the engine's,
  and no `dor.md` can remove it.
  `readinessLogic()` returns the prompt's own words,
  rendered around an empty item and a `dor.md` with no text and one empty criterion,
  so every line of the template counts,
  with `READINESS_VERSION`,
  so the readiness sha covers them (PBI 149).
  A run that isn't `ok` makes `haikuJudge` throw instead of returning its text,
  so a usage limit never reads as the item failing readiness,
  and the poller tries again on its next poll.

  **Judge spend (PBI 132).**
  Before it reads the run's outcome,
  `haikuJudge` hands `spent` the run's `{ model, effort, tokensIn, tokensOut, costUsd }`,
  so a call that failed on a usage limit,
  an API error or its timeout reports what it spent.
  A run that throws before it starts reports a spend of nothing,
  then the error goes on.

  `haikuJudge` types its inputs by the fields it reads,
  `sop.models.triage` and the `dor` policy's `text` and `criteria`,
  so Task 9's `Sop` and `Policy` fit without this module importing them.

- [ ] **Step 1:
  Write failing `foldMessages` tests** against arrays of SDK-shaped messages:
  - A `result` with `subtype: "success"` gives `ok: true`,
    the result text,
    and `costUsd` as the sum of `modelUsage[*].costUSD`.
    `tokensIn` sums `inputTokens + cacheReadInputTokens + cacheCreationInputTokens`,
    and `tokensOut` sums `outputTokens`.
  - A `rate_limit_event` with `rate_limit_info.status: "rejected"` and `resetsAt: 1762400000` gives `limit.resetsAt = 1762400000` and `ok: false`,
    unless the run still ends in a clean success,
    as it can on overage.
    Then `limit` is null and `ok` is true,
    so a finished stage isn't parked until the reset.
    A rejection with no `resetsAt` waits 5 hours from now,
    as Task 12 does for usage.
  - A `rate_limit_event` with `status: "allowed_warning"`,
    `utilization: 0.74` and a `resetsAt` gives `usage: { utilization: 0.74, resetsAt }`,
    leaves `limit` null and doesn't change `ok`.
    Any event that carries `utilization` sets `usage`,
    and the last one in the stream wins.
  - A `result` with `subtype: "error_max_turns"` gives `ok: false` and keeps the cost.
  - A `result` with `subtype: "success"` and `is_error: true` gives `ok: false`.
    The SDK sends that shape when a turn ends on an API error (`sdk.d.ts`,
    `SDKResultMessage`),
    and PBI 11's usage-limit scenario expects it after a rejection.
    A stream with no `result` gives `ok: false`.
  - `transcript` is the JSONL of every message,
    for Blob upload.
    `foldMessages(msgs, onMessage)` tells `onMessage` of each message's line,
    without its newline,
    as the message arrives,
    and `runAgent` passes `AgentArgs.onMessage` through,
    so a stage's transcript so far can be uploaded while the call runs (PBI 209).
    Since PBI 326 `runAgent`'s transcript starts with the call's brief line,
    `{"type":"factory_brief","prompt":...}` from `src/agent/brief.ts`,
    which `onMessage` hears first,
    so the transcript page shows the brief each call was given.
  - Since #842 a cell call's `runAgent` sends its brief as an async iterable of one user message (`openInput`),
    not as a string,
    since the SDK closes a string prompt's input at the first result:
    a later turn, such as one a background task's notification starts,
    then never reaches the cell's `PreToolUse` hook,
    and Claude Code cancels each of its tool calls with "The user doesn't want to take this action right now",
    as if a user declined it.
    The input stays open until the CLI reports `idle` after a result, with no background task of the session left (`sessionDone`).
    It waits for `idle` because a task that ends just before a result still has a turn queued,
    and the CLI reports no `idle` while one is.
    `agentOptions` sets `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS` for a cell, since the SDK passes `idle` on only with it set.
    A task is counted from its `task_started` with `is_backgrounded`, or the `task_updated` that backgrounds it,
    to its `task_notification` or end, and `background_tasks_changed` replaces the set when it comes.
    The input also closes when the session's messages end.
    An interrupted call's input stays open past its result
    until `untilInterruptedTurnEnds` has stopped the background tasks its agent left running (#1173),
    and closes when the stream ends.
    A judge's call answers in one turn and keeps its string brief.
    The worker prints `SESSION_INPUT_LINE` from `src/agent/run.ts` once as it starts, as #842's live evidence.
  - Since PBI 437 a cell call given `AgentArgs.backgroundRun` gets a `PreToolUse` hook on `Bash`.
    A tool call with `run_in_background: true` whose command is a test run,
    and that doesn't send the run to the background itself,
    is denied,
    and its command goes to `backgroundRun`,
    with a reason that tells the agent the cell runs it and hands it the run's result once it has ended.
    `isTestRun` knows a test run by the program it runs,
    not by a word anywhere in the command:
    since PBI 509 it first puts each `bash -c`, `sh -c`, `zsh -c` (or `dash`, `ksh`) call outside quotes,
    its shell named by a path such as `/bin/sh` or given options such as `-l` in `bash -lc`,
    as its quoted string in parentheses (`unwrapShells`, recursively),
    so the quoted command's program, and any `&` or `nohup` in it, are read as the command's own;
    it splits the command on `;`, `&&`, `||`, `|`, `&` and line ends,
    skips leading variable assignments and words such as `nohup`, `env` or `time`,
    and `timeout` together with its options and duration, as in `timeout 900 npm run bdd`,
    reads past a package manager's options that take a value,
    such as `--prefix`, `-C`, `--filter` or `--workspace` in `npm --prefix web test`,
    before taking its subcommand,
    and matches a segment whose program is a test runner (`jest`, `vitest`, `pytest`, `cucumber-js` and the like),
    `npm test`, an `npm run`, `make` or `npx` target named for a suite such as `test` or `bdd`,
    `node --test`, or `go`, `cargo` or `dotnet test`.
    A command holding a loop, such as `until grep -q "^exit" /tmp/bdd-430.log; do sleep 5; done`,
    or one that only names a test file, such as `tail -f /tmp/test.log`,
    stays with the agent.
    A tool call that sends a test run to the background itself,
    with a lone `&` or with `nohup` or `setsid` (`shellBackgroundedTestRun`),
    is denied whether or not it was made with `run_in_background: true`,
    since a run left behind by a shell that has exited would escape the limit and outlive its call,
    with a reason that tells the agent to start it again with `run_in_background`,
    so it reaches `backgroundRun` like the others.
    The engine's `ask` runs each such command through its `shell` within `command_timeout_minutes`.
    Since PBI 827 it runs it as `inBashPipefail(command)` (`src/core/pipefail.ts`),
    `bash -c 'command set -o pipefail 2>/dev/null; <command>'`,
    since the cell's `sh` is dash, which has no `pipefail`,
    so a suite piped through `grep` or `tail` reports its own non-zero exit status,
    and each `bash -c`, `zsh -c` or `ksh -c` call inside the command gets `-o pipefail` after its program (`withShellPipefail`).
    Nothing exports `SHELLOPTS`, so a bash the suite itself starts runs as it does in the gate and CI.
    An agent's test run is rare in the worker's log, so the worker's `main` prints `TEST_RUN_LINE` from `src/core/pipefail.ts` once as it starts, as #827's live evidence.
    A foreground test run, one the agent runs in its own shell, is allowed with `updatedInput`,
    its command prefixed the same way (`pipefailed`).
    The engine's `commandEnv` gives every run `FACTORY_PG_BIN` and `BDD_WORKERS` as the cell image sets them,
    and the agent's own shell inherits them from the cell's process.
    Once a run has ended,
    a call still going 4 minutes later (`RUN_GRACE_MS` less `INTERRUPT_GRACE_MS`, on the engine's `sleep`),
    as one waiting on the run's log for a line that never comes,
    is interrupted through `AgentArgs.interrupt`,
    which `runAgent` turns into the SDK query's `interrupt()`,
    so the call still ends with its result message and the stage's meter counts its cost and tokens.
    A call still going at 5 minutes is aborted on a signal of its own,
    so the run's abort stays for stops and lost leases.
    `foldMessages` counts a result-less call's tokens from its assistant messages' usage, once per message id,
    though its cost, which only the result carries, stays 0.
    Once the call is over and every run it started has ended,
    `ask` makes a next call, resuming the session,
    whose prompt is `backgroundRunResult`'s:
    the run's exit status and its last 40 lines,
    the last one whether or not a line end follows it,
    saying the status is the whole command's, which can be its last step's rather than the suite's;
    a run that printed nothing is told its output went wherever the command sent it,
    and to read that file for the output and any exit line the command wrote there;
    or `stoppedFinding`'s message when the cell stopped the run at its limit.
    Since PBI 517 a call the cell interrupted,
    one whose interrupt fired and that ended with an error result,
    gets `interruptedNote` ahead of its runs' results, once however many runs it started:
    the cell interrupted it to hand over the runs' results,
    the "[Request interrupted by user]" it saw came from the cell,
    no one asked it to stop,
    and it carries on with its stage.
    The note names no command and is the same whether the interrupt landed between tool calls or during one.
    A call that ended on its own gets the results with no note.
    Since #1173 an interrupted call returns once its turn has ended with its result message,
    even while a background command the agent left running, such as an `until grep ...` wait on a log, never ends:
    the SDK keeps a call's stream open while such a task runs,
    so `runAgent` reads the call's messages through `untilInterruptedTurnEnds`,
    which tracks each task by its `task_started` and `task_notification` messages,
    and once the interrupt has fired and the result has come, stops each task still running with the query's `stopTask`,
    ends the stream when their notifications have come,
    and then ends the agent's process with `endAgent`, waiting until it has exited.
    The pinned SDK drops an interrupt or a stop_task without an error once it has closed the CLI's stdin,
    so no step waits without a limit; `INTERRUPT_LIMITS` holds them:
    20 s from the interrupt to the turn's result message, 5 s for the stops to settle and again for their notifications,
    3 s for the process to exit once the query is closed, then SIGTERM, and 5 s later SIGKILL.
    Each cell call that takes an interrupt spawns its Claude Code through `spawnInOwnGroup`,
    at the head of a process group of its own, which the signals reach whole,
    and with `SOFTWARE_FACTORY_CALL` set to a value unique to the call.
    Claude Code starts each Bash command `detached`, in a group of its own,
    so once the group has gone `endAgent` reads `/proc/*/environ` for processes still holding that value,
    as when the CLI was killed before it could stop its commands, and ends them the same way.
    The SDK can't read the stderr of a process it didn't spawn, so `runAgent` keeps its tail
    and adds it to a "Claude Code process ..." failure whenever the process dies.
    The call returns its result message's cost, tokens and session, and lists the commands it stopped in `stoppedTasks`.
    A turn that hasn't ended 20 s after the interrupt is cut off: the call returns `ok: false`,
    saying the cell ended its agent, with only the tokens its messages reported and no result message's cost.
    The next call, which resumes that session, gets `stoppedTasksNote` after `interruptedNote`, naming each command the cell stopped.
    A call the cell didn't interrupt still returns only once its tasks have ended.
    Since #1247 `runAgent` reads such a call's messages through `waitOnBackground`,
    which tracks its background tasks by `task_started`, `task_updated`, `task_notification` and `background_tasks_changed`,
    a foreground command Claude Code moved to the background past its 600-second limit included.
    When a task still runs `BACKGROUND_WAIT_MS`, 30 minutes, after the agent's turn ended,
    counted on the call's `sleep` clock from the end of the latest turn,
    it sends `BACKGROUND_STOPPED` into the session's input through `openInput`'s `send`,
    naming each command still running and saying the stage goes on, which starts the agent's next turn in the same session,
    and then stops each with `stopTask`.
    The call returns once that turn ends and the CLI reports `idle`.
    Once it has asked for the stop, the call no longer tells `onWaiting` of the background wait.
    A stop that fails or doesn't settle within `stopMs`, a stopped task with no notification `stopMs` after its stop,
    or a session whose input has closed, ends the agent's process with `endAgent` instead.
    The call then returns the commands as `backgroundStopped`,
    and `ask` resumes the session with `BACKGROUND_STOPPED` naming them, so the agent hears and the stage goes on.
    The worker prints `BACKGROUND_WAIT_LINE` from `src/agent/run.ts` as it starts, as #1247's live evidence.
    The worker prints `LEFT_TASKS_LINE` from `src/agent/run.ts` as it starts, as #1173's live evidence.
    The hook passes the agent's `cwd` to `backgroundRun`,
    and `ask` starts the run there when it lies inside the checkout (`withinCheckout`),
    and at the checkout root otherwise.
    `foldMessages` takes `sessionId` from the first message that names one,
    so a call aborted before its result can still be resumed.
    A call with no session to resume hands the brief back with the run's result,
    once only,
    so an agent that starts its run again on each brief can't hold the stage in that loop.
    When a call ends abnormally,
    on a stop, a usage limit, a lost lease or a failure,
    `ask` aborts the signal it passed to `Shell`
    (`sh` takes an optional `signal` that stops the run's whole process group as its limit does),
    and waits for the call's runs to end before it rethrows.
    A stop or a lost lease that comes after the call is over,
    while `ask` waits on the runs,
    stops them too,
    and `ask` then ends the stage with no further call.
  - Since PBI 636 `backgroundRun` gives back the run's id,
    and the hook's reason (`BACKGROUND_RUN_TAKEN(command, id)`) names that id
    and the tool that reads the run's output, `mcp__factory__background_output`.
    A cell call given `AgentArgs.readBackground` gets that tool from an in-process MCP server named `factory`
    (`backgroundOutputTool`, made with the SDK's `createSdkMcpServer` and `tool`, its input `{ id, offset? }` a zod shape),
    whose handler answers with what `readBackground` read,
    as an error result when the cell denied the request.
    When the call names a factory agent whose definition lists `tools`, `agentOptions` passes a copy with the tool added,
    since Claude Code holds the main conversation to a named agent's tools.
    The engine keeps one `BackgroundRuns` record per cell (`src/cell/background-runs.ts`),
    each run under its owner, the run's branch with the stage and attempt open when the call started.
    `sh` takes an optional `onOutput` that hears each chunk of stdout and stderr as it comes,
    and `ask` writes those chunks into the record in the order printed,
    or, with a `Shell` that hands none on, the run's whole output once it ends,
    then the run's end: its exit code, and the limit when the cell stopped it there.
    A read by the run's own attempt says first that the run is still running,
    or that it has printed nothing yet,
    or, once it has ended, its exit code or the time limit the cell stopped it at,
    then gives at most `MAX_READ_CHARS` (20,000) characters of its stdout and stderr:
    the end of the output, or the part from `offset` on,
    with how many characters it has printed and the offset to read the rest or only what comes next,
    since Claude Code doesn't hand the model a tool result much larger than that.
    A read of a run another attempt or another cell started, or of an id the cell never gave out, is denied,
    with a reason that says the agent can only read the output of background processes its own attempt started,
    and none of the run's output.
    Each read adds a `{"type":"background_output","id":...,"command":...,"denied":...}` line to the attempt's record,
    naming the run's id, and its command when this cell started the run (null for an id it never gave out, such as another cell's run),
    a denied one with its `reason` too,
    and the engine's `end` appends the attempt's lines to the transcript it uploads.
- [ ] **Step 2:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 3:
  Implement `runAgent`.**
  Call `query({ prompt, options })` with `model`,
  `cwd`,
  `maxTurns` and the `AbortController` behind `signal`,
  plus the options for its mode.

  In `cell` mode:
  - `settingSources: ["user", "project"]`,
    so the vendored `~/.claude/agents` and the repo's own `.claude/` load.
  - `agents`,
    holding the named agent's definition read from `cell/claude/agents/` when the run names `factory-self-reviewer`,
    `factory-pr-addresser` or `factory-pr-reviewer`.
    A definition passed this way outranks a checkout's `.claude/agents/` file of the same name ("Programmatically defined agents take precedence over filesystem-based agents with the same name",
    [Agent SDK subagents](https://code.claude.com/docs/en/agent-sdk/subagents),
    "Filesystem-based definition"),
    so a branch can't swap in its own reviewer,
    addresser or PR reviewer (PBI 96,
    PBI 129).
  - `permissionMode: "bypassPermissions"`,
    which is safe only because the cell is a throwaway container holding a one-repo token.
    The SDK also requires `allowDangerouslySkipPermissions: true` for that mode.
  - `sandbox` from the sandbox probes,
    Task 2 Step 8 for local containers and Task 19 Step 9 for Azure:
    the egress allowlist when the sandbox can start,
    otherwise omitted.
    Locally it's omitted,
    because bubblewrap can't start under Docker Desktop,
    and Task 13's egress proxy enforces the allowlist instead.
    In Azure,
    Task 19 Step 9 decides.
  - `disallowedTools` holds each of `WebSearch` and `WebFetch` that `webTools` leaves out,
    so with the default `[]` both are denied.
    This only stops the model being offered a tool.
    The fence is Task 12's gateway,
    which refuses the same tools in any request body,
    since an agent with a shell can call the gateway directly (spec §6 "Web tools").

  In `judge` mode:
  - `settingSources: []`,
    so nothing on disk loads;
  - no `permissionMode`,
    so the default applies;
  - `tools: []`,
    which the pinned SDK's types document as the way to disable every built-in tool;
  - `strictMcpConfig: true` with no `mcpServers`,
    so no MCP server from a project,
    user or plugin config starts;
  - `disallowedTools: ["*"]`,
    which the SDK reference gives as the way "to deny every tool" ([TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript)).
    The pinned 0.3.358 types don't mention `"*"`,
    so judge mode sets all three.
    A live judge-mode run on Haiku succeeded,
    and its `init` message listed no tools and no MCP servers.

  Add a unit test asserting that the options built for `judge` mode contain none of the cell-mode settings.
  Add another asserting that cell mode with no `webTools` denies both `WebSearch` and `WebFetch`,
  and with `webTools: ["WebSearch"]` denies only `WebFetch`.

  The spike may show that the SDK refuses the OAuth token.
  In that case `runAgent` spawns `claude -p --output-format stream-json --verbose`,
  with the same model and cwd,
  and feeds the parsed lines to `foldMessages`.
  The CLI emits the same message shapes,
  so nothing else changes.
- [ ] **Step 4:
  Run the unit tests.**
  Expected:
  PASS.
- [ ] **Step 5:
  Run the live test.**
  `run.live.test.ts` runs only with `CLAUDE_CODE_OAUTH_TOKEN` set.
  It asks Haiku for one word and asserts `ok`,
  `costUsd > 0` and `model === "claude-haiku-5-5"`.
  Run it in the cell image.
  Expected:
  PASS.
- [ ] **Step 6:
  Commit** `feat(agent): Agent SDK runner with cost and limit folding`.

---

### Task 12: Cell API in the control plane

**Files:**
- Create:
  `src/control/cell-api.ts`,
  `src/control/cell-api.test.ts`,
  `src/control/board.ts` for Run contract 8's mirroring,
  `db/migrations/003_cell_api.sql`,
  and `src/http/server.ts`,
  which is a plain `node:http` list of handlers that Task 15 extends
- Modify:
  `src/store/runs.ts`,
  `src/store/items.ts`,
  `src/adapters/types.ts` and `src/adapters/fake.ts`,
  `src/control/model-gateway.ts` and its test

**Interfaces:**
- Consumes:
  `renewLease`,
  `transitionItem`,
  `appendEvent`,
  `RepoHost.cellToken`,
  `RepoHost.openReviewComments`,
  `RepoHost.readFile`,
  `RepoHost.checksOnSha`,
  `RepoHost.onBranch` and `parseRepoConfig`.
- `cellApi(deps): Handler` takes `{ pool, secret, repoHost, backlogFor, stageAfter, uploadUrl, gateway: { upstream, ownerToken }, webToolsOf, killSwitch?, now? }`.
  `killSwitch()` is true while the kill switch's env flag is on,
  and defaults to reading `FACTORY_KILL=1`.
  Three of these stand in for code that other tasks own,
  and the cell API imports none of that code:
  - `stageAfter(sopVersion, stageId)` names the next stage in the pinned SOP,
    from Task 9's `loadSop`;
  - `webToolsOf(configYaml)` is `parseRepoConfig(configYaml).webTools` from Task 9;
  - `uploadUrl(path)` is `blobUploadUrl(FACTORY_BLOB, CELL_BLOB_HOST)` locally,
    and a user delegation key in Task 19.
- `mirror(deps, itemId, to, event, { eventId, seq, question })` carries out Run contract 8 for one transition,
  and the worker calls it from each board mirror outbox row (PBI 219).
  It also closes a withdrawn item's PR when `prState` says it's still open.
  Each effect runs on its own and a failure is logged as `board mirroring: <call> failed for item <id>`.
  Once all have run,
  it throws if any failed,
  so the row is kept and retried.
  Each effect that succeeds is recorded against the row's `seq` and skipped when the row is handled again (PBI 220).
  A record that fails after its call succeeded is logged as `board mirroring: recording <call> failed for item <id>, row <seq>`,
  not as a failed call,
  and doesn't make `mirror` throw (PBI 362).
  The waiting comment is keyed `waiting:<event id>`,
  and quotes the question from the transition's payload.
  A move through `taken_off_board` gets no waiting comment (`waitingNote` in `src/control/board.ts`),
  since the poller posts the off-board question on the issue itself before the move (PBI 583).
  The cell API's `scenarios_written` and `blocked` carry it,
  the scheduler's `reopened_signoff` and `reopened_question` carry the body of the open question they revive,
  and an override into SignOff or NeedsInput carries the item's open question of that kind,
  when there is one.
- `transitionItem` and `overrideItem` write one console line (PBI 105,
  `transitionLine` in `src/control/console-log.ts`) for each committed transition,
  such as `item 95: Eligible -> NotReady (readiness_failed)`,
  with the item's external id and `override` as the event for an operator's move.
  A rolled-back transition writes nothing,
  because the line is queued with `runAfterCommit`.
- `watch(firstMs, everyMs, say, slow?)` in `src/control/slow-work.ts` (PBI 134) times one piece of work,
  so a database transaction that never ends can't freeze the factory with nothing in its log.
  `tick`,
  `pollOnce` and `cellApi` each take an optional `slow: { log?, clock? }`,
  which defaults to `console.warn` and the real clock,
  and each ends its watch however its work ends,
  an error included.
  A scheduler tick still running after 5 minutes logs `slow: the scheduler tick has run for 5 minutes, in step "expiring leases"`,
  and logs again every 5 minutes,
  naming the step it is in at that moment.
  A board poll does the same as `slow: the poll of board <backlog_source.url> has run for 5 minutes, in step "listing new and changed items"`.
  A cell API request still open after 60 seconds logs `slow: the cell API request POST /stage for run <run id> has been open for 60 seconds`,
  once.
  The model gateway takes the same optional `slow` in `GatewayConfig`,
  and `cellApi` passes its own,
  with the run id in the `Grant` its credential check returns.
  A model request whose upstream hasn't sent its response headers 60 seconds after the gateway forwarded it logs `slow: the model gateway request POST /v1/messages for run <run id> has had no upstream answer for 60 seconds`,
  once.
  The upstream's headers,
  an upstream error or the cell disconnecting end that watch,
  so a stream that started in time logs nothing however long it runs (`features/pbi-154-slow-model-requests.feature`).
  The tick's steps are `applying overrides`,
  `stopping every cell`,
  `expiring leases`,
  `chasing questions`,
  `polling merged CI` and `starting the next item`.
  The poll's steps are `reading the board`,
  `listing new and changed items`,
  `reading the PRs of items in review`,
  `checking the items the factory holds`,
  `checking readiness` and `saving the cursor` (`features/pbi-134-slow-work-warnings.feature`).
- `003_cell_api.sql` adds `question.decision` (`approve`,
  `changes` or `answer`),
  which `decide` writes in Task 15 and `/context` returns as `decision.kind`,
  and `check_watch(run_id, sha, first_asked_at)`,
  which starts each sha's 10-minute clock.
  `POST /pr` starts the clock again for every sha of the run when it first records the run's PR (#701).
  `/context` returns `decision.kind` `unlocked` instead,
  with the override's reason as `text`,
  when the item's latest `unlock_scenarios` override in this run is newer than the run's last decided question (PBI 358).
  An unlock or a `changes` decision holds until an `approve` comes after it,
  so an answer to a question Specify asked since then doesn't replace it:
  `decision` keeps the kind and text of the newer of the two,
  and adds `answer`, the newest answer since, when there is one (PBI 500).
  `decisionOf` in `src/control/cell-api.ts` decides it.
- Produces the routes below,
  all under `/internal/cells/:runId`,
  all with `Authorization: Bearer <runToken>`.
  The token is `HMAC-SHA256(CELL_SECRET, runId + ":" + generation)` in hex.
  A bearer token that isn't shaped like a run token,
  64 lowercase hex digits,
  gets 401 before the body is read or the run is locked (PBI 223,
  redesign step 4b).
  That covers a user's sign-in token,
  which is a JWT,
  and a missing token,
  so the cell API never accepts a user's token.
  Every route then checks the token with `timingSafeEqual` and then checks that `generation` is the item's current one.
  A failure of either check gets 409 with no write,
  which tells a cell its lease has moved on.
  Both checks run under the item's row lock,
  in the transaction that holds the route's writes,
  so a re-claim can't land between check and write.
  The run token is checked before the body is judged,
  so a fenced cell gets 409 even for a request that would get 400.
  A body over 1 MiB gets 413 and is drained,
  not kept,
  because the gateway shares this listener and is on public ingress in Azure.
  - `POST /lease` takes `{ generation }` and returns `{ ok: true, stop: boolean, restarting?: true }`.
    `stop` is true when the kill switch,
    a pause or a stop-run override is active.
    A restart being prepared doesn't set it:
    it adds `restarting: true` instead,
    so the cell finishes its stage and ends its claim at the stage boundary (PBI 301).
    A factory `drain` adds `restarting: true` the same way (PBI 379).
    So does a red `main` (PBI 562):
    while a `main_break` charged to an item still stands,
    a cell that isn't a standing break's bug item's gets `restarting: true` and `mainRed: true`,
    and the engine also ends its claim once Specify passes,
    before it posts `scenarios_written`.
    One whose open attempt is open-pr's, address's or pr-review's gets `stop: true` instead,
    since each waits on CI that runs against the red `main`.
    Its stopped report ends the claim,
    the lease_expired recording `reason: "main_red"`,
    unless the report carries `ciPending`, which ends it through `ci_pending` instead (PBI 515),
    and the next claim resumes that stage from the work-in-progress commit, its brief saying so.
    Pr-review runs while the run is still at open-pr or address,
    so when a stopped pr-review attempt is the run's last one, the base merge aside,
    `/context` hands `resume` for pr-review,
    and only pr-review's addresser is briefed to carry on from the work.
    A release under a red `main` ends the claim too,
    unless a stop-run override is on the item.
    With `stop` true,
    `restarting` and `mainRed` are left out.
    The kill switch is either half of Task 13's definition:
    `FACTORY_KILL=1` or a `kill` override.
  - `POST /github-token` returns `{ token, expiresAt }`.
  - `GET /context` returns the fields Run contract 5 lists,
    and `effort`,
    the effort setting as `currentEffort` reads it when the cell asks (PBI 319).
    `decision` comes only from questions asked since the run started,
    so a run that `criteria_changed` started never sees the previous run's decision.
  - `POST /policy-results` takes `{ file: "pr-review" | "dod", source: "repo" | "default", stageId, attempt, checkedSha, verdicts: Verdict[] }` and writes them to `policy_result` for the run.
    Run detail shows each criterion's verdict from its latest stage attempt.
    A `person` verdict outside `dod.md` gets 400,
    so a cell can't turn a `pr-review.md` fail into an unticked checklist line.
  - `POST /pr` takes `{ prNumber, prUrl }` and records them on the run,
    so the control plane starts polling that PR's checks (Run contract 6).
    The first one starts the review clock,
    `run.reviews_seen_at`,
    and a later one leaves it (Run contract 10,
    PBI 191).
    The stored URL is built from the run's repo and `prNumber`,
    and a `prUrl` that differs gets 400,
    here and on `pr_opened`,
    because the board links it from a public item.
  - `GET /checks?sha=<sha>` returns `{ status: "pending" | "success" | "failure" | "cancelled" | "none", failedChecks: { name, url, log }[] }` for that commit on the run's branch.
    `cancelled` is a commit whose only unpassed checks were cancelled,
    which neither failed nor passed (PBI 423).
    On `failure`,
    `failedChecks` comes from `RepoHost.failedChecksOnSha`:
    each failed check's name and URL,
    and the last 100 lines of its log for the first 5 (`LOGGED_CHECKS`).
    A later check,
    or one whose log the host can't give,
    has a null `log`.
    Otherwise it is empty (PBI 232).
    Each log line is cut at 500 characters and the tail at 20,000,
    as `failedChecksOnSha` describes.
    The engine's finding for a stage CI failed at,
    open-pr,
    pr-review or address,
    names each one,
    with its log fenced as data,
    so green's retry sees why CI failed.
    `ciLogs` in `src/cell/engine.ts` builds that finding and caps it as a whole,
    so a host that skips the caps or a run with many failed checks still can't swell it,
    since every later Green brief copies it:
    the first 5 failed checks get a log,
    sharing one 20,000-character budget,
    the next 20 are named by name and URL only,
    the rest are counted,
    and the finding stays under 40,000 characters (`CI_LOGS_CHARS`).
    When `/ci-checks` named no failed check but `/checks` named some,
    the finding leaves out the "named no failed check" line.
    The control plane reads it on each request through its own `RepoHost.checksOnSha`,
    so the cell never sees a check API,
    per Run contract 6.
    The first request for a sha records it in `check_watch`,
    which starts its 10-minute `none` clock,
    and `none` from the host reads as `pending` until then.
    The first `POST /pr` that records the run's PR sets `first_asked_at` to its own time on each of the run's rows,
    so the clock starts again from there (#701).
    A sha that `RepoHost.onBranch` doesn't place on the run's branch gets 400,
    and so does one it places on main,
    since the branch starts from main and main's commits are its ancestors too.
    So a cell can't ask about main's green head.
    Before that 400,
    `/checks` asks `RepoHost.onBranch` again after each wait in `ON_BRANCH_WAITS_MS`,
    1, 2, 3 and 4 seconds and then 5 seconds four times,
    30 seconds in all,
    since GitHub can take a few seconds to show a commit that was just pushed and a 400 is never retried (PBI 617).
    A sha the branch shows by then is answered with its checks,
    and a sha the branch already shows is answered at once.
    The waits go through `CellApiDeps.sleep`,
    so a test moves its own clock in place of waiting.
    The run's row stays locked while it waits,
    which holds up a lease renewal by 30 seconds at most.
    The other routes that take the `/checks` rule ask once.
  - `POST /rerun-checks` takes `{ sha, checks: string[] }` and re-runs the named checks that failed on that commit through `RepoHost.rerunChecksOnSha`,
    answering `{ ok: true, rerun, refused }`,
    the checks re-run and each refused check with why (PBI 233).
    It takes the same sha checks as `/checks` and gets 400 for the same shas,
    and for an empty `checks` or a repo host that can't re-run.
    In the same transaction as the call,
    it inserts a `ci_rerun` row for the run and sha,
    and gets 400 when one is already there,
    saying the checks on that commit were already re-run once.
    When the host re-runs none of the checks the call fails and rolls the row back with the transaction,
    since nothing was re-run.
    Once any check was re-run the row stays,
    with `checks` cut to the ones that were,
    so a partial re-run still counts as the commit's one re-run.
    The GitHub repo host reads the commit's check runs and refuses,
    before it re-runs anything,
    when a named check didn't fail there.
    Re-running one Actions job starts a new attempt of its whole workflow run,
    and GitHub refuses to re-run another job of that run while it runs,
    so it reads each failed Actions check run's workflow run with `GET /repos/{owner}/{repo}/actions/jobs/{id}` and calls `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs` once per workflow run,
    which needs the App's `actions: write` and re-runs every failed job of that run.
    It re-requests a check another App reports with `POST /repos/{owner}/{repo}/check-runs/{id}/rerequest`.
    Each of those is asked for apart,
    so one refused leaves the others started.
    It rejects only when none was re-run,
    with a `RerunRefused` that lists each check's reason,
    and the cell then charges the red CI as it stands.
    `refusedReason` gives each reason (PBI 420).
    It always names the HTTP status GitHub answered.
    When GitHub's message in the response is empty or only blank lines,
    it names the route GitHub refused too,
    as in `GitHub answered 403 to POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs with no message`.
    Otherwise it's `GitHub answered <status> to <route>: ` and the first line of the message that has text in it.
    The message is read from the response's data,
    since Octokit appends the documentation URL to an empty one.
    `POST /rerun-checks` logs one line for each check the host refused,
    naming the run, the commit, the check and the reason.
  - `GET /pending-checks?sha=<sha>` returns `{ checks: string[] }`,
    the names `RepoHost.pendingChecksOnSha` gives for the checks still pending on that commit,
    for the question a cell asks when CI stays pending past the repo's `ci_pending_minutes` (PBI 234, PBI 853).
    It takes the same sha checks as `/checks` and gets 400 for the same shas.
  - `GET /ci-checks?sha=<sha>` returns `{ checks: { name, conclusion: "success" | "failure" | "pending", url }[] | null }`,
    each check run CI reported on that commit by name,
    through `RepoHost.ciChecksOnSha` (PBI 229).
    A completed run that ended neutral or skipped reads as `success`,
    as `checksOnSha` reads it,
    and any other end reads as `failure`.
    A commit with no check runs gets `null`,
    and so does a sha that isn't one of the run's own commits by the `/checks` rule.
    So a commit the cell hasn't pushed yet reads as one CI hasn't reported on,
    and its `dod.md` lines run their commands.
    A sha that isn't a commit sha gets 400.
    With `on=base` it reads a commit on the base branch instead,
    by `RepoHost.onBranch`,
    and gives null for any other commit,
    so a cell can tell a CI failure the base shares from its own (PBI 292).
    Any other `on` gets 400.
    The GitHub repo host reads each failed GitHub Actions check run's job log,
    `GET /repos/{owner}/{repo}/actions/jobs/{id}/logs`,
    which needs the App's `actions: read`,
    and gives the tests `failingTests` finds there,
    with each line's timestamp dropped,
    as the check's `failingTests`.
    A log it can't read,
    or one naming no test,
    leaves `failingTests` out,
    so the check still goes back with its name and URL.
  - `POST /stage` takes `{ stageId, attempt, status: "started" | "passed" | "failed" | "stopped", model, effort, tokensIn, tokensOut, costUsd, transcriptRef?, reportRef?, usage?, message?, scenarioNotes?, supersededBy? }`.
    A report whose `model` is missing or blank,
    or whose `effort` isn't one of `EFFORTS`,
    answers 400 and stores nothing (PBI 319).
    It writes `stage_run` and,
    on `passed`,
    `run.next_stage` per Run contract 1.
    A `passed` self-review report writes its `scenarioNotes`,
    the string entries only,
    or none when it sent none,
    to `run.scenario_notes`,
    replacing what an earlier pass kept (PBI 152).
    `message` is the stage agent's final text for the attempt,
    and Floor shows it as the item's last agent message (Task 15).
    PBI 15b adds the `stage_run.message` column,
    has `/stage` cut `message` to its first 500 characters before storing it,
    so a long or hostile text is never stored whole,
    and has the engine's closing `/stage` call send it (Task 14).
    A `failed` report carries `failureReason`,
    which `/stage` stores in `stage_run.failure_reason`, from migration 033,
    cut to its first 2000 characters (#756).
    An address attempt's report also carries `finished` and `deniedTools` (#545),
    which `/stage` stores in `stage_run.finished` and `stage_run.denied_tools`, from migration 035.
    `finished` must be a boolean, and `deniedTools` a list of `{ tool, input }` with `input` an object,
    or `/stage` answers 400 and stores nothing (`deniedToolsOf` in `src/control/cell-api.ts`).
    It keeps at most 50 calls, cuts each tool name to 200 characters,
    and each string in an input, keys included, to 1,000, keeping at most 50 items of any list,
    so a denied `Write` never stores its whole file.
    Each NUL and each unpaired surrogate becomes U+FFFD, since Postgres refuses both in `jsonb` and one denied call would otherwise fail the whole report.
    Another stage's report sends neither, and stores null in both.
    The report of a Red attempt that reached its real run of `bdd.run` also carries `redEvidence` (#820),
    `{ report, scenarios: [{ name, verdict }] }` with each verdict `red`, `green`, `crash` or `not run`,
    which `/stage` stores in `stage_run.red_evidence`, from migration 036 (`redEvidenceOf` in `src/control/cell-api.ts`).
    A malformed one gets 400 and stores nothing.
    It keeps at most 500 scenarios and cuts the path and each name to 1,000 characters.
    A `started` report's `briefedFindings` is kept as the stall check's carry above says (#1292):
    at most 50, each whole up to 40,000 characters, a longer one left out rather than cut,
    and a list that isn't all strings answers 400 with nothing stored.
    A `failed` report with no reason, or a blank one, is stored with `unknown: no message captured`,
    so no failed attempt is ever stored without a reason.
    Any other status stores null.
    The engine's `src/core/failure-reason.ts` picks the reason in this order:
    the stage's time limit,
    an unexpected error's text,
    the exit code of an agent process that died before any message,
    the last message of an agent call that ended in failure,
    the attempt's findings,
    the agent's last reply,
    and then the fallback.
    An attempt that sends the run back to Green, from open-pr, pr-review or address,
    ends through the engine's `failOn`,
    which makes the findings it hands Green the attempt's findings,
    as `attempts()` does for a stage's own retry (#1005).
    So open-pr's reason names the failed check and its URL, or the failed Definition of Done line,
    and never holds the PR body.
    Such a failure is rare, so the worker's `main` prints `FINDINGS_REASON_LINE` from `src/core/failure-reason.ts` once as it starts,
    as #1005's live evidence (#960).
    When `usage.utilization` is at or above `wip_policy.usage_reserve_at`,
    it sets `wip_policy.usage_paused_until` to `usage.resetsAt`,
    or to now plus 5 hours when the event gave no reset time.
    A `stopped` attempt is one a stop cut short,
    and it uses up none of the stage's retries (PBI 140).
    A `stopped` report while a restart is being prepared ends the claim:
    any other attempt of the run still `started`,
    left by a cell that died,
    is closed by `closeStartedAttempts` (PBI 239),
    and the item goes back to Queued through `lease_expired`,
    with `run.next_stage` where it was,
    so the restarted factory starts it again without waiting out the lease.
    Under a pause or a stop-run the claim stays,
    so the scheduler's handling of those holds.
    A `stopped` report with `supersededBy`,
    the branch's head on origin,
    comes from a stage whose wait on CI a later push to the branch ended by cancelling the run on its commit (PBI 423).
    It ends the claim under a pause or the kill switch as well,
    but not under an operator's stop-run on the item:
    that keeps the claim,
    so the scheduler stops the run,
    fails the item and holds it rather than dropping the stop.
    Otherwise,
    when no restart already ended it,
    the item goes back to Queued through `ci_superseded`,
    whose payload names the stage,
    the attempt and that head,
    with `run.next_stage` where it was.
    `GET /context` offers no `resume` for such an attempt,
    so the next claim starts the stage afresh from the branch's newest commit.
    A `stopped` report with `ciPending: { sha, since }` comes from a stage that pushed `sha` and found CI on it still running (PBI 515).
    It ends the claim as `supersededBy` does,
    through `ci_pending`,
    whose payload names the stage,
    the attempt,
    the commit, `since`,
    and `capMinutes`, the `ci_pending_minutes` the control plane reads from the run's pinned config at `config_sha`, not the report's, so an untrusted cell can't hold its item on CI as long as it likes,
    and sets `run.next_stage` to the stage,
    pr-review included.
    `GET /context` offers no `resume` for such an attempt either,
    but `ciWait: { stageId, sha, since }`,
    with address's `fixed` too when its report named one,
    and its `seen`, each thread the attempt read and left open with the thread's trusted comment count then, its reply counted (#808),
    and open-pr's `pr` when its report carried one.
    `ciPendingOf` takes a `since` later than the control plane's `now` as `now`,
    so a cell with a skewed clock can't hold the item past the pending-CI cap,
    and keeps an earlier `since` as given,
    since a wait carried over from an earlier claim began before this attempt.
    It turns down a report's `capMinutes` that isn't a whole number above zero with a 400, and keeps none (PBI 853).
    A report whose stage ended its claim on a run a person cancelled, while the branch still pointed at the commit,
    carries `ciPending.cancelledAt`, when the run was cancelled, the latest `completedAt` of a check `/ci-checks` names as cancelled,
    or the time CI was read when none says.
    `ciPendingOf` turns down one that isn't an ISO time with a 400, takes one later than `now` as `now`,
    and the ci_pending transition records it as `cancelledAt` (#1040).
    It keeps at most 100 `fixed` threads and 100 `seen` ones,
    and cuts `pr`'s summary to 60,000 characters,
    its reasons to 20 and its scenarios to 500,
    each string to 500 characters.
    The ci_pending record comes before the wrap-up of a restart being prepared,
    a drain or a red `main`,
    which would otherwise end the claim through `lease_expired`,
    so the next claim finds no wait and runs the open-pr agent or the PR addresser again on a commit already pushed.
    So a `stopped` report with `ciPending` ends the claim through `ci_pending` under any of those too,
    unless a stop-run override is on the item.
    The scheduler's claim skips a Queued item whose last transition is `ci_pending`,
    while its cap hasn't passed since `since` and `checksOnSha` on that commit answers `pending`,
    or `none` within `NONE_AFTER_MS`, 10 minutes, of `since`,
    as `GET checks` reads no checks yet as pending that long.
    It reads `success` or a finished `failure` as `none` too while a check the repo requires on `main` has reported neither a check run nor a commit status on the commit.
    `requiredChecks` names the required checks, which the GitHub host reads from the branch's protection and its rulesets,
    and `reportedChecksOnSha` names the check runs and commit statuses on the commit, in any state,
    so a fast `lint` that passed or failed before `ci` started doesn't free the item (#759).
    The worker prints `REQUIRED_CHECKS_LINE` once as it starts, as #759's live evidence.
    It asks each repo's required checks at most once per pass, and only for a commit whose CI otherwise passed or failed
    and that some item has waited on for less than those 10 minutes, since past them the answer can't hold it.
    A `cancelled` commit skips this test: only the cancelled run's rule below holds it (#1040).
    A host without `requiredChecks`, or a read of them that fails for any reason but GitHub's rate limit, requires none,
    and a read of the commit's reported checks that fails for any other reason counts none as missing.
    When the rate limit refuses either read, the commit's items are held within those 10 minutes.
    When it refuses any other read of CI, they are held as while CI still runs (#826).
    The cap is the `capMinutes` the ci_pending transition recorded,
    the `ci_pending_minutes` the cell waited under,
    so the scheduler frees the item when the cell would ask,
    even when `main`'s config.yml has changed since the run pinned its own.
    `withinCap` uses it first.
    Only a wait whose transition recorded no cap, one from before PBI 853,
    is held by the repo's `ci_pending_minutes` on `main` through `capsOf`,
    60 when the key is missing (PBI 853).
    It skips one whose `checksOnSha` answers `failure` too,
    when `ciChecksOnSha` on the commit still has a check `pending`,
    since the item's claim would count that as CI still running.
    It skips one whose transition's `rerun.old` names a check that still shows that old run,
    by the same URL and no later finish, when `checksOnSha` answers `failure` with no check `pending`,
    since the claim that re-ran the failed checks counts that as the re-run still running (#974).
    It skips one whose transition records `cancelledAt` while `checksOnSha` answers `cancelled`,
    `commitsAfter` on the run's branch names no commit after the waited one
    and `onBranch` says the branch still holds it,
    for `PENDING_CI_CAP_MS` from the earlier of `since` and `cancelledAt`, whatever the cap (`cancelledWaitEnds`).
    `withinCap` keeps such a wait while either that hour or its pending cap from `since` has time left,
    and `heldOnCi` chooses by what CI reads: the hour while CI stays `cancelled`, the cap for anything else.
    So a re-run still running holds it as pending CI does, and one that finished, a newer commit on the branch,
    a force-push that leaves the commit off it, or a branch read that fails frees it (#1040).
    The branches of all such items are read at once, with the commits, both reads of each together.
    `waitingOnCi` in `src/store/ci-wait.ts` asks these questions for every such item at once,
    once per repo and commit however many items wait on it (PBI 728),
    so with ten items waiting the Floor and the scheduler's tick wait about one answer, not ten.
    #728's scenarios show this by count, not by clock (#783):
    their fake repo host holds every read of CI open until a step releases it,
    and a step checks it held a read for each waiting commit before it released any.
    A read that fails leaves only the items on its commit claimable.
    Floor's "Production Line" reads an item held back this way as "Waiting on CI".
    A host that can't answer doesn't hold the item back.
    #725: `waitingOnCi` also skips each item of `headWaits`, Queued or answered and neither held nor blocked, as `prWaits` picks them, whose open run is at address with a PR,
    while `ciOnHead` finds anything unfinished on the PR's head, as `prState` reads it:
    a check run, status or check suite `reportedChecksOnSha` names as pending, or a check `requiredChecks(repo, "main")` names that it doesn't list.
    `reportedChecksOnSha` reads names and states only, never a job's log, so a held item costs the same few requests each tick whether its checks failed or not.
    `heldOnHead` reads each repo's rules once, and each PR and head once, all at once, and holds the item while the repo's `ci_pending_minutes` on `main` haven't passed since its wait on the current head began.
    A read GitHub's rate limit refused holds the item too, as `ciOn` does (#826).
    When every unfinished thing on the head is a required check that hasn't reported and `checksOnSha` reads the head as cancelled, the item is neither held nor overdue, whichever way it came to wait, and `unfinishedOnHead` names nothing there.
    `heldOnHead` also names in `moved` each `ci_pending` item whose PR's head was read and isn't its commit any more, and `waitingOnCi` drops those from what `heldOnCi` holds.
    `waitingOnCi` asks the host for each repo's required checks, and each commit's checks, once for both functions.
    A `ci_pending` item is a head wait as well, with its recorded `since` and cap while the head is still the commit it waited on.
    Past that cap it is overdue on that commit too, so `GET checks` reads the commit by `unfinishedOnHead`, and `GET context` hands back the item's own wait whole.
    It isn't overdue while `checksOnSha` reads that commit as cancelled, so its claim asks about the cancelled run (#1040).
    On a newer head it is overdue once that head's own limit has passed, and `GET context` then hands the cell its wait with `headWait`'s commit and start, keeping the threads it fixed and read.
    When its transition names `cancelledAt` and the head is still its commit, `heldOnHead` leaves it to `heldOnCi`'s hour while `checksOnSha` reads `cancelled`, so a required check the cancelled run never reached doesn't hold it longer.
    `headSince` keeps that in `head_wait`, one row per item: every head read and when its wait began, the item's last transition, its answer, or its recorded wait for the first head read in a wait, and the read's time for each head after it, so a push while the item waits restarts the limit.
    An item queued by a cell's hand-back of a claim it did no work in (#1408) keeps the start `head_wait` has for the same head.
    So does one whose claim recorded a `headWait` and ended with no attempt past it: none but the base merge's, or only ones stopped with no transcript and no tokens, whose agent never ran.
    Once the `ci_pending_minutes` have passed, the item is claimable, and `claimNext`'s `claimDetail` hook records `headWait: { sha, since }` on the claim's `claimed` transition through `overdueHeadWait`.
    `GET context` hands that to the cell as its `ciWait` at address, with an empty `seen` and `unread: true`, when no other wait applies,
    and `GET checks` and `GET pending-checks` read that head by `unfinishedOnHead`, the same rule, so the cell asks the pending-CI question at once and names what is unfinished.
    The cell carries `unread` on through a `ci_pending` report and the question's `pendingCi`, and once CI has finished the addresser is briefed on every trusted comment, review summaries included.
    When CI on that head failed, the addresser answers those comments first, with the failure in its brief, before the run goes back to Green.
    `pendingCiOutcome` in `src/watcher/poller.ts` leaves a head wait's question open while `unfinishedOnHead` names anything on its commit.
    It knows such a question by `unread` in its `pendingCi`, or by the `headWait` of the item's last `claimed` transition naming the same commit.
    A required check that hasn't reported is left out of all of these reads while `prState` answers `mergeable: false`, since only address's merge of the base lets a `pull_request` workflow report it.
    So is each commit status and unreported required check that a pending-CI question about the same commit named, once a person answered it (`answered_by` set), as `answeredOnHead` and `pendingCiNames` read them from the question's `pending_ci` and body.
    A check run is never left out.
    At address, `GET checks` answers `success` for such an answered commit when nothing else on it is unfinished and `checksOnSha` reads `pending` or `none`, as it does when no check run reported.
    The GitHub host reads `reportedChecksOnSha` from the check runs, the combined status and, when neither is unfinished, the check suites, and required checks from the branch read's `protection.required_status_checks` and from the rulesets that apply to the branch.
  - `POST /release` takes `{}`.
    A cell that a stop found between a stage's `passed` report and its transition has no open attempt to report `stopped`,
    so it sends this instead before it exits (PBI 140).
    So does a cell that finished a stage while a restart was being prepared or the factory drains,
    and starts no further stage (PBI 301,
    PBI 379).
    While a restart is being prepared or the factory drains,
    it ends the claim the same way a `stopped` report does,
    with one `lease_expired` transition whose payload has `reason: "restart"` under a restart and otherwise `reason: "drain"`,
    plus `drain: true` under a drain.
    Under a drain without a restart,
    a release reads the same overrides `/lease` does and ends the claim only while none of a pause,
    the kill switch or a stop-run is set,
    since the route can't tell a release at a stage boundary from one a stop sent,
    and the handling of those keeps the claim.
    Outside both it changes nothing.
    A `stopped` report ends the claim only under a restart,
    since under a drain alone the stop came from a pause,
    the kill switch or an operator,
    whose handling keeps the claim.
  - `POST /sop-move` takes `{ from, to }` (PBI 173).
    It sets `run.sop_version` to `to` and appends one `sop_moved` event on the item,
    with actor `system` and payload `{ from, to, runId }`,
    which Activity shows as `from → to`.
    The run keeps its `config_sha` and `next_stage`.
    A run already on `to` gets `{ ok: true }` and nothing is written,
    so a repeated call logs the move once.
    A `from` other than the run's `sop_version` gets 400.
  - `POST /transition` takes `{ event: ItemEvent, question?: { kind: "needs_input" | "sign_off"; body: string; baseFailure?: { sha: string; tests: string[]; base?: string } }, scenariosSha?: string, lockedFiles?: string[], prNumber?: number, prUrl?: string, resumeAt?: string, tier?: "Low" | "Medium" | "High", tierReasons?: string[], featureChange?: { path: string; reason: string; before: string; after: string }[] }`.
    A cell may send only `scenarios_written`,
    `blocked`,
    `pr_opened`,
    `retries_exhausted`,
    `usage_limited` and `feature_change_requested`,
    and any other event gets 400.
    `feature_change_requested` needs a non-empty `featureChange`,
    each entry a file in the run's `locked_files` with a reason and both versions, or it gets 400.
    `requestFeatureChange` in `src/store/feature-change.ts` stores it in `run.feature_change` and moves the item,
    and the move's payload carries it,
    so the worker's board mirror posts it on the PBI once with `mirrorFeatureChange`,
    keyed `feature-change:<eventId>` (PBI 364).
  - `POST /upload-url` takes `{ kind: "transcript" | "report", stageId, attempt }` and returns a write-only SAS URL,
    signed locally from the Azurite connection in `FACTORY_BLOB`,
    with its host swapped for `CELL_BLOB_HOST` as Task 2 Step 8 proved,
    and in Azure with a user delegation key,
    for `<kind>s/<runId>/<stageId>-<attempt>.<jsonl|ndjson>`,
    valid for 15 minutes.
- `runToken(secret: string, runId: string, generation: number): string`
- The model gateway from issue #33,
  at `/internal/model/*` and outside the 409 rule above.
  It calls `handleModelRequest` from `src/control/model-gateway.ts` with the path after `/internal/model`,
  `upstream` set to `https://api.anthropic.com`,
  and `ownerToken` reading the control plane's own `CLAUDE_CODE_OAUTH_TOKEN`.
  Its `verify` splits the stand-in `<runId>.<generation>.<runToken>` and accepts it only when the run token matches `runToken` under `timingSafeEqual` and the generation is the item's current one.
  Every refusal is the gateway's 401,
  so a fenced cell can't reach the model either.
  The gateway already refuses any path outside its allowlist with 404.
  - **Request check.**
    `verify` changes from a boolean to `{ webTools: WebTool[] } | null`,
    where null refuses.
    `webTools` is the run's pinned repo config,
    read once per run with `RepoHost.readFile(repo, config_sha, ".factory/config.yml")` and `parseRepoConfig`,
    then cached by `(repo, config_sha)`,
    which never changes for a run.
    A failed read answers 503,
    not 401,
    so a GitHub outage doesn't look like a bad credential to the cell.
    The gateway then reads each `/v1/messages` and `/v1/messages/count_tokens` body,
    up to 32 MiB,
    with 413 above that.
    It fails closed:
    it answers 400,
    and sends nothing upstream,
    for any of these:
    - a `Content-Encoding` other than `identity`;
    - a body that `JSON.parse` rejects;
    - an `mcp_servers` key;
    - a `tools` entry whose `type` is neither absent nor `custom`,
      unless the type starts with `web_search_` and `webTools` holds `WebSearch`.
      A `web_fetch_*` tool is always refused:
      the API fetches its URLs from Anthropic's servers ([web fetch tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool)),
      while Claude Code's WebFetch fetches in the cell and never sends it,
      so `WebFetch` in `webTools` only lifts the agent's deny list;
    - an object anywhere in `messages` or `system` whose `source` is an object with a `type` other than `base64`,
      `text` or `content`.
      The walk skips the `input` of `tool_use` blocks and never enters `tools`.
      The API reads neither as content,
      and a JSON schema for a parameter named `source`,
      such as AskUserQuestion's `metadata.source`,
      is an object with `type: "string"`.
      A `url` source makes Anthropic's servers fetch that URL ([vision](https://platform.claude.com/docs/en/build-with-claude/vision),
      [PDF support](https://platform.claude.com/docs/en/build-with-claude/pdf-support)),
      which is another way past the egress allowlist.

    Claude Code sends its own tools as custom tools and its images as base64,
    so its requests pass.
    What goes upstream is `JSON.stringify` of the object the gateway checked,
    with `content-length` reset and `transfer-encoding` dropped,
    so a parser that reads the original bytes differently,
    such as one keeping the first of two `tools` keys,
    never sees them.

- [ ] **Step 1:
  Write failing tests** against `startTestDb()` and a request helper:
  - **Model gateway.**
    With a fake upstream,
    a stand-in for the current generation reaches it with the owner's token.
    A forged stand-in,
    one from the previous generation after a re-claim,
    and a malformed one (no dots,
    a non-numeric generation) each get 401,
    and the fake upstream receives nothing.
  - **Request check.**
    In `model-gateway.test.ts`,
    with `verify` returning `{ webTools: [] }`:
    - a body whose `tools` holds a custom tool and whose messages hold a base64 image reaches the upstream;
    - a body reaches the upstream when a custom tool's `input_schema` has a `source` property,
      or a past `tool_use` block's `input` has a `source` object;
    - each of these gets 400 and the upstream receives nothing:
      a `tools` entry of type `web_search_20250305`,
      `web_fetch_20250910` or `code_execution_20250522`;
      an `mcp_servers` key;
      an image with `source: { type: "url" }` in a message;
      a document with a `url` source inside a `tool_result`;
      a body that isn't JSON;
      a body with `Content-Encoding: gzip`;
    - a body with two `tools` keys,
      a web search one first and a custom one last,
      reaches the upstream holding only the custom one;
    - with `webTools: ["WebSearch", "WebFetch"]`,
      the web search body reaches the upstream and the web fetch one still gets 400;
    - a chunked request reaches the upstream with a `content-length` and no `transfer-encoding`;
    - a 33 MiB body gets 413.

    In `cell-api.test.ts`,
    the run's config is read once across two model requests,
    and a failed read gets 503.
    The streaming and abort tests still pass,
    since only the request body is buffered.
  - With the current generation's token,
    `/stage` writes one `stage_run` row.
  - **Review Focus 2.**
    After a re-claim bumps the generation,
    each of the nine routes with the old token returns 409,
    and the `stage_run`,
    `event`,
    `item` and `policy_result` tables are unchanged.
  - **End-of-stage order.**
    Calls in Run contract 9 order all succeed.
    A `/stage` sent after the stage's own `/transition` gets 409,
    which is why the order is fixed.
  - `/transition` with `scenarios_written`,
    a `sign_off` question,
    `scenariosSha` and `lockedFiles` moves InProgress to SignOff.
    It inserts the question,
    stores the sha and files on the run,
    and releases the lease.
  - **Every exit releases.**
    Each of `pr_opened`,
    `blocked`,
    `retries_exhausted` and `usage_limited` leaves the item with no `lease_owner` and a generation one higher,
    per Run contract 2.
    `pr_opened` with `tier` writes `run.risk_tier` and `run.tier_reasons`.
  - `/context` after an approved sign-off returns `nextStage: "red"`,
    the `lockSha` and the `lockedFiles`.
  - **Trusted comments.**
    For an address run on a PR whose one unresolved thread holds a comment by an allowlisted user's `github_login`,
    a reply by the App's bot user and a reply by a stranger,
    `/context` returns `trustedComments` with the first two comments only,
    and `threadCommentCounts` counts all three for that thread (PBI 258).
    A thread whose first comment is by the App's bot user,
    the factory's own review's,
    is left out with every reply in it (PBI 130).
    A changes-requested summary from an allowlisted user joins them,
    and one from a stranger doesn't (issue #28,
    `features/pbi-28-review-summary.feature`).
  - `/transition` with `retries_exhausted` moves to Failed,
    and the event payload lists every attempt from `stage_run`.
    The cell sends what the stage failed on as its `question`,
    such as `Green failed after 3 attempts:` and each finding,
    and the payload carries it as `question`,
    so the board's Failed comment quotes it (PBI 382).
    No question row is written,
    since the item waits on an operator,
    not an answer.
  - `/lease` returns `stop: true` while a factory `pause` override is active.
  - `/stage` with `usage: { utilization: 0.72, resetsAt }` sets `usage_paused_until` to that reset time,
    and with `utilization: 0.5` leaves it unchanged.
  - **Board mirroring.**
    Run contract 8,
    asserted against the fake adapter:
    - each transition writes `statusFor[to]`,
      and a null entry writes nothing;
    - a move to Split writes `statusFor.Split`,
      and a missing or null entry writes nothing (PBI 227);
    - every claim calls `claim`,
      including the re-claim of a revived item,
      and Done,
      Failed and Abandoned call `release`;
    - `pr_opened` calls `linkPr`;
    - Done closes the item;
    - SignOff,
      NeedsInput and Failed also post a comment that names what the item is waiting for;
    - a move to NeedsInput through `taken_off_board` writes no status and posts no waiting comment,
      since the issue is off the project and the poller already posted the off-board question on it (PBI 583),
      while a move to NeedsInput through any other event still does both;
    - a move of an item whose `off_board_from` is set writes no status,
      and its `release` and waiting comment take the item's stored repo (PBI 583).
- [ ] **Step 2:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 3:
  Implement** the routes in `src/http/server.ts` and mount them,
  the model gateway included,
  first,
  so they work without a dashboard session.
  Ignore every `x-ms-client-principal*` header on these routes.
  Board mirroring comes from each transition's outbox row,
  which the worker handles (PBI 219),
  so the watcher,
  the scheduler,
  the cell API and the dashboard all mirror the same way.
- [ ] **Step 4:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 5:
  Commit** `feat(control): cell API fenced by lease generation`.

---

### Task 13: Scheduler, launcher and overrides

**Files:**
- Create:
  `src/scheduler/scheduler.ts`,
  `src/scheduler/launcher.ts`,
  `src/store/overrides.ts`,
  `src/scheduler/scheduler.test.ts`
- Modify:
  `aspire-apphost/apphost.mts`,
  which pins Azurite's blob port with `await azurite.withBlobPort(7410)` inside `configureContainer`,
  as Task 2 pins `control` to 7400.
  Then the egress proxy's label stays the same across `aspire run` restarts.
- Since step 2 of the control plane redesign (2026-11-07 design,
  §07 and §12),
  `src/worker/main.ts` runs the egress boot step,
  the tick and the poller,
  and it runs them only while it holds the factory's worker lock (PBI 157).
  That lock is the session-level advisory lock `pg_try_advisory_lock(7401)`,
  beside the migrations' 7400.
  The worker takes it on a `pg.Client` of its own,
  opened with its pool's settings and outside the pool.
  A worker that takes the lock logs that it took the worker lock,
  sets up the egress proxy,
  then starts its jobs.
  One that can't take it logs that another worker holds the worker lock and it is standing by.
  It sets up no proxy,
  ticks nothing and polls nothing,
  and it tries again every 15 seconds.
  The holder runs `select 1` on its lock connection every 5 seconds.
  If that connection errors,
  ends or fails the check,
  the worker stops its jobs and closes the connection,
  and `Worker.done` rejects with an error saying it lost the worker lock.
  `runProcess` then exits the process with code 1,
  and the platform restarts it.
  Under `aspire run` the worker resource runs `src/worker/restart.ts`,
  which runs `src/worker/main.ts` as a child process
  and starts it again after each exit with a non-zero code (PBI 377).
  It waits 5 seconds before the first new start,
  and doubles the wait after each exit that comes within 10 minutes of its start,
  up to 5 minutes.
  A worker that ran 10 minutes counts as well again,
  so its next wait is 5 seconds.
  An exit with code 0 isn't started again.
  `runProcess` exits with code 0 once it has stopped the worker on SIGTERM, on SIGINT,
  or when the supervisor's IPC channel closes.
  If the worker's start or stop is stuck, `runProcess` exits with code 0 anyway
  `STOP_WAIT_MS` (15 seconds) after the signal or the closed channel,
  and the lock connection closing with the process gives the lock back.
  When `aspire run` ends, the supervisor clears its wait and stops the worker.
  A worker still starting as `aspire run` ends is stopped once it's up,
  and logged as exiting cleanly.
  It logs each exit, wait and start.
  The dashboard shows the `worker` resource as running throughout,
  since that resource is the supervisor,
  so the owner reads each exit and new start in its log.
  A worker that lost the lock rejects `Worker.done` once its lock connection has closed
  and the job under way has ended, or `FAIL_WAIT_MS` (5 seconds) after, whichever comes first.
  The wait lets a tick that claimed an item record its cell's `execution_name`, which the kill switch reads.
  The limit runs on the worker's clock, as its other timers do.
  It keeps a tick stuck on a database that stopped answering from holding the exit back until the database answered.
  Abandoning the jobs lets a fake clock move on past a run stuck on that database, since a fake clock waits for each run it fires, so the limit on that clock still passes.
  A fake clock that stands still never passes it, so when a job's run is under way as the worker fails, the limit runs on the real clock too.
  A worker on a fake clock that fails with no run under way sets no real timer.
  That job isn't run again,
  and it claims nothing without the lock connection.
  `src/worker/restart.test.ts` covers the waits, the reset and the clean exits.
  A standby whose lock connection closes exits the same way.
  A worker that stops gives the lock back with `pg_advisory_unlock_all()` before it closes its lock connection.
  Postgres frees a closed session's locks only once its backend exits,
  so without the unlock a standby could try a moment too early and wait out another retry.
  `src/worker/main.test.ts` covers the standby,
  the takeover,
  the lost lock and a failed egress set-up,
  which gives the lock back.
  Step 2c (PBI 158) adds the worker's heartbeat.
  Each scheduler tick reads its time once,
  from the `now` clock in `WorkerDeps` (`new Date()` by default),
  and once the tick ends,
  `recordHeartbeat` in `src/store/heartbeat.ts` upserts that time into the one `worker_heartbeat` row.
  It runs whether the tick had nothing to do,
  ran under the kill switch or failed.
  A heartbeat that can't be written is logged as such,
  and the worker keeps ticking.
  A standby ticks nothing,
  so it writes no heartbeat,
  and a worker that lost the lock writes no more.
  Under `aspire run` the `worker` resource waits for `migrate` to complete with exit code 0,
  and it has no endpoint.
  `src/store/heartbeat.test.ts` and `src/worker/main.test.ts` cover the heartbeat.
  PBI 396 gives the worker one clock,
  the `clock` in `WorkerDeps` (`src/clock.ts`),
  which `realClock` is by default.
  Each scheduler tick,
  the outbox loop,
  each board poll,
  the standby's lock retry and the holder's lock check set their timers on it,
  and so do the slow-work warnings of a tick or a poll,
  which the worker hands it as their `slow.clock`.
  A tick reads its time from the clock's `now()`,
  unless `WorkerDeps.now` is set.
  The holder's lock check is a timer set again once each check has answered,
  in place of a `setInterval`,
  still every 5 seconds,
  unless `WorkerDeps.lockCheckMs` sets another interval (PBI 944).
  Every interval keeps its value.
  `fakeClock(start)` stands still until `advance(ms)` moves it on.
  That fires each timer that falls due in the time it moves through,
  in order,
  with `now()` reading the timer's own time,
  and awaits what each timer's callback returns before it fires the next.
  Each of the worker's timers returns the work it starts,
  so a tick that awaits the database finishes before the next one fires.
  Two moves started together run one after the other.
  `src/clock.test.ts` covers the fake clock,
  and `src/worker/main.test.ts` a standby,
  ticks and a lost lock on one.
  PBI 157's and PBI 158's steps start each worker they run in the test's process on a fake clock from `features/support/worker-clocks.ts`,
  PBI 156's single worker too.
  A step that slept or polled for a tick,
  a poll or a lock retry moves every one of the scenario's clocks on instead,
  until what it waits for holds.
  PBI 944 has each move go to the next time a timer of any of the scenario's clocks falls due,
  which `nextDue()` on the fake clock tells,
  so a move of minutes costs real time for the timers that fall due in it,
  not for the minutes it covers.
  A chunk of `pass()` covers at least 250 ms,
  so timers that fall due more often than that, as PBI 377's 100 ms tick does,
  cost no more pauses than they did before.
  A 5 ms real pause follows each chunk that fired a timer, and the last,
  so work a timer starts outside a timer
  reaches the database before the clocks move further on.
  The worker's first tick starts at once, and the first run of each of its other jobs starts once that tick has ended (#775), none on a timer,
  so `every()` hands it to `hold(work)` on the clock.
  A fake clock fires no timer, and ends no move, until the work it holds has settled,
  as it waits for a timer's work.
  The real clock has no `hold`.
  A check that waits, `passWithin()`, moves the clocks 250 ms at a time with a pause after each chunk, as before PBI 944,
  since what it waits for may run on the real clock and hold no clock,
  as a worker the supervisor starts again takes the lock.
  So PBI 377's 10-minute step runs under `long`, the shared 300 seconds.
  A Then that gives the workers some seconds keeps a real deadline,
  so PBI 376's faults still fail it once those seconds are up.
  `features/support/real-timers.ts` records the timers the factory's own code sets on the real clock,
  and PBI 396's scenarios check that a worker on a fake clock sets none.
  PBI 435 lets the holder hear of a lost lock from Postgres as well as from its lock connection.
  The lock connection's `holds()` asks `pg_locks`, through the pool,
  whether the connection's own session still holds the worker lock.
  The holder calls it before each scheduler tick and each lock check,
  and a session no longer listed counts as a closed lock connection.
  A pool that can't answer leaves it to the lock connection's own events and checks.
  PBI 582 runs each of the scheduler's claims on the lock connection, through its `claim()`,
  which the worker hands the tick as `claimTx`.
  The claim's transaction, its pick, lease and pins, lives in the session that holds the worker lock,
  so when Postgres ends that session the claim can't commit and its row lock goes with it.
  A claim and the lock check's query take turns on the connection,
  and a closed lock connection runs no claim.
  A claim can spend a while on GitHub calls when it pins a run,
  so `check()` waits at most `LOCK_CHECK_MS`, 5 seconds on the worker's clock, for its turn.
  If a claim still holds the connection by then,
  the check skips its `select 1` rather than queue it,
  counts the connection as live,
  and goes on to ask `holds()` through the pool.
  So while a claim runs, `holds()` alone stands for the lock check,
  with the connection's `error` and `end` events.
  Once the query has its turn, the connection's `query_timeout` of twice `LOCK_CHECK_MS` bounds it.
  `withTxOn` in `src/store/db.ts` runs a transaction on a client the caller holds,
  and a tick without `claimTx` claims through `withTx` on its pool as before.
  `src/worker/takeover.ts` holds the takeover log.
  Each line shows the time on the worker's clock:
  the retry that found the lock free,
  the take,
  and each cell's launch,
  which the worker logs from a wrapper around its launcher.
  A standby reads the lock's holder from `pg_locks` at each try that fails.
  Once that holder has gone or changed, or a retry finds the lock free,
  it sets a timer 30 seconds after the last time it saw the old holder.
  If no cell has launched by then while an item is queued,
  it logs that it hasn't launched a cell 30 seconds after the lock loss,
  and the last step it reached.
  `src/worker/takeover.test.ts` and `src/worker/main.test.ts` cover it.
  PBI 435's steps hold back the first worker's lock-loss events by a set number of real seconds,
  and in a run of `bdd:repeat` they read that number from `PBI435_LATE_NOTICE_S`.
  PBI 581 has the second worker in PBI 435's steps tick its scheduler every second on its clock,
  so a takeover late in the 30 seconds still leaves it ticks to claim the item.
  A standby that takes the lock runs its first scheduler tick within the retry timer's work,
  so a fake clock waits for that tick before it moves on,
  and the next tick comes one interval later on the worker's clock.
  When PBI 435's check that the second worker launched an item's cell fails,
  its message says whether the second worker took the worker lock, and when on its clock,
  and lists each scheduler tick it ran after taking it, with its clock's time and the items that tick claimed.
  `src/bdd/standby-ticks.ts` writes that list, and `src/bdd/standby-ticks.test.ts` covers it.
  PBI 581's steps also keep the second worker's scheduler from claiming an item by holding it once it's queued,
  and in a run of `bdd:repeat` they read that item from `PBI581_KEEP_FROM_CLAIMING`.
  PBI 798 has PBI 157's takeover Then count its seconds on the workers' fake clocks alone, as PBI 435's does.
  Its real deadline, `TAKEOVER_GUARD_MS` in `features/steps/pbi-157.steps.ts`, is 2 minutes from the lock loss and only ends a run that hangs.
  Before, the Then gave up after the same 30 seconds on the real clock too.
  The steps before it spend real time from those seconds, and on a loaded machine they could run out before the standby's retry came due.
  Each of PBI 157's workers counts its asks for the worker lock at its own proxy, so an ask that never reaches Postgres isn't counted.
  When the Then gives up, its message reads `pg_locks` and that count.
  It says the worker lock was still held in Postgres, naming the sessions other than the standby's that held it, or that it was free.
  It says the standby made no retry of the worker lock, or that it retried it and took it, or that it retried it and never took it.
  #798's @ac-2 scenario runs the takeover scenario through `bdd:repeat` as a scenario CI selects, beside the rest of the suite,
  3 times since #681, which lets no scenario CI runs repeat one of the suite's own more than 3 times.
  #812 has the check in #157's scenario "Three workers started together leave exactly one working" wait for the winner's cell.
  The winner is the worker that took the worker lock.
  It used to count the cells at once, and until #1009 the fake clock didn't wait for a worker's first scheduler tick,
  so on a slow CI runner the winner could still be waiting on Postgres when the count ran.
  #1009's `clock.hold` closed that race.
  The check guards it again for a first tick the clock doesn't hold:
  it first waits in real time, for up to 30 seconds, until the worker holding the worker lock has ended a scheduler tick,
  because moving the fake clocks on doesn't hurry a tick waiting on Postgres.
  Then it moves the workers' fake clocks on a second at a time, for up to 30 seconds, and once it finds a cell it watches 5 seconds more,
  so a second worker's cell a scheduler tick later still fails it.
  It counts cells, not workers, so it fails when more than one cell started for the item, by one worker or by several, naming each worker.
  It also fails when no cell had started by its limit, saying how long it waited, which worker held the worker lock in `pg_locks` or that none did, and whether that worker had ticked.
  `exactlyOneCell` in `src/bdd/one-cell-check.ts` holds it, and `src/bdd/one-cell-check.test.ts` covers it.
  #812's steps put a fault on the winner's proxy, so every answer Postgres sends it comes 1 second late.
  Under that fault the workers tick every 3 seconds but poll and work through the outbox every 10 minutes, so each of those runs once and the scenarios stay short.
  PBI 419 makes sure no worker a scenario started keeps ticking into the next scenario in the same cucumber worker.
  A step hands each worker it starts to `startedWorker` in `features/support/started-workers.ts`,
  with a `stop` and a `halt`.
  That file's `After` hook runs after every step file's,
  asks each worker to stop,
  and halts any that hasn't stopped within 2 seconds,
  and its `Before` hook does the same for any worker still kept.
  `endWorker` in `src/bdd/started-workers.ts` holds that rule,
  and `src/bdd/started-workers.test.ts` covers it.
  PBI 468 does the same for the BFF a scenario starts, so no BFF holds a port past its scenario or its run.
  `spawnBff` in `features/steps/pbi-288.steps.ts` hands each BFF it starts to `keepProcess` in `src/bdd/scenario-processes.ts`,
  whichever item's scenario starts it.
  The `After` hook in `features/support/scenario-processes.ts` runs after every step file's,
  sends each kept process SIGTERM,
  sends SIGKILL to any that hasn't exited within 2 seconds,
  and waits until it has exited,
  and its `Before` hook does the same for any process still kept.
  `npm run bdd` (`src/bdd/run.ts`) makes a temp directory and names it to cucumber-js in `BDD_RUN_PROCESSES`.
  `keepProcess` lists each process there by its process id, with its start time from `/proc` so a reused id isn't taken for it,
  and takes it off when the process exits.
  Once cucumber-js has ended, after SIGINT, SIGTERM or a killed process too,
  `endRunProcesses` kills every process still listed, waits until each is gone, and removes the directory.
  `main` runs its cleanup steps through `runCleanup` in `src/bdd/cleanup.ts`:
  stopping the test databases, letting the Postgres guard go, stopping the processes the run started, and removing the watchdog's files.
  Each runs whatever became of those before it, so a failure to stop the test databases still leaves no BFF running (#1180).
  A step that fails is named on stderr, as "npm run bdd: stopping the test databases failed as the run ended:" and the reason,
  and `exitAfterCleanup` makes a run that would have passed exit 1.
  The step "stopping the processes the run started" throws when `endRunProcesses` gives back any process still running after it gave up waiting,
  so a BFF left running fails that step, and a run that would have passed exits 1, where before it only printed a line (#1180).
  `endRunProcesses` takes a `log` option, and `sweepRunProcesses` passes one that writes to stderr:
  each listed process it skips gets a line, "npm run bdd: skipping listed process <pid>:" and why,
  when its list entry can't be read, it isn't running, its start time has changed, or killing it fails.
  `src/bdd/cleanup.test.ts` covers it.
  A process the run didn't start isn't listed, so it's left running.
  `src/bdd/scenario-processes.test.ts` and `src/bdd/run.test.ts` cover it.
  PBI 720 gives the run a real start time on Windows, which has no `/proc`:
  a `ProcessReader` asks PowerShell for the process's `StartTime` as a FILETIME in UTC there.
  Before, both times were blank on Windows, the blanks matched, and the sweep killed whatever held a listed id.
  A listed process still running whose start time can't be read, when it was listed or at the run's end,
  is left running, and `sweepRunProcesses` names its process id on stderr.
  `features/pbi-720-run-end-sweep-real-start-time-on-windows.feature` and `src/bdd/scenario-processes.test.ts` cover it.
  PBI 468's step "every port a BFF in the run listened on is free" calls `runEndCheck` in `src/bdd/run-end-check.ts`,
  which fails only for a BFF of the run still running, a zombie aside, and names its process id, its port and the scenario that started it.
  Given how the run ended, its message also holds the run's exit code, or the signal that ended it, and its last 20 lines of output that aren't blank (#1180).
  A port a BFF freed that another process took afterwards doesn't fail it,
  since a server another scenario starts beside the run may land there (PBI 829).
  `src/bdd/run-end-check.test.ts` covers it.
  PBI 1136 has each cucumber worker build PBI 18's starting repo once.
  `setUp` in `features/steps/pbi-18.steps.ts` builds it the first time a scenario asks for one, signed-off or fresh,
  in a `pbi18-start-` temp directory the worker removes when it exits.
  Each scenario gets a copy made with `cpSync`, origin, seed, checkout and fixtures,
  with the checkout's and the seed's remote rewritten to the copy's own origin, so the copy starts no git process.
  `recordStartingRepoBuild` in `features/support/starting-repo.ts` writes each build to `PBI1136_RECORDS` when that's set.
  `headFromFiles` in `src/cell/git.ts` reads HEAD from `.git/HEAD` and the branch's loose ref or `packed-refs`,
  and returns null for a `.git` file, an unborn branch, a symbolic ref or a reftable, so `shellGit` asks `git rev-parse HEAD` then.
  `shellGit`'s `head` and `commitAll` use it, and `onTopOf` and `historyFrom` return at once when HEAD is already the tip they're given.
  `src/cell/git.test.ts` covers it.
  #1232 counts only a scenario's own git processes: a `Before` hook in #1136's practice steps sets `PBI1136_SCENARIO` to the scenario's name,
  the stand-in git logs it with each process's arguments, and `countedGitProcesses` in `src/bdd/git-processes.ts` leaves out one that came from another scenario.
  `gitStandInScript` in the same file is the stand-in's script.
  It cuts each start's milliseconds from `date +%s%N`, since uutils' `date` drops the leading zeros of `%3N` and so logged a process up to 0.9 s late, in the wrong scenario's window.
  The stand-in also logs the directory each process ran in, which isn't used to count it.
  `checkGitProcessLimit` fails a count over its limit with a message that lists each counted process, one `git` line each, in the order they started, each followed by a line naming the directory it ran in.
  `src/bdd/git-processes.test.ts` covers it.
  A practice scenario that follows one which left git running waits, through `waitFor` in `src/testing/wait.ts`, until that process has started git since it began, so a busy CI machine can't start it too early.
  PBI 156's, PBI 157's and PBI 396's in-process workers halt by closing their proxy and ending their pool,
  and PBI 157's worker process is killed.
  PBI 156's steps give their worker a pool of its own through PBI 157's proxy,
  or take PBI 157's when its hook has put one in `db`,
  and the worker `main` starts reaches its `FACTORY_DB_URI` through a proxy too,
  so each of them can be halted.
  PBI 156's `After` hook no longer waits on the worker's `stop`, which could hang for the whole hook timeout.
  PBI 284's step "the worker last sent a heartbeat a moment ago" upserts the one heartbeat row,
  so it sets the time whether a row is there or not.
  PBI 210 keeps the cell image current with `main`.
  `src/worker/cell-image.ts` holds `startCellImage`,
  which the holder awaits before the egress proxy,
  since the proxy runs from the same image,
  and `pollCellImage`,
  which runs on the board poll's interval.
  A failure in either is logged,
  and the worker carries on.
  Each fetches `main` into the checkout's `refs/remotes/origin/main` and writes the commit's files into a temporary directory with `git read-tree` and `git checkout-index` on an index of its own,
  so the checkout's working tree,
  index and HEAD are never touched.
  `dockerBuilder` then runs `docker build -f cell/Dockerfile` on that directory with the commit in the `org.opencontainers.image.revision` label.
  The one `cell_image` row (migration 012,
  `src/store/cell-image.ts`) records the commit the worker started at,
  the commit last built and the commit a restart would pick up.
  The start commit is the checkout's HEAD,
  which the control plane and the worker run,
  and it may be behind `main` when the worker restarted without a pull.
  `startCellImage` records it,
  fetches `main` and diffs the two.
  When every changed path passes `needsNoRestart` it builds from `main`'s commit and clears any restart commit.
  Otherwise it builds nothing,
  keeps the image there was and records `main`'s commit as the restart commit.
  `needsNoRestart` passes cell-side files other than `sop/default.yml` and `src/cell/sop-move.ts`,
  and files no process runs:
  `docs/`, `features/`, `reports/`, tests, top-level Markdown,
  anything under `.github/` and top-level dotfiles such as `.gitignore` (PBI 445).
  A dotfile below the top level,
  such as `src/scheduler/.eslintrc`,
  still needs a restart,
  and the log line that asks for one names only the paths that hold the rebuild back.
  A poll diffs `main`'s newest commit against the start commit.
  When every changed path passes `needsNoRestart` it rebuilds,
  logging `cell_image_rebuilt` with `{ from, to }`,
  or `cell_image_build_failed` with `{ commit, error }` and a retry on the next poll.
  Otherwise it records the restart commit,
  which Floor shows.
  Whenever `startCellImage` builds nothing or a build fails,
  it sets `built_commit` to the `org.opencontainers.image.revision` label of the image the tag names now,
  which `dockerBuilder`'s `revision` reads with `docker image inspect`,
  or null when there is no such image or label,
  so the row never keeps an earlier run's commit.
  The AppHost's `cell-image` resource (PBI 206) labels its start-up build with `git rev-parse HEAD` only when `git status --porcelain` is empty,
  so an image holding uncommitted edits has no label.
  Floor then says the commit is not known because the image carries no commit label.
  `src/worker/cell-image.test.ts` covers it.

**Interfaces:**
- Consumes:
  `claimNext`,
  `expireLeases`,
  `runToken`,
  active overrides.
- Produces:
  - `interface Launcher { start(env: Record<string, string>): Promise<string>; stop(executionName: string): Promise<void>; exited?(executionName: string): Promise<CellExit | null>; tidy?(keep: string[]): Promise<void>; hasExited?(executionName: string): Promise<boolean>; watching?(executionName: string): Promise<boolean>; }`,
    implemented by `dockerLauncher(cfg)` for Phase 0a,
    `containerAppsLauncher(cfg)` for Phase 0b,
    and `fakeLauncher()` for tests.
    - `dockerLauncher` runs `docker run -d --rm` on `CELL_IMAGE` with one `-e NAME=value` per cell variable,
      `CONTROL_URL` set to `CELL_CONTROL_URL`,
      and the two `cellModelEnv` variables,
      with the gateway at `CELL_CONTROL_URL` + `/internal/model` and the stand-in for the run (Run contract 5).
      The owner's Claude token never reaches the container,
      by value or by name.
      It returns the container id,
      and `stop` runs `docker stop`.
      Given `watch`, which the worker sets to `watchCell`, it watches each cell it starts (PBI 719),
      because `--rm` leaves nothing to read once the cell exits.
      `watchCell` runs `docker logs --follow --timestamps --tail 100` and `docker wait`,
      keeps the last 100 lines of each stream,
      and resolves with `{ code, output }`, the two streams merged by timestamp,
      or null when `docker wait` fails.
      `exited` returns what the watch saw, or null while the cell runs.
      `watching` is true while the watch on the cell hasn't ended, and false once it has, with or without an exit,
      or for a cell it never watched.
      `hasExited` runs `docker inspect -f {{.State.Running}}`, and is true when the cell isn't running or Docker no longer knows it.
      Each tick, the scheduler asks `exited` about every InProgress item whose lease ran out,
      before the transaction that expires the leases,
      and then calls `tidy` with the execution names of every InProgress item's open run.
      `tidy` forgets every other cell's exit and watches each kept cell not yet watched,
      such as one started before a restart.
      A test with a stubbed `execFile` checks the exact argv:
      the six cell variables,
      the two model variables,
      `--network factory-cells`,
      the egress variables below,
      no bare `-e CLAUDE_CODE_OAUTH_TOKEN`,
      and no argv word containing the owner's token or any other control plane secret.
    - **Caps (PBI 519).**
      Each cell starts with `--label factory.cell=1`,
      `--cpus 2` (PBI 548),
      `--memory 6g`,
      `--memory-swap 6g` and `--pids-limit 4096`,
      from `CELL_CAPS` in `src/scheduler/launcher.ts`,
      the same for a fresh cell and a resumed one.
      6 GiB is 2 GiB over a cell's memory in Azure: at Red and Green the stage's agent and the test runs it starts sit beside the gate's suite, and 4 GiB OOM-killed #614's Red three times,
      and with swap equal to it a cell can't swap past its memory cap.
      2 CPUs is a cell's CPUs in Azure,
      so one cell's suite can't take the Docker VM's CPUs from the cells beside it.
      A Docker that refuses a limit fails the start with its reason,
      and the launcher never retries without the limit.
      A full `npm run bdd` fits under it in 2 BDD workers,
      which `cell/Dockerfile` sets with `ENV BDD_WORKERS=2`
      and `commandEnv` passes to the `dod.md` commands
      (#548 measured a 2,607 MiB peak at 2 workers; 4 workers were OOM-killed).
      The kernel stops a cell at its memory cap,
      and no other container.
      Its item's claim ends when its lease runs out,
      as any lost cell's does.
      `cellCapWatch` in `src/worker/cell-caps.ts` takes events about the cells,
      finds each cell's item by its run's execution name,
      and logs a line naming the item and the cap it hit:
      `oom` for the memory cap,
      and `pids-max` for the process cap.
      Exits, `docker stop` and the kill switch log nothing,
      even with exit code 137.
      `dockerCellEvents` is its real source.
      It reads `docker events` filtered to the cell label and `oom`,
      and every 5 seconds compares each labelled cell's process count from `docker stats` with its `PidsLimit`.
      It reports `pids-max` once when a cell reaches its cap,
      and again only after the count has dropped below it.
      Docker has no event for a refused fork.
      The worker's jobs run the watch while it holds the worker lock,
      through `WorkerDeps.cellEvents`.
    - **Egress.**
      The owner chose this on 2026-11-06,
      because bubblewrap can't start in a local cell (Task 2 Step 8).
      - **Boot step.**
        `ensureEgress(cfg): Promise<void>`,
        exported from `src/scheduler/launcher.ts`,
        sets up the network and the proxy below.
        Task 15's `main.ts` awaits it once at control plane boot in local mode,
        before the first `tick`.
        It never runs in Azure and never per cell.
      - **Network.**
        `ensureEgress` makes sure the Docker network `factory-cells` exists,
        created with `--internal`.
        An "already exists" answer counts as success.
        Containers on it reach no other network and get no outside DNS.
        Docker's docs say they can still reach the network's gateway and "appropriately configured host services",
        which is why the egress test probes the gateway.
      - **Proxy.**
        It also makes sure a container `factory-egress` runs on that network and on the default bridge network.
        That container is an allowlisting HTTP proxy,
        `src/scheduler/egress-proxy.mjs`,
        that admits only `github.com`,
        `api.github.com`,
        `registry.npmjs.org`,
        and `host.docker.internal` on the two ports it reads at boot.
        Each entry admits one kind of traffic.
        The three HTTPS hosts get CONNECT tunnels only.
        The control plane's port gets plain HTTP only,
        since every route checks the run token.
        Azurite's port gets plain HTTP only for a request that carries a SAS `sig=` and no `Authorization` header,
        so no tunnel reaches either port and no shared-key request gets through.
        **Forged SAS.**
        That rule can't tell a SAS the control plane issued from one a cell forged,
        so the forger must lack the key.
        Aspire's Azurite runs on the `devstoreaccount1` account,
        whose default key is public,
        and `@azure/storage-blob` ships it as a constant.
        So PBI 84 runs Azurite on a key of its own.
        Under `aspire run` the AppHost draws 64 random bytes at each start and gives Azurite `AZURITE_ACCOUNTS=devstoreaccount1:<key>`,
        which replaces the published key for that account.
        Azurite keys its stored blobs on the account name,
        so the data volume keeps working,
        and every SAS from an earlier start stops working.
        Aspire's blobs connection string still carries the published key,
        so the AppHost builds `FACTORY_BLOB` for control,
        the cell API and the worker from the new key and Azurite's blob endpoint port.
        A SAS a cell signs with the published key gets 403,
        and the cell API's upload URLs still get 201.
        Aspire's own health check on the storage resource signs with the published key too,
        so the dashboard shows that resource unhealthy.
        No resource waits on it.
        `aspire publish` keeps Aspire's blobs connection,
        because Azure Storage in Phase 0b has a secret key of its own.
        `src/apphost/azurite-key.test.ts` and the `@ac-1` scenarios of `features/pbi-84-azurite-own-account-key.feature` check the wiring against a fake Aspire.
        Its `@local` scenarios check the 403 and the 201 against a live `aspire run`.
        `api.anthropic.com` isn't on the list,
        because a cell's model calls go to the control plane's model gateway (issue #33),
        so the gateway is a cell's only route to the model.
        The two ports are:
        the control plane's from `CELL_CONTROL_URL`,
        and Azurite's from `FACTORY_BLOB`.
        **Refused ports (PBI 223, redesign step 4b).**
        Since step 4a `CELL_CONTROL_URL` names the cell API on 7401.
        `egressAllow` throws an error naming the port when it names 7400,
        today's dashboard,
        or 7402,
        the orchestrator API,
        so `ensureEgress` refuses before any `docker` command and no proxy starts.
        The proxy itself answers 403 to every request,
        plain or CONNECT,
        to a port in `EGRESS_REFUSED_PORTS`,
        whatever its allowlist names.
        Unset, that list is 7400 and 7402.
        A test sets it to the free ports that stand for them.
        The proxy carries a SHA-256 of its whole configuration,
        the allowed hosts and both ports,
        in a container label.
        Both ports are pinned,
        so the label changes only when the allowlist grows or someone changes a pinned port.
        When the label differs from the boot's configuration,
        the proxy is rebuilt,
        and an old port or host list is never reused.
        When the label matches,
        the running proxy stays,
        because rebuilding it would cut every live cell's open connections,
        the agent's model stream included.
      - **Cell variables.**
        Cells run with `--network factory-cells`.
        Both cases of each proxy variable,
        `HTTPS_PROXY`,
        `https_proxy`,
        `HTTP_PROXY` and `http_proxy`,
        are set to `http://factory-egress:3128`,
        because curl,
        and so git and its credential helper,
        reads `http_proxy` only in lower case.
        `NO_PROXY` and `no_proxy` are `127.0.0.1,localhost`,
        so a test's `fetch` to its own server stays on the container's loopback.
        Through the proxy it fails,
        and `src/http/routes.test.ts` hung on its `/events` test in PBI 96's green stage.
        The control plane and Azurite are plain `http`.
        Cells also get `NODE_USE_ENV_PROXY=1` for the cell's own `fetch` calls,
        plus two variables from Claude Code's network docs.
        `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` turns off telemetry,
        and `ENABLE_CLAUDEAI_MCP_SERVERS=false` stops the agent from fetching the owner's claude.ai connectors,
        a call the gateway's allowlist would refuse anyway.
    - **First run.**
      Check these,
      and record the results in `docs/superpowers/spikes/2026-11-local-platform.md`:
      - Pick the proxy,
        either tinyproxy with a default-deny filter or a small Node CONNECT proxy,
        and record why.
      - A cell resolves `factory-egress` by name on the internal network.
      - Node 26 sends `fetch` through the proxy under `NODE_USE_ENV_PROXY=1`.
        If it doesn't,
        the cell's API client takes an explicit proxy agent.
      - The agent needs no Anthropic host at all,
        because its model calls go to the gateway.
        Issue #33's spike saw only `/api/hello` and `/v1/messages`,
        both through the gateway.
        If the agent probe below reaches for another Anthropic host,
        such as `platform.claude.com`,
        record it and route it through the gateway,
        never through the allowlist.
    - **Egress test.**
      From a cell container on `factory-cells`,
      with the egress variables set:
      - `curl https://api.github.com` succeeds;
      - `curl -X POST $CONTROL_URL/internal/cells/ping` gets 204;
      - a PUT to a `/probe/sas` URL gets 201;
      - with the control plane running and the two `cellModelEnv` variables set for a run it has claimed,
        `spike/sdk-oauth.ts` returns `subtype` "success" through the gateway;
      - `curl https://example.com` fails,
        and so does `curl https://api.anthropic.com`,
        which proves the gateway is the cell's only route to the model;
      - `host.docker.internal` on a port outside the allowlist,
        such as Postgres's,
        fails too.

      With the proxy variables unset,
      `curl https://api.github.com` fails.
      On the network's gateway IP,
      nothing answers.
      The Postgres and Azurite ports refuse the connection,
      because Aspire binds them to `127.0.0.1`.
      A port another container publishes on every interface,
      when one is running,
      times out.
    - A cell outlives an `aspire run` that stops,
      and stops itself after 3 minutes of failed lease renewals.
      A restart within that window finds it renewing,
      as Review Focus 5 expects.
      The restart finds the proxy's label unchanged and keeps `factory-egress` running,
      so a cell in the middle of a stage keeps its model stream.
    - `containerAppsLauncher` calls `ContainerAppsAPIClient.jobs.beginStart(rg, job, { template: { containers: [{ name: "cell", image, env: [...] }] } })`.
      In `@azure/arm-appcontainers` 4.0.0 the containers sit under `template` (`dist/esm/api/jobs/options.d.ts`).
      Whether `beginStart`'s `pollUntilDone()` returns when the execution starts or when it ends is unchecked.
      Task 19 records it,
      because a start that waits for the end would block `tick` for the whole run.
    - It reads the execution name from the response,
      and `stop` calls `jobs.beginStopExecution`.
  - `tick(deps: { pool; launcher: Launcher; now: Date; killFlag: boolean; repoHost: RepoHost; backlogFor: (sourceId: string) => BacklogAdapter; secret: string; controlUrl: string; sopVersion: string }): Promise<{ started: string[]; stopped: string[]; expired: string[] }>`.
    `repoHost` serves pinning,
    the CI poll and re-queue's `prState`.
    `backlogFor` serves comments and the item's criteria and repo,
    the same dep the cell API takes.
    `secret` signs `RUN_TOKEN` with Task 12's `runToken`,
    `controlUrl` is the cell's `CONTROL_URL`,
    and `sopVersion` is the loaded SOP file's version,
    which a run's first claim pins.
  - `TICK_MS = 15_000`,
    half the 30-second override budget.
  - `setOverride(c, o: { scope: "factory" | "item"; targetId: string | null; kind: "pause" | "resume" | "drain" | "hold" | "unhold" | "stop_run" | "requeue" | "kill" | "restart" | "start_now" | "move_up" | "move_down"; reason: string; createdBy: string; expiresAt: Date | null }): Promise<void>`.
    A blank `reason` throws.
    `resume` clears the active factory `pause`,
    `drain`,
    `kill` and `restart`,
    recording who cleared them,
    so the dashboard's kill switch has a way back,
    and keeps its own row,
    already cleared,
    for the audit trail.
  - `clearRestartOnStart(c)` clears an active factory `restart`.
    `src/main.ts` and `src/worker/main.ts` each call it once at start,
    so the restarted factory runs and starts cells again up to current WIP (PBI 140,
    PBI 300).
  - `activeOverrides(c, now: Date): Promise<Override[]>`,
    and `clearItemOverrides(c, itemId, kinds?)`.
    `hold` stays active until `unhold`,
    `requeue` or the item's end.
    `stop_run`,
    `requeue` and `unhold` are used up when a tick applies them.
    `start_now`,
    `move_up` and `move_down` stay until `requeue` or the item's end,
    and the claim order reads them directly,
    so no tick has to apply them (PBI 265).
  - `unlockScenarios(c, { itemId, userId, reason, at })` in `src/control/unlock.ts` applies an `unlock_scenarios` override as the API takes it,
    in one transaction (PBI 358).
    It needs the item's open run to have a `features_lock_sha`,
    and the item to be Queued,
    InProgress,
    SignOff,
    NeedsInput,
    InReview or FeatureChangeRequest.
    Otherwise it writes nothing,
    and `/overrides` answers 409.
    It logs the override at the API's time,
    clears the run's `features_lock_sha`,
    `locked_files`,
    `signed_off_by` and `signed_off_at`,
    and sets `next_stage` to `specify`,
    so no cell is told a file is locked until the Product Owner signs the scenarios off again.
    It stops a started attempt with the message `UNLOCK_STOPPED`,
    and `GET /context` offers no `resume` for that attempt,
    so the next claim at its stage starts the stage afresh.
    The next Specify claim gets `decision.kind` `unlocked` with the reason,
    so it must change a feature file.
    A later claim after Specify's own question is answered still does, with the answer as `decision.answer` (PBI 500).
    It locks the item row before the run's,
    in the order `transitionItem`, `decide` and the merge handlers take them,
    so an unlock racing a merge waits rather than deadlocking.
    It closes an open question with a `closed_note` saying the scenarios were unlocked,
    and moves the item to Queued through `overrideItem`,
    whose override event names the kind in its payload.
    The run keeps its branch and its PR.
    The override stays active until the item's end,
    so Floor and Run detail show the item's override badge.
  - `moveInQueue(c, itemId, "up" | "down", { reason, createdBy })` in `src/store/items.ts` logs a `move_up` or `move_down` override whose `value` is the item's new queue key:
    `{ at, offset, tie }` when the item has a `backlog_rank`,
    the rank kept as an offset from it so a board reorder that shifts the item and its neighbours alike carries the move with it,
    or `{ at, rank, tie }` with an absolute rank when it has none.
    `at` is an absolute issue creation time in seconds since 1970,
    or null among items with none,
    so neither a board reorder nor a newer issue changes the moved order (PBI 514).
    A move stored before PBI 514 has no `at` and keeps the item's own.
    The queue is every Queued or answered item in the claim order,
    held and blocked ones included,
    so a held item keeps its new place once released.
    A move stays among the items with the same Start now,
    bug label (PBI 514),
    final-stage group,
    claim priority,
    and Queued or answered.
    The claim order sorts by queue issue time,
    then queue rank,
    each nulls last,
    then tie:
    an unmoved item's issue time is its `issue_created_at`,
    its rank is its `backlog_rank` and its tie is its id read as a 128-bit number,
    so no two keys are equal even when two backlog sources both rank from 1.
    A move's key lies strictly between the two items it lands between,
    worked out with exact decimals:
    the midpoint of the first part where their keys differ,
    with no rank and the item's own tie after it,
    or the same issue time and rank and the midpoint tie where only the ties differ.
    At an end it's one second,
    or one rank,
    past the end neighbour.
    An item already at that end is logged and stays put.
    The board's order is never changed.
    An item not in the queue throws.
  - `overrideItem(c, itemId, to, actor, reason)` in `src/store/items.ts`,
    for `overrideTo`.
    It writes like `transitionItem`,
    fences the old cell when leaving InProgress (Run contract 2),
    logs an `override` event and its board mirror outbox row,
    which the worker mirrors with the event `override`,
    so the board sees a stopped run fail.
    An override into SignOff or NeedsInput puts the body of the item's newest open question of that kind in the event's payload as `question`,
    so the board's waiting comment quotes it (PBI 219).
  - **Claim keys (PBI 320).**
    `CLAIM_KEYS` in `src/store/items.ts` is the recursive CTE `claim_key` that `claimNext`,
    `nextUp` and `moveInQueue` join,
    and `claimKeys(c, ids?)` reads it for Floor and Run detail.
    The poller writes `item.board_priority` on each poll through `boardPriority(fields)`:
    the `Priority` field when it's a whole number from 1 to 5,
    else 3.
    Null,
    before any poll,
    counts as 3.
    The GitHub adapter reads `Priority` beside the readiness fields and lists it in `orderOnly` unless `fieldMap.readinessFields` names it.
    `judgePrompt` and `readinessItemHash` take the fields through `judgedFields`,
    which drops the `orderOnly` ones.
    So by default the judge never sees `Priority` and a new priority doesn't re-gate the item.
    A repo that lists `Priority` as a readiness field has it judged and hashed like any other:
    setting or changing it re-gates the item,
    so a NotReady item that failed a `dor.md` line about priority is checked again once the owner sets one.
    An item is final-stage on its own when its open run has a `pr_number` and no `merge_sha`,
    and it's InReview,
    or Queued or InProgress with `next_stage = 'address'`,
    which also covers the pr-review that follows a passed address,
    since `stageAfter` leaves the pointer at `address`,
    or Queued or InProgress with `next_stage` at `green`,
    `self-review` or `open-pr` and an `address` attempt in its `stage_run`s,
    passed or failed (PBI 494),
    or with `next_stage = 'pr-review'` and such an attempt,
    the pr-review after address whose claim ended while CI on the addresser's fix ran (PBI 515).
    That's the green,
    self-review or open-pr that address runs again after a CI failure on its commit sends the run back to Green,
    whether the claim is still running them or ended at a boundary after one passed.
    The `address` attempt keeps a first claim out:
    open-pr records `pr_number` before it passes,
    and its findings or the first pr-review's send that claim back to green with the PR open,
    but nobody has reviewed it yet.
    Before its PR first opened a run has no `pr_number`,
    so an item at those stages then isn't final-stage.
    A dependency is an external id in `blocked_by`,
    which the poller now refreshes for every Queued,
    InProgress,
    SignOff,
    NeedsInput,
    InReview and FeatureChangeRequest item.
    Dependencies are followed from every Eligible,
    NotReady,
    Queued,
    InProgress,
    SignOff,
    NeedsInput,
    InReview or FeatureChangeRequest item,
    and only through such items,
    so a finished item lends nothing and a cycle ends.
    An item in FeatureChangeRequest waits on the Product Owner as a SignOff item does,
    so since PBI 407 it passes the group and priority on to the items it depends on,
    where before it took them but stopped them there.
    The CTE reads these states as `LENDS`,
    which adds FeatureChangeRequest to the `LIVE` states that Move up and Move down find an item's neighbours among.
    An item is in the final-stage group when it's final-stage itself or a final-stage item reaches it.
    Its claim priority is the lowest number of its own and those of the items in its group that reach it.
    `fs_from` and `p_from` name the item the group and the priority come from,
    the one with the highest priority,
    then the lowest `backlog_rank`.
    `bug` is the item's own `bug_label` and is never lent (PBI 378).
    The poller writes `item.bug_label` (migration 018) on each poll beside `board_priority`,
    through `carriesBug(labels)`:
    true when the board item's labels include `bug`,
    in any case.
    Labels aren't in the readiness hash,
    so adding or removing it doesn't re-gate the item.
  - `claimNext(c, owner, now, { only })` claims only from `only`,
    which `tick` uses to claim a PR item into the slot it keeps (PBI 711).
    With `lentBy`,
    the claim takes that PR item's slot on loan and records it,
    and with `noOpenPr` it passes over an item whose run resumes at open-pr (PBI 735).
    With `noStartNow`,
    which `tick` sets for every lent slot,
    it passes over an item marked Start now (PBI 735).
    With `startNowOnly`,
    only an item that counts as Start now does (PBI 712):
    one with an active `start_now` override,
    or one that such an item depends on, directly or down a chain of open dependencies, a Failed one included (PBI 1080).

- [ ] **Step 1:
  Write failing tests** with `fakeLauncher` and the test DB:
  - **Fixed WIP.**
    With one InProgress item that holds a live lease and one Queued item,
    `tick` starts nothing.
    Once the lease expires,
    `tick` moves the old item to Queued and starts one cell.
  - **Live WIP (PBI 177).**
    `tick` reads `current_wip` each time and starts a cell for each free slot,
    so with one item running,
    `current_wip` raised to 3 and three items Queued,
    one `tick` starts two and leaves the third Queued.
    With the running count at or over a lowered `current_wip`,
    `tick` starts nothing and stops no cell.
  - **Start now over the limit (PBI 712).**
    `tick` fills free slots first,
    the standing break's bug item, then the slots kept for PR work (PBI 711), then the claim order,
    so a standing break's bug item still comes before a Start now item.
    PBI 1080: an item that counts as Start now because an item marked Start now depends on it takes a free slot ahead of the slots kept for PR work, its own kept slot when it keeps one, though never a lent one.
    An item with only its own Start now leaves a PR item its kept slot.
    Then it claims every item that counts as Start now and is still claimable through `claimNext` with `startNowOnly`,
    each in its own cell over `current_wip`,
    also with the open factory PRs at `review_capacity`.
    A lease renewal at review capacity doesn't tell a Start now item's cell to hand back.
    It stops no running cell for them.
    Each counts as running,
    so an item without Start now waits until fewer items are in flight than `current_wip`.
    Drain,
    Pause,
    the kill switch,
    a usage pause and a run waiting for its usage reset still start nothing.
    A red `main`, a draining break, still claims only its break's bug item.
    While a break with a bug item stands,
    a draining one or not,
    no Start now item gets a cell over `current_wip`.
    A break with no bug item holds back no Start now item,
    and an item whose stage waits on CI is still passed over (PBI 515).
    `tick` reads CI on those waiting items only when it has something to claim,
    so a full factory with no Start now item asks the repo host nothing.
    #596: so it is with the PRs of the items a claim could take,
    Queued or answered and neither held nor blocked,
    whose run resumes at address or pr-review.
    `prGone` in `src/store/pr-gone.ts` reads each such PR once, all at once,
    and the tick passes over each item whose PR answers `open: false`, merged or closed without a merge,
    whether main is red or not.
    It logs one line for each, naming the item, the PR and its state.
    Such an item starts no cell and records no attempt,
    and is left out of the PR work, so it keeps no slot and lends none,
    and a free slot goes to the next item in claim order.
    The poller then moves it to Accepted, a Queued item through `merged_while_queued` and an answered one through `merged`, or withdraws it.
    A read that fails passes over nothing, so the item is claimed as before.
    A pin failure or a start that throws ends that tick's starts,
    so an item sent back to Queued isn't claimed again in the same tick.
  - **Review Focus 5.**
    A second `tick` from a new process,
    with the same DB and a live lease,
    starts nothing.
  - **Kill switch.**
    A `kill` override,
    or `killFlag: true`,
    makes `tick` call `stop` for every execution with a live lease and start nothing.
  - **Drain and pause.**
    Neither starts anything.
    Under drain the running cell's `/lease` reply has `stop: false` and `restarting: true`,
    so the cell finishes the attempt it's in.
    An attempt that passes ends its claim at that stage boundary as under Prepare restart:
    the item waits in Queued at its run's next stage,
    with no attempt stopped and no work-in-progress commit,
    and once the drain is cleared it's claimed again from that stage (PBI 379).
    A red `main` drains the running cells the same way (PBI 562),
    and the scheduler claims only the bug item of a standing `main_break` charged to an item,
    even with the running count at current WIP and past the brake,
    and nothing else until the break clears.
    A run that ended its claim after Specify passes waits at `sign-off`,
    and the cell its next claim starts asks for the sign-off from the branch and runs no agent.
    An attempt that fails with retries left ends the claim at that attempt boundary,
    so the item waits in Queued at the same stage,
    and once the drain is cleared it's claimed again there,
    with the stage's retries left (PBI 393).
    A pass back to green after open-pr, pr-review or address ends at its attempt boundary too.
    `next_stage` is still that later stage, so `/context` hands green's carry
    when green's failed attempt is the run's last one, the base merge aside,
    and the next claim goes back to green and spends it there,
    through `failedCiHeads`, or on the carry itself when the pass came from stale `dod.md` verdicts or a moved head.
    Pr-review runs while the run is still at open-pr or address too,
    so when pr-review's failed attempt with a carry is the run's last one,
    as after the Product Owner turns down a feature change request its addresser raised,
    `/context` hands pr-review's carry instead,
    and the engine keeps it past open-pr and address for pr-review (PBI 365).
    Under pause the reply has `stop: true`,
    under a drain as well.
    While the factory drains,
    Floor counts the cells still running as Prepare restart does,
    an InProgress item with a live lease,
    as "Draining:
    2 cells still running.",
    and once none runs it shows "Drain done.
    No cell is running,
    so it's safe to restart the factory or stop Docker."
    (PBI 316).
    Both lines read one count,
    so they agree.
  - **Prepare restart (PBI 140).**
    A factory `restart` override starts nothing,
    however long it has been set and whatever current WIP is,
    an answered item included,
    and every running cell's `/lease` reply has `stop: false` and `restarting: true`,
    while the cell API keeps answering it.
    Under a pause,
    the kill switch or a stop-run as well,
    the reply has `stop: true` (PBI 301).
    The scheduler never calls `stop` for a restart,
    however long a cell runs,
    so a cell's open attempt stays `started` until the cell reports it (PBI 300).
    `FACTORY_RESTART_WAIT_MINUTES`,
    which PBI 140 read as the wrap-up's length,
    is no longer read,
    and the Configuration page no longer lists it.
    While any cell holds a live lease,
    Floor counts those cells,
    with no deadline,
    as "Preparing to restart:
    2 cells still running.
    The factory won't stop them."
    (PBI 302).
    A cell whose lease ran out isn't counted.
    Once none does,
    it shows "Ready to restart.
    No cell is running,
    so it's safe to restart the factory or stop Docker."
  - **Hold.**
    A `hold` item override keeps that item out of `claimNext`.
  - **Cell env.**
    The env passed to `start` holds exactly the six variables in Run contract 5,
    so a cell learns its base,
    branch and lock only from `/context`.
  - **CI poll.**
    Each `tick` runs `pollMergedCi`,
    which reads the checks on every Accepted item's `merge_sha` through the App's `RepoHost`.
    `success` moves the item to Done through `dod_verified`,
    unless the merged PR's body (`mergeView`) has a "Live evidence" section naming a worker log line or a route and what its answer holds.
    Then `run.live_evidence` records it, and the item stays Accepted (PBI 960).
    A merge commit with no checks reported 60 minutes after the merge moves the item to Failed through `dod_failed`,
    with a comment that CI didn't run on main.
    Open PR heads need no poll,
    because Task 12's `/checks` asks `RepoHost` live on every call.
  - **Live evidence (PBI 960).**
    `src/scheduler/live-evidence.ts`'s `checkLiveEvidence` runs after `pollMergedCi` on each tick the worker gives a `RunningFactory`.
    `src/worker/running-factory.ts` builds one for the worker process: the factory's repo (`FACTORY_REPO` or the checkout's remote), its checkout's HEAD read at start, the lines it wrote to stdout and stderr since, and `viewerApi` from `src/api/main.ts` for routes.
    The lines come from `src/worker/process-output.ts`, which `src/worker/main.ts` imports first, so a line a module prints as it loads counts, and the worker's start is the process's (`performance.timeOrigin`).
    `src/worker/tee-lines.ts`'s `teeLines` keeps the first `OUTPUT_FIRST` (2,000) lines written into the list stdout and stderr share, and the newest `OUTPUT_MAX` (20,000) after them, dropping only lines between the two, so the list reads oldest first with no line twice (#1128).
    The worker prints `OUTPUT_KEPT_LINE` once as it starts (`src/worker/start-lines/1128.ts`), as #1128's live evidence.
    `viewerApi` is the API's own app built in the worker's process: GET only, every `/v1` request a viewer's, and no `/v1/blobs/*` or `/v1/events`.
    `pollMergedCi` holds only items of the factory's repo; an item of any other repo is Done when CI passes on main.
    `parseLiveEvidence` reads the section up to the factory's trailer (a `Refs #N` line followed by "Reviewed against"), so a section naming nothing before it names no evidence (#1012).
    Its log line is a backtick span on a line of its own when the section has one, ahead of code the prose names, and the first backtick span otherwise.
    The worker's `main` prints `LIVE_EVIDENCE_READING_LINE` once as it starts, as #1012's live evidence.
    For each Accepted item whose run has `live_evidence`, the check first reads the run's merged PR body (`mergeView` on `pr_number`) with the current `parseLiveEvidence` (#1034).
    A reading that differs replaces `run.live_evidence` and is what the check looks for; one that names no evidence moves the item to Done through `dod_verified`.
    A matching reading, a run without a PR, or a body that can't be read leaves the kept evidence as it is.
    The memo's `reread` keeps the runs this worker has read, so each body is read once per worker, and a parser fix reaches waiting items when the worker that has it starts.
    The worker's `main` prints `LIVE_EVIDENCE_REREAD_LINE` once as it starts, as #1034's live evidence.
    Each line the worker's `main` prints as it starts, as a rare event's live evidence, has its own file in `src/worker/start-lines/` (#1083).
    Such a file is a `.ts` file, other than a `*.test.ts` file, named after its issue (such as `1053.ts`), that exports `line`: the line's text, or a function giving it, or a promise of it, when it needs a value from the config or the environment.
    The lines named above each come from one that imports its constant.
    `printStartLines` in `src/worker/start-lines.ts` reads the folder in file name order and prints each line, before `main` reads its settings, and `main` names no line itself.
    A file that exports no `line`, whose `line` throws, or that gives empty text, non-text or more than one line is logged by name with the reason, and the rest are printed.
    `src/worker/start-lines.test.ts` reads the folder beside it and fails when two files give the same text, naming both, or when a file gives no line, so a new line is a new file with no edit to `main` or to a test.
    Then nothing moves while the running commit isn't the merge or after it on `main` (`commitsAfter`).
    The worker keeps a `LiveEvidenceMemo` across ticks: a running commit found to contain the merge is never asked about again, a no is asked again after 10 minutes, and `live_evidence_hours` is read from config.yml at most every 10 minutes.
    Otherwise `run.live_evidence_since` keeps when the factory first ran such a commit.
    A named line in the worker's output since the current worker started, or a 2xx answer on the route holding the named text, comments once on the issue (key `live-evidence:<run>`) and moves the item to Done through `dod_verified`.
    Past `live_evidence_hours` without it, `run.live_evidence_overdue` holds the check, what was found and the commit, and Floor lists the item under Waiting on you with `why: "live-evidence"`.
    Open PR's Definition of Done check passes `checkDefinitionOfDone` the summary as `prBody`: a line requiring a quoted section of the PR body fails when the summary lacks it.
    #1139: for the "Live evidence" line, `checkDefinitionOfDone` first runs `checkLiveEvidenceFindable` from `src/cell/live-evidence-check.ts` on the checkout.
    It reads the section with `parseLiveEvidence`, now in `src/core/live-evidence-reading.ts` with `describeCheck`, so the cell loads no store code.
    A log line under three words, a log line no tracked code file prints (outside `features/` and `*.test.*` files) as written or through `templateEmits`, or a route or answer holding a `<placeholder>` fails the line with the check's `problem`, and no judge is asked.
    `templateEmits` lets each `${...}` value take any text, finding where a value ends by counting braces, and lets the line start or end inside the template's fixed text; the fixed text the line takes must hold at least `LOG_LINE_MIN_WORDS` words.
    It matches with plain string search, not a generated pattern.
    A log line also passes when a file holds it once its string's escapes, such as `\"`, are undone.
    Otherwise the line goes to the judge, whose prompt adds `liveEvidenceNote`: the check in `describeCheck`'s words, as Floor shows it.
    The worker prints `LIVE_EVIDENCE_FINDABLE_LINE` from `src/worker/start-lines/1139.ts` as it starts, as #1139's live evidence.
    #1075: `aboutBody` names such a line.
    Green's `checkDod` leaves every such line out, so it stores no verdict for one and its judge never sees a PR body.
    At Open PR, `splitFindings` splits the failed lines into those about the branch and those about the PR body.
    A failed line about the branch goes back to Green with the branch's findings alone, and `heldBodyFindings` keeps the body's for Open PR's next brief.
    With only lines about the PR body failing, the attempt fails like a summary `summaryOf` turns down: the next attempt's brief names the finding, and its body is checked by `checkDod(stageId, attempt, aboutBody)` alone, at the same head, keeping the other lines' verdicts, with no push of a new commit and no new CI read.
    Once Open PR's retries are spent, the attempt ends `blocked`, so the item goes to Needs input with the finding and the body it wrote last.
    Each Open PR attempt sets `bodyFindings` on its `/stage` report to the body's findings its brief holds as it begins, and the check that judges its body replaces them, so a usage limit or a block keeps them for the next claim.
    PR review's `afterFixCi` splits its findings the same way: a failed line about the branch goes back to Green, and lines about the PR body alone set `bodyBack`, store `bodyFindings` on the failed `pr-review` attempt, and send the run back to Open PR without Green or Self-review.
    `/context` reads `heldBodyFindings` from the newest failed or passed `open-pr` or `pr-review` attempt.
    Such a body is rare, so the worker's `main` prints `BODY_REWRITE_LINE` from `src/cell/engine.ts` once as it starts, as #1075's live evidence.
    #1202: each attempt that writes the PR's description through `writeDescription` sets `prWrittenFrom` on its `/stage` report, `{ summary, tier, reasons, selfReviewRounds, scenarios }` as a CI wait's `pr` carries it, stored in `stage_run.pr_written_from` (migration 038).
    `/context` hands back the newest as `prWrittenFrom`, so address writes the PR addresser's new summary above the factory's own parts without classifying the change again.
    A new summary is rare, so the worker's `main` prints `DESCRIPTION_LINE` from `src/cell/pr-body.ts` once as it starts, from `src/worker/start-lines/1202.ts`, as #1202's live evidence.
  - **A red main (PBI 255).**
    On `failure`,
    `pollMergedCi` compares the merge commit's `checkRuns` with its `firstParent`'s,
    through `compareWithParent` in `src/scheduler/main-break.ts`.
    When a check failed that the first parent passed or never ran,
    `failedOnlyOnMerge` names it,
    and `settleMerges` re-runs it once on the merge commit through `askRerun` in `src/scheduler/main-rerun.ts` (#1019),
    which records a `main_rerun` row per check first, with the first run's URL and the tests its log names,
    and then calls `rerunChecksOnSha`.
    The row keeps a later read, and a restarted control plane, from re-running the check again.
    While the re-run runs, or the check still shows the first run's URL or has no run on the commit less than `MAIN_RERUN_DEADLINE_MS` (30 minutes) after the ask, the item stays Accepted, nothing is charged and no break is recorded.
    A re-run still running holds the verdict for up to `MAIN_RERUN_PENDING_MS` (an hour) after the ask, even when the merge is more than an hour old.
    `statusWithReruns` reads such a commit as pending wherever the pass asks for its status, since GitHub drops the old run before it lists the new one and the checks left would read as passed.
    Once a re-run check has failed again (`failedAgain`), no other check is re-run there, since GitHub's re-run would run the failed one a second time, and the merge is charged.
    A merge whose first parent is itself waiting for such a re-run, one due, not yet shown or still running, isn't judged until that settles (`parentRerunOpen`).
    A check the host refuses to re-run, or GitHub refusing the ask with an error other than a failure or the rate limit, leaves its first run standing as it failed.
    While another check still runs on the commit, `settleMerges` waits without asking, until `MAIN_RERUN_PENDING_MS` past the merge's first hour, since GitHub refuses a re-run until the workflow run ends.
    A refusal while a check runs that started after that read, or once the check no longer shows its first run, deletes the row instead, so a later pass asks again, until that same limit.
    GitHub failing the ask, or its rate limit refusing it, deletes the rows, so the next pass asks again.
    GitHub failing the read of a first run's log, or its rate limit refusing it, stops the ask before any row is written, since the re-run replaces that log.
    The GitHub adapter marks a check whose re-run request failed so with `askAgain`, so a partly failed ask keeps only the rows of the checks GitHub re-ran or turned down.
    When the re-run passes, `fileFlakyReruns` files each test its first run named through #1065's `fileFlaky`, with the tick's `flakyTracker`, in the item's repo,
    at most `MAX_FLAKY_TESTS` (20) for each check, logging the rest,
    and sets `flaky_filed_at` so the tests are filed once,
    before the item moves on as after a passing CI,
    or waits on main because its other failed checks failed on the first parent too,
    or is charged because another check failed again.
    GitHub failing that filing, or its rate limit refusing it, holds the move or the charge, and the next pass tries again.
    When the merge is charged, `settleReruns` sets `settled_at` on each re-run check that didn't pass, in the same transaction.
    The merge broke main only when a re-run check fails again.
    The worker's `main` prints `MAIN_RERUN_LINE` once as it starts, from `src/worker/start-lines/1019.ts`, as #1019's live evidence.
    `checkRuns` reports a cancelled run as `cancelled`,
    and a check cancelled on the first parent counts as one that never ran there.
    The item moves to Failed through `dod_failed` with its comment,
    and the same transaction inserts a `main_break` row with each failed check,
    its URL and the tests its `checkLog` names,
    which the factory's one `failingTests`, in `src/core/failing-tests.ts`, reads from the Actions job log (PBI 321),
    after each line's timestamp and any colours:
    node's spec reporter's `✖ failing tests:` list,
    the default since Node 23,
    cucumber's scenarios under `Failed scenarios:`, `Ambiguous scenarios:`, `Undefined scenarios:` and `Pending scenarios:`,
    named as the cell's CI finding names them,
    and TAP's `not ok` lines,
    leaving out a failing suite whose test failed.
    A log that can't be read names no test.
    A later step files the bug item of each standing break that has none through `fileItem`,
    which adds the board's own opt-in label,
    with the key `main-break:<sha>`,
    so a filing that fails is retried next tick and never files twice.
    A break that has cleared by then,
    with `cleared_at` set,
    gets no bug item,
    since main is already green.
    `bugItem` writes it:
    the merge commit,
    `PR #N` and `item #N`,
    one line per failed check with its URL,
    the failing tests under "Failing tests",
    a line of its own that starts "Implements:" and names the spec's §10 "Red main" rule,
    so the readiness gate finds the spec section it implements (PBI 354),
    one Given/When/Then acceptance criterion for each failed check,
    naming the check in backticks, the merge commit and the failing tests it lists:
    given what made them fail on that commit, when it happens again, then they pass,
    with no criterion saying "on every run" (#1185),
    and a line under them that says a CI run passing on a re-run doesn't meet them,
    so the same cause can't break main again (#1058).
    `fileBugItems` keeps the body it filed in `main_break.bug_body`.
    The poller takes it in like any item,
    and the tick sets `bug_item_id` once it does.
    The poller's readiness step passes `filedForRedMain` to `gate`
    when the item is a break's bug item on that board, by `bug_external_id`,
    and `filedAsIs` finds its body unchanged but for line endings, trailing space
    and the GitHub adapter's dedupe marker line above it.
    The gate then still applies the engine's rules,
    and passes every dor.md line without asking the judge (#1185).
    A person's edit, or an issue a person filed with the same body, goes to the judge as any item does.
    The worker prints `FILED_AS_IS_LINE` from `src/worker/start-lines/1185.ts` as it starts.
    When the first parent failed every check that failed,
    main was already red:
    the item stays Accepted with `run.waits_on_branch = 'main'`,
    gets a comment that it waits on main,
    and no bug item is filed.
    When no break stands on main,
    as when a push or a PR the factory doesn't hold made it red,
    a `main_break` row is recorded at the first parent with no item charged and no bug item,
    so Floor shows main red,
    saying the factory filed no bug item,
    until CI passes on it again.
    That first parent can be an earlier merge whose own CI hadn't decided yet.
    When that merge is later found to have broken main,
    it takes over the uncharged row:
    `charge` writes its `item_id`,
    `pr_number` and `failed_checks` onto the row,
    and its bug item is filed as for any break,
    unless the row has already cleared.
    A row that already has an item charged is never taken over.
    The exception is the bug item of a break that still stands,
    whose `bug_item_id` the item is:
    its merge is the fix for main,
    so main still red after it moves it to Failed through `dod_failed` instead,
    with no `waits_on_branch`.
    The break stays and no new break or bug item is recorded.
    A failed check still running on the first parent leaves the item for the next tick,
    and after 60 minutes it counts as passed there.
    A merge whose only unpassed runs were cancelled,
    as when the next merge's push cancelled them under `cancel-in-progress`,
    failed nothing:
    `compareWithParent` answers `cancelled`,
    the item stays Accepted with `run.waits_on_branch = 'main'` and a comment that it waits on main,
    no break is recorded,
    and it's Done once CI passes on a later main commit that contains it.
    A merge with no failed or cancelled check run,
    as with CI that reports only commit statuses,
    moves to Failed as before,
    with no break.
    Each tick then clears each standing break once CI passes on its merge commit or a later commit of the branch,
    `commitsAfter`,
    newest first and at most 50,
    and moves every waiting item to Done the same way.
    An item whose last move to Accepted was `requeued_merged` is Done only while every path in its run's `locked_files` is still on the branch at that green commit,
    read with `readFile`.
    Otherwise it stays Accepted,
    and the missing paths go in `run.features_missing` (PBI 440).
    A tick reads each branch's first-parent line once,
    from the oldest standing break,
    and finds its newest green commit once,
    so every row on the branch is answered from that one read.
    On a long red stretch every commit that search reads is red,
    so the worker keeps a `CiMemo` of failed reads for its life:
    a commit whose CI read `failure` less than `FAILED_RECHECK_MS`,
    10 minutes,
    ago is answered `failure` without a GitHub read,
    and is read again after that so a re-run turned green is seen.
    A commit that hasn't failed is read every pass,
    and an Accepted item's own merge commit is always read afresh.
  - **Re-checking Failed items (PBI 369).**
    After `pollMergedCi`,
    each `tick` runs `recheckFailed`.
    It looks at every Failed item whose last move to Failed,
    a `transition` or `override` event,
    was `dod_failed`,
    and whose newest open run has a `merge_sha`.
    `FAILED_ON_MAIN` and `LAST_RECHECK` in `src/store/rechecks.ts` hold that query,
    which Floor and Run detail read too.
    Such an item is due once `failed_recheck_hours` hours have passed since it failed or since its last re-check,
    whichever is later.
    The hours come from the repo's `.factory/config.yml` on `main`,
    read with `failedRecheckHours`,
    8 when the key is missing or the file can't be read or is wrong.
    The worker keeps a `RecheckHoursMemo` so each repo's value is read at most every `RECHECK_CONFIG_MS`,
    10 minutes.
    A due item's merge commit gets `verdictOn`,
    the same verdict `settleMerges` acts on for an Accepted item,
    read afresh.
    One transaction appends an event of kind `recheck` at the tick's `now`,
    with `{ merge_sha, verdict, moved }`,
    and,
    when the verdict is `passed` or `wait`,
    moves the item to Accepted through `rechecked`.
    On `wait` it also runs `waitOnMain`,
    which sets `run.waits_on_branch = 'main'` and records an uncharged break at the first parent when main was already red and no break stands,
    as `settleMerges` does.
    Then the item gets one comment,
    keyed `rechecked:<recheck event id>`,
    that starts "Re-check:",
    names the merge commit and says why:
    CI now passes on it,
    its checks were cancelled and no check failed,
    or its first parent,
    named,
    failed the same checks so main was already red.
    A `passed` item is Done on the next tick's `pollMergedCi`,
    and a waiting one once main is green,
    as above.
    A `charge` or `not yet` verdict leaves the item Failed with no comment,
    no new break and no bug item.
  - **Pin failure.**
    An item that names no repo,
    or names one `repo` doesn't hold,
    can never be pinned.
    The claim rolls back,
    the item is held,
    and a comment says why,
    so it never blocks the items behind it.
    Any other failure while pinning,
    such as GitHub being down,
    rolls back and leaves the item as it was for the next tick.
  - **Start after commit.**
    The claim and its pins commit before `launcher.start` runs.
    A start that throws moves the item out of InProgress through `lease_expired`,
    which raises the generation,
    so a cell the launcher half-started can never hold a valid `RUN_TOKEN`.
    Starting inside the claim's transaction would let a rollback hand the same generation,
    and so the same token,
    to the next cell.
  - **Isolation.**
    Each cell stop,
    item override,
    question and merged item runs on its own.
    One that throws is logged and retried next tick,
    so the kill switch still reaches every other cell,
    and a stuck override never stops leases expiring.
  - **Reminder keys.**
    A reminder's dedupe key holds the question's `asked_at`,
    so the reminders after a re-queue resets the clock aren't taken for the first round's and skipped.
  - **Stop a run.**
    A `stop_run` override stops the execution,
    moves the item to Failed through `overrideTo`,
    sets `held = true`,
    and comments the branch name on the PBI.
  - **Usage limit.**
    An item that came back through `usage_limited` has `run.resume_at` in the future.
    It is skipped,
    and nothing at all starts before the earliest `resume_at`,
    as spec §7 requires.
  - **Expiry.**
    Item overrides end when the item reaches Done,
    Failed,
    Abandoned or Split (PBI 225).
  - **Timeouts.**
    SignOff and NeedsInput items whose open question is older than 5 days move to Abandoned through `timed_out`.
  - **Reminders.**
    A question 2 days old with `reminders_sent = 0` gets a comment on the item and `reminders_sent = 1`.
    At 4 days it gets the second.
    A second `tick` the same hour sends nothing more.
  - **Feature change reminders (PBI 366).**
    `chaseFeatureChanges` reminds each FeatureChangeRequest item on the PBI 2 and 4 days after its move there,
    the `at` of its newest transition event to FeatureChangeRequest.
    Its latest run's `feature_change_reminders` counts the reminders sent,
    and a tick sends each one due and not yet sent,
    so an item first seen past day 4 gets both.
    The dedupe key holds the run and the move's time.
    No reminder says the item will be abandoned,
    and no timeout moves it.
    The waiting count (Run contract 3) counts every FeatureChangeRequest item.
  - **Review capacity (PBI 711).**
    `shareSlots` is pure and has its own tests in `src/scheduler/slots.test.ts`,
    among them that a PR item waiting on CI at address or green ranks with those lending at pr-review,
    so a PR item with work to do takes the slot ahead of it whatever their claim order (PBI 899).
    With `tick`:
    - An InReview item with an open PR keeps the only free slot,
      and once its PR merges a Queued item takes it.
    - A Queued PR item takes its kept slot ahead of an item at priority 1.
    - A PR item that depends on an item the factory holds lends that item its slot.
    - A FeatureChangeRequest item counts toward review capacity and keeps a slot only while its PR is open.
    - With three answered SignOff items and nothing else waiting,
      `tick` claims one of them,
      so answering never deadlocks.
    The lease answer at review capacity has its tests in `src/control/lease-answer.test.ts`,
    and PBI 711's scenarios cover the rest.
  - **Lent slots (PBI 735).**
    `src/store/loans.test.ts` covers the loan a claim records, `noOpenPr` and the returned loans (PBI 897).
    With `tick`:
    - A PR item waiting on CI lends its slot,
      and once CI finishes with no slot free the tick recalls the loan.
    - A free slot beside the lent one takes the first claim,
      which holds no loan.
    - At review capacity a lent slot passes over an item resuming at open-pr.
    - A Start now item never takes a lent slot:
      it's claimed over the limit with no loan,
      the lent slot goes to the next item in claim order,
      and CI finishing recalls nothing of it.
    - #921: `lendsSlot` has its own tests in `src/scheduler/slots.test.ts`:
      a Queued PR item lends its slot while CI runs at pr-review, address or green,
      or at open-pr (#1258),
      and so does one InReview, in NeedsInput with its question unanswered, or in FeatureChangeRequest.
    - An InReview PR item lends its slot once,
      and once the review sends it back with no slot free the tick recalls the loan (PBI 897).
    - A borrower handing back a recalled review loan returns its slot to the lender,
      though a Start now cell over the limit fills the count,
      and the slot goes back once only (PBI 897).
      A CI lender waits for a free slot instead, staying within current WIP (PBI 735).
    `src/control/cell-api.test.ts` covers the renewal and release of a cell in a lent slot,
    and the scenarios of PBI 735, PBI 897, #921 and #1258 cover the rest.
  - **Usage reserve.**
    With `usage_paused_until` in the future,
    `tick` starts nothing,
    and running cells' `/lease` replies keep `stop: false`,
    so they finish.
  - **Re-queue.**
    A `requeue` item override clears `held` and moves a Failed or Abandoned item to Queued through `requeued`,
    so a stopped run can be restarted.
    Four variants:
    - An Abandoned item whose question is still open goes back to SignOff or NeedsInput,
      through `reopened_signoff` or `reopened_question`,
      with `asked_at` reset to now and `reminders_sent` reset to 0.
      The transition's payload carries the question's body,
      so the worker's board mirror quotes it again (PBI 219).
      When its PR was closed without merging,
      the next variant but one applies instead and the open question closes:
      reopening it would send the item back to NeedsInput holding the closed PR,
      and the next poll would withdraw it again (PBI 194).
    - A Failed item whose PR already merged goes to Accepted through `requeued_merged` on the same run,
      with `run.waits_on_branch = 'main'`,
      and starts no new run (PBI 440).
      A merge the factory hasn't recorded is read from `prState`,
      and its `mergeSha` goes in `run.merge_sha`.
      An Abandoned item whose PR already merged starts a new run,
      numbered one above the item's last run,
      on a new branch,
      per Run contract 7.
    - An Abandoned item whose PR a person closed without merging,
      with `next_stage = "address"`,
      keeps its run and branch and gets `next_stage = "open-pr"`,
      per Run contract 1,
      even when a question was still open,
      which closes (PBI 194).
      Its `pr_number` and `pr_url` are cleared,
      so the poller,
      which reads the PR of an InProgress run,
      doesn't withdraw the item again while open-pr opens a fresh PR (PBI 142).
    - An Abandoned item withdrawn from Eligible or NotReady,
      which `withdrawnBeforeQueue` in `store/items.ts` finds from its event log,
      goes back to Eligible through `returned`,
      as the poller's return does,
      so it meets the readiness gate again and never reaches Queued without passing it (PBI 168).
  - **Criteria hash.**
    A claim that opens a new run writes `item.criteria_hash` from the item's current acceptance criteria,
    through `criteriaHash` from Task 8.
  - **Egress boot.**
    `ensureEgress` with a stubbed `execFile`,
    in three cases:
    - `docker network create` answers "already exists",
      and `ensureEgress` still succeeds;
    - the running `factory-egress` carries the label for this boot's configuration,
      and nothing is removed or started;
    - the label differs,
      and the old proxy is removed and a new one starts with the new label.
- [ ] **Step 2:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 3:
  Implement.**
  A run can be created by a claim,
  by `criteria_changed` in Task 8,
  or by a re-queue of an Abandoned item after a merge.
  So the scheduler pins on the first claim of any run whose `config_sha` is still null,
  and records:
  - `run.repo_id`,
    since whoever creates the run already set `run.run_number` one above the item's last (Task 5);
  - `run.config_sha`,
    from `RepoHost.defaultBranchSha`;
  - `run.sop_version`,
    from the loaded SOP file.

  The cell reads the config at its pin for the whole run,
  as spec §6 requires.
  A later claim never pins again.
  A cell image holds one SOP,
  so a cell whose run is pinned to another version calls `resumeOnImageSop` in `src/cell/sop-move.ts` before any stage (PBI 173).
  When the image's SOP has the run's `nextStage`,
  the cell moves the run with `POST /sop-move` and carries on from that stage on the image's SOP.
  When it doesn't,
  the cell sends `blocked` with a question that names the stage and says the image's SOP has no such stage,
  and no stage runs.
  Answering that question doesn't change the outcome,
  so the next cell asks it again.
  The cell env passed to `start` is the six variables in Run contract 5,
  with `RESUME_FROM` set to `run.next_stage`.

  `wip_policy` holds one row,
  `mode = 'fixed'` with `current_wip = 1`,
  and the scheduler reads it each tick.
- [ ] **Step 4:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 5:
  Commit** `feat(scheduler): fixed WIP, launcher, Phase 0 overrides`.

---

### Task 14: Cell engine, stages 1 to 7 and the thin stage 8

**Files:**
- Create:
  `src/cell/engine.ts`,
  `src/cell/api-client.ts`,
  `src/cell/git.ts`,
  `src/cell/main.ts`,
  `src/cell/engine.test.ts`,
  `sop/default.yml`,
  `sop/prompts/understand.md`,
  `sop/prompts/specify.md`,
  `sop/prompts/red.md`,
  `sop/prompts/tdd.md`,
  `sop/prompts/self-review.md`,
  `sop/prompts/open-pr.md`,
  `sop/prompts/address.md`,
  `cell/claude/agents/factory-self-reviewer.md`,
  `cell/claude/agents/factory-pr-addresser.md`
- Modify:
  `cell/Dockerfile`,
  and `RepoHost` in `src/adapters/types.ts`,
  `src/adapters/github/repo-host.ts` and `src/adapters/fake.ts`,
  which gain `replyToThread(repo, threadId, body)` for the address stage's replies in a thread and `commentOnPr(repo, prNumber, body)` for its answer to a review summary.
  `cellRepoHost` exposes both with `openOrUpdatePr` and `requestReviewers`.
  PBI 129 adds `postReview({ repo, prNumber, commitSha, body, comments })`,
  which posts one review at that commit with its line comments and always sends the `COMMENT` event,
  and `resolveThread(repo, threadId)`,
  which sends GitHub's `resolveReviewThread` mutation and succeeds unchanged on a resolved thread.
  `postReview` takes no event,
  so the factory can't approve or request changes.
  PBI 128's pr-review stage runs in the cell,
  so `cellRepoHost` has both,
  with `openReviewComments`,
  on the cell token's `pull_requests: write`.
  `postReview` returns `{ threads: [{ threadId, path, line, body }] }`,
  the thread each line comment opened.
  On GitHub it finds them after the POST by asking GraphQL for the PR's first 100 review threads and keeping those whose first comment belongs to the new review's `databaseId`.
  The fake records them in `postedReviews` and `resolvedThreads` for the engine's tests,
  and each posted line comment opens a thread by `factory[bot]`.

**Interfaces:**
- Consumes:
  `runAgent`,
  `classify`,
  `redGate`,
  `greenGate`,
  `traceability`,
  `matchesLock`,
  `loadSop`,
  `parseRepoConfig`,
  `cellRepoHost` from Task 7,
  and the cell API from Task 12 through `api-client.ts`.
- Produces:

```ts
type CellContext = { externalId: string; title: string; acceptanceCriteria: string[]; nextStage: string;
  decision: { kind: "approve" | "changes" | "answer" | "unlocked"; text: string; answer?: string } | null;   // unlocked is PBI 358's, answer PBI 500's
  lockSha: string | null; lockedFiles: string[]; prNumber: number | null; repo: string; base: string; branch: string;
  configSha: string; sopVersion: string; dodVerdicts: Verdict[]; dodCheckedSha: string | null;
  scenarioNotes?: string[];   // the run's kept self-review scenario notes (PBI 152)
  trustedComments: ReviewComment[]; stageAttempts: Record<string, number>;
  trustedBot?: string | null;   // the repo's trusted bot, whose threads and reviews are the factory's own (PBI 318)
  trustedLogins?: string[];   // the allowlist's logins as stored, whose replies in the factory's threads reach the PR review's briefs (PBI 328)
  failedCiHeads?: CiFailure[];   // each head CI failed on in the run's earlier claims, oldest first (PBI 315)
  fixesBreak?: boolean;   // the run's item is a standing break's bug item, so the cell skips the base check (PBI 564)
  redMainChecks?: { name: string; url: string; tests: string[] }[];   // a red main's bug item's failed checks, which every brief's item data holds (#996)
  itemBody?: string;   // the item's body from the board, whose rules section gives the approved After texts (#638)
  resume?: { stageId: string; attempt: number } | null;
  retry?: { stageId: string; tried: number; findings: string[] } | null;
  effort?: Effort };   // the body of GET /context (Run contract 5); retry is PBI 393's, effort PBI 319's
type Git = { fetchBase(base: string): Promise<string>;   // fetches the base once per claim, returns origin/<base>'s commit
  mergeAt(base: string, commit: string, keepOurs?: boolean): Promise<string[]>;   // merges that commit, no fetch; the paths still in conflict; keepOurs passes -X ours (PBI 614)
  commitAll(msg: string): Promise<string>; push(): Promise<void>; head(): Promise<string>;
  historyFrom(tip: string): Promise<"adds" | "amends" | "rewrites">;   // how HEAD's history stands to the pushed tip (PBI 741)
  dropSkipMarkers(keep: string | null): Promise<string> };   // rewords the commits to push that hold a skip-CI marker, returns HEAD (#1132)
function runCell(deps: { api: CellApi; ctx: CellContext; agent: typeof runAgent; git: Git; dir: string;
  repoHost: ReturnType<typeof cellRepoHost>; sop: Sop; config: RepoConfig;
  policies: { scenarios: Policy; prReview: Policy; risk: Policy; dod: Policy }; now: () => Date;
  sleep?: (ms: number) => Promise<void> })   // between CI polls; tests pass one that returns at once
  : Promise<"done" | "waiting" | "failed" | "stopped" | "limited">;
```

  `src/cell/git.ts` holds `shellGit(dir, branch)`,
  which implements `Git` with the git CLI,
  and `cloneRun(url, branch, base, dir, helper)`,
  which `main.ts` calls.
  A blocked run and a sign-off both return `waiting`,
  and `retries_exhausted` returns `failed`.

  The engine starts at `ctx.nextStage`,
  and the item's tag is `@pbi-${ctx.externalId}`.
  Every `runAgent` call in cell mode passes `webTools: config.webTools`,
  from the repo config pinned for the run.
  Every call the cell makes,
  the risk classifier's two passes included,
  names `ctx.effort`,
  the effort the cell read once as it started,
  and every stage report names it too (PBI 319).
  The meter checks each call with `assertNamed` before it reaches the agent,
  so a cell whose context has no effort fails its attempt with "The agent call names no effort",
  and no call goes out.
  Every agent call goes through `stageMeter(agent)`,
  which charges it to the stage attempt that `begin` opened and hands the sums and transcript back when `end` closes it.
  A call made while no stage is open throws "An AI call was made while no stage was open" and never reaches the model,
  so no call goes unrecorded (PBI 132).
  `runCell` builds the meter as `stageMeter(agent, api)`.
  While an attempt is open,
  the meter keeps each running call's lines from `onMessage` and,
  on a `setInterval` of `TRANSCRIPT_UPLOAD_MS` (15 seconds),
  uploads the attempt's transcript so far,
  the finished calls' transcripts followed by the running calls' lines,
  through `api.upload({ kind: "transcript" })` to the attempt's usual path.
  It skips a tick when nothing is new since the last upload that worked,
  when nothing has been written yet,
  or when an upload is still under way.
  A failed upload is logged as "transcript upload for <stage>-<attempt> failed" and the next tick tries again.
  `close()` stops the uploads,
  and `end` waits for `meter.settled()` before its own uploads,
  so the complete transcript lands last at the same path (PBI 209).
  Before the first stage of a claim that needs the base,
  `runCell` calls `git.fetchBase(ctx.base)` once and merges the commit it returns with `git.mergeAt`.
  A claim needs it when `ctx.prNumber` is set,
  when `ctx.nextStage` is open-pr,
  or when `ctx.decision.baseFailure` says the decision answered a question saying the base fails in the cell.
  Any other claim makes no merge commit and pushes nothing before its stage runs.
  If it reaches open-pr,
  open-pr merges the base the same way before its attempt begins,
  and runs `commands.setup` again when the merge moved the head (PBI 754).
  On a conflict it runs the coding agent once to resolve it,
  in the `merge` attempt.
  A conflict still left goes to `blocked`,
  with the conflicting paths.
  The check after the pass calls `mergeAt` with that same commit and doesn't fetch again,
  so a base that moved while the agent worked doesn't block the item on a conflict the agent was never asked to resolve,
  and the attempt passes.
  The commits the base gained during the pass reach the branch as any later base change does:
  the PR conflicts with its base,
  the poller sends the InReview item back to Queued,
  and the next claim merges the newer base (PBI 331).
  The engine looks for conflict markers in those paths before it calls `commitAll`,
  which would otherwise commit the markers as the resolution.
  From red onward,
  that is red,
  green,
  self-review,
  open-pr and address,
  the engine commits whatever the agent left in the checkout with `git.commitAll` and then runs `restoreLock(dir, ctx.lockSha, ctx.lockedFiles)`,
  before every `git.push` and before each stage's exit check.
  Green is the exception (PBI 535):
  any path other than a locked feature file that its agent left uncommitted fails the attempt instead,
  and the engine leaves it in the worktree as it was,
  so only a clean Green reaches `git.commitAll`.
  Any locked file it put back is committed as `<stage>(<tag>): restore the locked feature files`,
  so the edited form is never pushed and the next attempt or round starts from the lock (PBI 152).
  When the stage's answer asks to change a locked file it edited,
  with a line `FEATURE CHANGE: <path>: <reason>`,
  the engine reads that file's version before the restore,
  and after the restore's commit it pushes,
  ends the attempt failed,
  posts `feature_change_requested` with each such file's `path`, `reason`, `before` and `after`,
  and returns `waiting` (PBI 364).
  At address and pr-review, `keepLock` is called with `hold` (#962):
  a request for a locked file whose proposed text differs from the lock commit goes into `heldAsk`, keyed by path, the first version and reason winning,
  and while `heldAsk` holds anything the locked files aren't restored, so `holdFailingPush` runs the lines at the PR addresser's own commit.
  Once a commit passes, `settleHeld` restores the locked files, commits the restore and throws `FeatureChange` with the held request, so `finish` pushes as above.
  A commit still failing fails the attempt with nothing pushed and no request sent.
  `heldAsk` carries to the stage's next attempt, and `begin` clears it when another stage begins (`heldAt`).
  A `PushFailed` from the feature change's push in `finish` goes through `finish` again, as `StoppedWaiting` and `RateLimitedCall` do,
  so the failed report ends the claim through attempt_failed and counts towards the push-failure cap (PBI 634),
  and a `ReportRejected` from that second `finish` goes to `refused`, which blocks the item (#806).
  The worker prints `src/worker/start-lines/962.ts`'s line as it starts, as #962's live evidence.
  Every brief after sign-off says how to ask.
  An edit no line asks for is restored silently, as before.
  The restore's note,
  which names the files,
  the lock commit and that they're locked since the owner signed off,
  joins the attempt's `message`.
  At red,
  green and address it is the attempt's finding,
  so the attempt fails,
  counted against the stage's retries,
  and the retry's brief carries it.
  Self-review and open-pr carry on with the restored files:
  self-review gives the note to the reviewer's and the fix pass's later briefs.
  Pr-review runs while the run stays at open-pr or address,
  so the engine keeps a claim's carry from pr-review's attempt past those stages,
  and pr-review's addresser gets its findings in its brief (PBI 365).
  An address with no trusted review comment runs no agent only when it carries no findings.
  One that carries findings,
  a turned-down request's note or a failed Definition of Done line among them,
  runs `factory-pr-addresser` on them,
  so no carried finding goes unread.
  A failed Definition of Done line stays in the addresser's brief, with the judge's answers, until a newer check replaces it,
  so an attempt that fails for another reason doesn't drop it.
  With no comment to answer, such an address
  posts nothing on the PR,
  and passes only when the Definition of Done check at its head passes every line that failed (#980).
  No stage asks the owner about a changed locked file,
  since no answer would change it.
  Each brief of specify,
  red,
  green,
  the self-review fix pass,
  open-pr,
  address,
  pr-review's fix pass (its addresser) and the merge stage's conflict pass says a commit already on the branch on GitHub is never rewritten (PBI 614).
  The engine keeps its own record of the branch's tip on origin, `pushedTip`.
  It reads it once with `git.pushedTip` before any agent runs, from the clone, without asking origin,
  and sets it to the pushed HEAD after each push of its own, a stage's push or `pushWorkInProgress`'s push when it goes through.
  An agent's `git fetch` moves the checkout's remote-tracking ref, so that ref would count a person's commit as the engine's own,
  while this record never does,
  and a person's commit stays out of it, so its push is rejected as before rather than undoing the person's change.
  When such a stage's agent session ends,
  before `git.commitAll`,
  the engine calls `git.onTopOf(tip)` with that record.
  When the tip is in HEAD's history it changes nothing.
  Otherwise it moves HEAD to the tip with `git reset --soft`,
  so the working tree and the index stay as the agent left them,
  and the stage's `git.commitAll` puts all the work on top of the tip as one new commit named for the stage,
  or none when the files match the tip,
  so the push is a fast-forward.
  A replay of each commit would carry each one's whole tree,
  so a reworded commit that wasn't the branch's last would land as a commit deleting the pushed work after it.
  A merge the agent made loses its other parent.
  In the merge stage's conflict pass,
  which runs this after the agent resolves the conflict and before its `git.commitAll`,
  a rewrite drops the base as a parent,
  so the pass's `git.mergeAt(base, baseAt, keepOurs)` merges the base again right away with `keepOurs` set,
  which passes `-X ours` so a hunk that conflicts takes the branch's side, since the branch already holds the agent's resolution.
  A plain merge there would conflict on the same paths and block the item.
  Without a rewrite `keepOurs` is false and the merge is plain, as before.
  `pushWorkInProgress`, the push of a stopped or failed run's work, runs the same step before its `git.commitAll`,
  so that push is a fast-forward too.
  A failure of that step is logged and the push goes ahead.
  `git.onTopOf` returns the commits on origin that HEAD's history lost,
  and the engine adds a note naming them to the attempt's message,
  which says the work was put back on top of the branch's tip on GitHub.
  Self-review carries that note into the next round's reviewer and fix-pass briefs, beside the restore notes,
  and the self-reviewer's brief says commits already on GitHub are never rewritten,
  so it holds no finding open that only such a rewrite could fix.
  Pr-review does the same.
  Each round's PR reviewer brief gets `pushedReviewNote("post")`,
  which says no finding it posts may ask for a commit already pushed to the branch on GitHub to be reworded, amended, squashed or otherwise rewritten.
  `pushedReviewNote` also says the messages of commits already pushed aren't findings, even where they break a rule the repo sets for commit messages,
  and names `pushedTip` as the last pushed commit (PBI 741).
  Self-review builds it afresh each round.
  Self-review's fix pass doesn't put every rewrite back (PBI 741).
  After the fix pass's session ends, the engine calls `git.historyFrom(pushedTip)`.
  It answers "adds" when HEAD's history holds the tip.
  It answers "amends" when each pushed commit HEAD's history lost has a commit with the same message in its place, in order, as after an amend.
  It answers "rewrites" when a pushed commit was reworded, squashed or dropped.
  On "rewrites" the engine throws `HistoryRewritten`, so nothing is pushed and the attempt fails with a message naming the local HEAD, the branch head on GitHub and that the branch's history was rewritten.
  On "amends" `keepPushed` puts the work back on top, as for the other stages.
  The engine's `push` makes the same check first, and throws `HistoryRewritten` unless the answer is "adds".
  Then it calls `git.dropSkipMarkers(pushedTip)` (#1132), and returns the commit it pushed, which callers read CI on.
  `dropSkipMarkers` makes again each commit in HEAD's history that neither `pushedTip` nor a remote-tracking ref holds, when any of them holds a skip-CI marker.
  It keeps the commit's tree, authors and dates, drops a signature, and writes the message through `dropSkipMarkers` from `src/core/skip-ci.ts`, so a bracketed marker loses its brackets and a `skip-checks: true` line goes.
  The branch then moves to the new HEAD with `update-ref`, so the working tree and the index stay as they were, and main's commits a base merge took in keep their SHAs.
  It runs before every push, so in the usual case it starts few git processes (PBI 1136): none when HEAD, read from the checkout's files, is `pushedTip`, and else one `rev-list --format=%B` over the commits to push, unless that finds a marker.
  The push of a stopped run's work in progress takes the same step, and pushes as it is when the step fails.
  The worker prints `SKIP_MARKERS_LINE` as it starts (`src/worker/start-lines/1132.ts`).
  Each brief that carries the note on commits already on GitHub gets it from `commitNote()`,
  which adds a "Commit messages" section quoting each paragraph or list item of the repo's root `CLAUDE.md` that mentions commit messages, read as the brief is written (`src/cell/commit-rules.ts`, PBI 741).
  Its fix pass runs `keepPushed` after the addresser's session ends and before `keepLock`,
  and when that put rewritten work back, the next round's reviewer brief carries the note naming the rewritten commits as `rewroteNote`, under "Edits the factory undid".
  Before address or pr-review pushes the PR addresser's commit, `holdFailingPush` runs `prePushFindings` at it (#1074).
  `prePushFailures` runs each `dod.md` line with a `run:` command and no `ci:` check in the checkout, and gives each failed line with its reason and the failing tests its output names.
  `prePushFindings` words one `dodFindings` finding per failed line, with what its command printed.
  On a standing break's bug item (`ctx.fixesBreak`), a failed line that names failing tests fails the attempt at once, running nothing on the base, as PBI 564 has it.
  Otherwise, when every failed line names failing tests and `onBase` fails each line's tests too, it throws `BaseFails` marked `held`, as PBI 215 has it, but pushing nothing: `finish` skips `pushWorkInProgress` for a held `BaseFails`, and `baseQuestion(…, "held")` says the latest commit wasn't pushed, so the branch holds only what was pushed before.
  A head that equals `pushedTip` runs nothing, as when the addresser only replied.
  A failed line holds the push, and the addresser runs again in the same attempt, on a fresh brief carrying `failedLinesNote(failed)`, and its commit goes through `keepLock` again.
  It gets a failed line at most `PRE_PUSH_RETURNS` (2) times in one attempt.
  A commit that still fails after that isn't pushed, and the attempt fails on the failed lines.
  At address that is a finding for `attempts()`, so address retries.
  At pr-review it goes to `failOn`, so the run goes back to Green, and the PR reviewer never reviews that commit.
  The claim's base merge goes through `holdFailingPush` too, before pr-review pushes it and before address pushes it when no trusted comment is left to brief.
  With no addresser to hand a line to, its `again` returns the failed lines: pr-review sends them to `failOn`, and address sets `ciBack`, so the run goes back to Green.
  A hand-back reuses the round's reply file, so `lastPerThread` keeps the last line for each thread, and one round posts and counts one reply per thread.
  At pr-review the `rewroteNote` gathers every call's undone rewrite in the round, so a clean hand-back keeps the earlier call's note.
  A line naming a CI check is left to CI on the pushed commit.
  The check acts only when an addresser commits, so the worker's `main` prints `PRE_PUSH_DOD_LINE` from `src/core/pre-push.ts` once as it starts, as #1074's live evidence.
  Understand and specify skip the lock restore,
  since no lock exists until sign-off and `restoreLock` throws on an empty file list.
  Every brief from red on,
  the self-reviewer's and the fix pass's included,
  names the locked files and says the factory undoes a change to one.
  The self-reviewer's brief also says no finding it holds open may ask for a scenario change,
  and that a scenario it thinks is wrong goes on a `SCENARIO NOTE:` line.
  The approving round's notes go in the PR body under "Scenario notes for the person who merges".
  Self-review's closing `/stage passed` sends them as `scenarioNotes`,
  and the engine starts from `ctx.scenarioNotes`,
  so an open-pr in a later claim writes the same section.
  The lock is compared by commit,
  so without the commit an edit to a locked feature file that was never committed would pass the lock check while `bdd.run` ran the edited file.
  Without the check after green,
  a self-review fix or an address push could change a locked scenario on its way to merge,
  though spec §6 says every later gate compares the feature files against the lock.
  `commitAll` stages every change,
  deletions included,
  and returns HEAD unchanged when there's nothing to commit,
  which is the usual case,
  since agents commit their own work.
  From PBI 15b,
  a stage's closing `/stage` call,
  `passed` or `failed`,
  sends as `message` the `text` of the last call made with the stage's SOP `prompt`,
  or of the conflict-resolution call for `merge`,
  which has no prompt of its own.
  Every agent call goes through the engine's one `ask` helper,
  so the engine keeps that call's text and never sends the output of a judge or the risk classifier,
  which green and open-pr also run.

Stage behaviour,
from spec §6 rows 1 to 7:

| Stage | Exit check in code | On failure |
|---|---|---|
| understand | Agent output lists each criterion with an `@ac-N` tag | `blocked`, with the agent's question |
| specify | The branch adds or changes at least one feature file against `origin/<base>`, and every such file carries the item's `@pbi` tag. A retry counts a file an earlier attempt committed, so one whose parse check failed for another reason can pass without rewriting it. After a `changes` sign-off the branch already holds the signed-off file, so the stage also needs some feature file to differ from the stage's start, ignoring line endings, or to have been deleted, or it fails with "the owner asked for changes, and no feature file changed". After an unlock, when `ctx.decision` is `unlocked`, the same rule holds and the failure reads "an operator unlocked the scenarios, and no feature file changed" (PBI 358). `bdd.parse` exits 0, and `traceability(results, n, tag)` is empty. Then `bdd.run` with `--dry-run` added, read as at Red, and `cellSelection(listed, selected, n, tag)` is empty: it gives Red's "no scenario carrying <tag> runs in the cell: bdd.run's tag filter leaves out all <n>" when the filter leaves out every scenario carrying `tag` that isn't `@regression`, and the same finding for each `@ac-N` whose scenarios it all leaves out (PBI 367). The retry's brief holds the findings. When `ctx.decision` is a `changes` note, the agent gets the note. When it is `unlocked`, the agent gets the operator's reason under a heading saying an operator unlocked the signed-off scenarios. When either comes with `answer`, the agent also gets the Product Owner's answer to the question it asked, and the stage must still change a feature file (PBI 500). `specify.md` says a scenario must pass on the default branch after the item merges and on later branches, and may not ask about the item's merge base, its diff, its PR or whether a branch holds the default branch's newest commit. When the agent's reply holds `CRITERION CHANGE: @ac-N: <why>` lines naming criteria the item has, `criterionChangeQuestion` turns them into a question that names each, quotes its text and asks for it to change, and the stage throws `Blocked` with it before any check, so the engine posts `blocked` with that `needs_input` question, asks for no sign-off and locks no file (PBI 1091). The function lives in `src/cell/criterion-change.ts`, beside `CRITERION_CHANGE_LINE`, which `src/worker/start-lines/1091.ts` prints when the worker starts, as this rare event's live evidence. Feature files are committed and pushed. The engine then posts `scenarios_written` with a `sign_off` question whose body holds every locked feature file, plus `scenariosSha` and `lockedFiles`, and returns `waiting`. The board mirroring in Run contract 8 posts that body on the PBI when the item reaches SignOff | 1 retry, then `blocked` |
| sign-off | No cell runs it. `decide` moves `next_stage` to `red` or back to `specify`, per Run contract 1 | none |
| red | `bdd.parse`, whose report lists the scenarios carrying `tag`, and then `bdd.run` with `--dry-run` added, whose report lists those `bdd.run` selects, which are `expected` (PBI 185). Then `itemRun(bdd.run, tag)`, which is `bdd.run` with `--tags "<tag>"` added, so only the item's own scenarios run and CI runs the rest (PBI 961). The report is removed before that run, so only one it writes counts (#820). Its attempt's note names the command for Run detail, the agent's last message neither says it couldn't read the run's results nor asks anything (else `blocked` with it, #820), a report was written, `redGate(classify(report), tag, expected, listed)` is ok, and no locked feature file needed restoring. The report of an attempt that reaches the real run carries `redEvidence`, and one that ends before it carries none. The report goes up through `/upload-url` with `kind: "report"` as red evidence | 2 retries, then `blocked` |
| green | The working tree is clean once Green's agent ends: `git.uncommitted()` lists each modified, deleted, staged or untracked path git doesn't ignore, leaving out the locked feature files `restoreLock` handles, and any such path fails the attempt before its gate runs, with one finding that names every path, while the engine commits and stashes none of them. A path that was already uncommitted before Green's agent began, such as `bdd.run`'s report, counts only when the agent changed it (PBI 535). `greenGate`, `commands.test` and `commands.lint` pass, and no locked feature file needed restoring. The green report is uploaded the same way. Then the `dod.md` criteria are checked per Run contract 11: the engine runs the `run:` lines, an agent judges the rest, and the verdicts go to `POST /policy-results`. A `failed` `dod.md` verdict counts as a green failure. A `person` verdict goes to the PR checklist unticked and doesn't fail green. When a `dod.md` line names a `ci:` check, Green pushes its commit and CI's checks on it stand in for `greenGate`, `commands.test` and `commands.lint`, and CI still running ends the claim at green, charging nothing (PBI 550) | 3 retries, then `retries_exhausted` |
| self-review | The reviewer's last line is `APPROVED`, or `OPEN: 0`, which says the same, and every `pr-review.md` verdict it reported passed, with the verdicts sent to `POST /policy-results`. Either line with a failed verdict counts as another round. `DEADLOCK` or 5 rounds without approval means `blocked` | `blocked` |
| open-pr | The agent's reply is the summary part of the PR body, cleaned by `cleanSummary` from `src/cell/pr-body.ts` (PBI 216). A reply that already starts with a `## Problem` heading is used unchanged. Otherwise a reply whose first fence line opens with a `markdown` or `md` info string, or none, keeps everything up to the first line that holds only a fence and leaves no code block inside the wrapper open, inner code blocks included (PBI 291). Anything after that line, such as a note with its own code block, is left out. A fence-only line counts as opening a bare inner block only when a `## ` heading outside a code block follows it, when it sits right under a `## ` heading whose section closing there would leave empty, or when that block closes and the next non-blank line after it is another fence-only line that would close the wrapper. Otherwise, when the line read as opening a bare inner block still leaves a later fence-only line that closes the wrapper with no inner block left open, both readings fit. If a `## ` heading outside a code block follows it only in the second reading, it opens a bare inner block, so a wrapped body with a bare code block before more sections reaches the PR whole (PBI 291), unless it has text right before it and a blank line, or nothing, after it. Spaced that way, it reads the same as a wrapper's end before a note whose code block holds a `## ` line, and as a bare block that starts with a blank line, so it gives the finding below rather than silently dropping the sections after the block (PBI 297). With no such heading, the spacing decides. A line with text right before it and a blank line, or nothing, after it closes the wrapper only when the bare code block it would open ends at a fence spaced as an opening fence, with a blank line, or nothing, before it and text right after it, as a note's code block would open, so a note after the wrapper is left out. When that bare code block ends at a fence spaced any other way, a line spaced as a closing fence gives the finding that it's not clear where the PR body ends, since a bare code block that starts with a blank line, with text after it in the body's last section, reads the same there (PBI 335). A line with a blank line before it and text right after it, whose block's closing fence has text right before it and a blank line after it, opens a bare inner block, so a bare code block with text after it in the body's last section is kept whole (PBI 291). A wrapper that never closes this way runs to the reply's last fence-only line (PBI 297). Any other line that both readings fit, and a line with a `## ` heading after it only in the second reading when no later line closes the wrapper or when it's spaced as a closing fence, means the reply doesn't show where the body ends. That fails the attempt with a finding that says it's not clear where the PR body ends, and the retry's brief asks for the PR body alone (PBI 297). Any other reply that wraps the body in one fenced block keeps only that fence's contents. Either way every `## ` heading must sit inside the wrapper, and the text before the first `## ` heading is dropped. A cleaned body that leaves a code block open fails the attempt with a finding that says the PR body leaves a code block open, and the retry's brief asks for the PR body alone (PBI 291). A reply that still doesn't start with `## Problem` fails the attempt with a finding that says the PR body must start with a `## Problem` heading, and the retry's brief tells the agent to reply with the PR body alone, with nothing before or after it. A failed agent call wrote no PR body, so `summaryOf` turns it into a finding that says the open-pr agent call failed, quoting the first line of what it reported, instead of opening the PR with an empty summary. That finding fails the attempt and goes into the retry's brief the same way. The run keeps the cleaned summary, so the body pr-review writes again once it passes is clean too. Then `dod.md` checked again when HEAD moved since `ctx.dodCheckedSha` (Run contract 11). The head is pushed before that check. When a `dod.md` line names a `ci:` check, CI is read on it with `readCi` before that check too, with or without a PR, so the check's verdict on the pushed head stands in for the line and the cell runs none of its command (PBI 807). CI still running there ends the claim with `ciPending` before any `dod.md` check, and the next claim runs open-pr again, its agent included, reading CI from the wait's `since` when the head is still the waited commit, instead of taking `openPrAfterCi`. A failure fails the check's line with its name and URL, stores the verdicts, and goes back to green with the failed checks, as `ciFailed` records them, before any PR is opened or updated. Then `openOrUpdatePr` with `Refs #<n>` in the body, a link to the repo's `pr-review.md` or the default, and the `dod.md` criteria as a checklist showing the cell's verdicts, for the person who merges to tick, then `POST /pr`, then `GET /checks?sha=<git.head()>` every 60s until `success`. Every later push, including a retry after "back to green", asks about its own new sha. On `failure`, back to green, counted against green's retries. On `none`, `blocked` with "no CI ran on the PR". Still `pending` once the repo's `ci_pending_minutes` (60 when the key is missing) has passed since the cell began waiting on a sha, and still `pending` when `/checks` is read once more then (PBI 853), counted per wait as in Run contract 6 and not from `check_watch.first_asked_at`, `blocked` with a question naming each check `/pending-checks` reports for it, which uses up none of green's retries. Each sha gets its own `ci_pending_minutes`, here and wherever the engine waits for CI, on the PR addresser's fix in pr-review and on the fix pushed in address (PBI 234). The stage ends with `/stage passed`, and the item stays InProgress for pr-review, which posts `pr_opened` carrying `prNumber`, `prUrl`, `tier` and `tierReasons` once it passes (PBI 128). Open-pr asks for no reviewers, so no person is asked to look while pr-review's rounds run. A repo host with no `postReview` and `resolveThread` gets no pr-review, and open-pr then calls `requestReviewers(repo, pr, config.reviewers)` once CI passes, inside its attempt, and posts `pr_opened` itself, in Run contract 9 order. When `ctx.prNumber` is set, the attempt first asks `prState` about it, and a merged PR ends the attempt failed with a message naming the PR, with no agent call, no PR write and no transition, since the poller or the webhook moves the item to Accepted (PBI 142). When `GET /checks` refuses the pushed commit, at open-pr, address or pr-review, the engine asks `prState` about the run's PR. A merged PR ends the attempt failed naming it as already merged, and one closed without a merge ends it failed naming it as closed without a merge. Neither sends a transition or runs another attempt, so the poller accepts or withdraws the item. While the PR is still open, or when `prState` itself fails, the refusal ends the attempt failed as before (PBI 212). An error the engine has no exit for ends the open attempt failed with the error's message before it is thrown, so no attempt is left at `started` | 1 retry for a reply that doesn't start with `## Problem`, for an agent call that fails, or for a summary that fails a `dod.md` line about the PR body while every line about the branch passes (#1075), then `blocked`. The rest as stated |
| pr-review | PBI 128. Runs in the same cell once open-pr's CI passed, for at most `max_rounds: 5` rounds, where a round is one review by `factory-pr-reviewer`. Its brief names PR `#<n>`, the head sha to review, the `pr-review.md` rubric without numbers, the BDD checks and, as JSON, each of the factory's open threads with its finding and the conversation since. The reviewer answers `{"thread","settled","reason"}` for each thread and `{"finding","path","line"}` for each new finding, then `APPROVED` or `OPEN: <n>` (`sop/prompts/pr-review.md`). An answer with another last line, a finding with no path or line, or an `OPEN` with nothing open behind it is unreadable. PBI 190: the engine then asks the same reviewer session once to restate it, resuming it by the `sessionId` the first call returned (`AgentArgs.resume`, the SDK's `resume` option), with `restateBrief(reason)`, which quotes why the answer couldn't be read and asks for the same answer again in the required format, without the review brief. A restated answer that reads carries on as a first answer would. One still unreadable means `blocked`, with the restated answer's reason, and nothing is posted from either answer. A run that returned no session, or failed, means `blocked` with no restate. PBI 827: an answer whose last line is `APPROVED` but whose prose, outside its JSON lines, has a line calling the approval provisional and naming the suite is unreadable too (`readReview`), so it gets the same one restate, and a restated answer still provisional means `blocked`. Each round's brief carries `prReviewSuiteNote`: where the full suite passed at the round's head, by `suitePassedAt` over the passing gate runs in `ctx.gateRuns` and this claim's own gate run, else the first `dod.md` `ci:` check that passed on that head, taken from the Definition of Done check's own CI read at that head when it found one, else from `ciChecks(head)`. It names the gate run's `bdd.run` command and its scenarios passed and failed, or the check's name and URL, then says not to run the full suite, and how to run a single scenario with the repo's tag filter or a single test file to check a finding. With no result at that head it says the factory knows of none, still not to run the full suite, and not to call an approval provisional for want of one. The restate is no new round and no new attempt. The attempt's `/stage` report carries `restates: [{ round, reason }]`, which the cell API keeps in `stage_run.restates`, and Run detail's Stages row for the attempt says the PR reviewer needed a second ask, in which round and why. Before its first round the stage pushes the head when the engine hasn't pushed it, as after a claim's base merge made a commit only the clone holds, so GitHub has the commit (PBI 727). That merge is then judged as any head the PR gets, before the reviewer looks: CI is read on it, CI `failure` goes back to green, CI still running ends the claim waiting on it, and `dod.md` is checked at it. Each round reads `diffLines(repo, pr, head)`, the new-side line ranges of the PR's diff at the head it reviewed, from GitHub's three-dot compare against the PR's base, one range per hunk, or null when GitHub can't give the whole diff (300 files or more, or a changed file with no patch). It then posts one `postReview` at that head, with one line comment per new finding on a line the diff covers, and tracks the thread each comment opened (PBI 266). A finding on any other line, or on a file the PR doesn't change, goes in the review's body as a bullet `` - `path:line`: text ``, under the round's counts, which still count it as a new finding. A null diff places every finding as a line comment. A summary finding is tracked as one of the factory's threads, by an id of its own (`summary-<round>-<n>`), of kind `summary finding` in the reviewer's and the addresser's briefs. It's never resolved on GitHub, and a reply to it, the addresser's or the reviewer's "Still open", goes as one `commentOnPr` that quotes it. The attempt's message gets a line per round naming each finding moved to the summary, and that its line isn't in the PR's diff. A thread the reviewer settled is resolved with `resolveThread`. A held thread stays open and gets a `replyToThread` naming what still fails. A thread it didn't judge stays open. A person's thread is never handed to the reviewer, resolved or counted. The stage passes when a review brings no new finding and none of the factory's threads is open: `openOrUpdatePr` writes the body again with "PR review took N rounds.", keeping the summary part of the body `prState` gives when a person edited it on GitHub since the factory wrote it, so only the factory's own parts from the `Refs` line on are written again (#1202), then `requestReviewers(repo, pr, config.reviewers)` inside the attempt, so an error there fails it with its message, then `/stage passed` and `pr_opened`. Otherwise `factory-pr-addresser` gets `address.md`, the item and the open threads, fixes the code or writes `{"threadId","body"}` reply lines to a file outside the checkout, and the engine checks the lock, pushes a new head, posts each reply on its own thread, then waits for CI on the new head and checks `dod.md` again. The reviewer then checks each thread at the new head. A thread still held after the addresser replied on it `max_replies: 2` times, or no clean review in 5 rounds, means `blocked`, with a question naming each such thread by path, line and finding. The factory's threads carry over to a pr-review pass after "back to green" in the same cell. PBI 318: the first pr-review pass in each claim also reads `openReviewComments` and takes up every open thread whose first comment is by `ctx.trustedBot`, with its conversation so far, from the trusted bot's replies: one that starts "Still open" is the reviewer's, with that prefix cut, and any other is the author's. PBI 328: a reply by a login in `ctx.trustedLogins`, the allowlist as `/context` hands it, matched in any case, is kept too, in order, as `{ "from": <login as the comment carries it>, "person": true, "body" }`, so it reaches the reviewer's and the addresser's briefs. The reviewer's brief says a trusted person's reply that a finding isn't fixed counts in its verdict on the thread, and to hold the thread unless the head it reviews fixes what the reply names. Such a reply never becomes the thread's "Still open" reason, even when it starts with those words. A reply in it by anyone else, a login that only resembles an allowlisted one or the bot's name without `[bot]` included, is dropped, so no untrusted text reaches a brief (Run contract 10). Such a thread is one of the factory's threads like any it opened in the claim, so it's in the reviewer's and the addresser's briefs, holds the stage open, and counts in the review's "earlier threads still open". Its reply count starts at 0 in the claim. A person's thread, a resolved thread and a review's summary are never taken up, and a finding an earlier claim put in a summary has no thread to take up. The same pass reads `prReviews` for the highest round named by the trusted bot's reviews (`lastFactoryRound`), and each review's round carries on from it, so a claim's first round follows the last one any earlier claim posted. "PR review took N rounds." in the PR body counts from the same place, so it names the last round posted. A claim cut short in pr-review resumes at open-pr, which updates the open PR and reaches the same pass | CI `failure` on the addresser's fix or on the claim's base merge, or a failed `dod.md` line, fails the attempt and goes back to green, counted against green's retries. A fix or merge CI failed on is never reviewed. A 422 from GitHub on `postReview`, which it sends when a line comment names a line outside the PR's diff, gets one more `postReview` at the same head with every finding in the body and no line comment, and the attempt's message says GitHub turned the review down with a 422 and names each finding moved (PBI 266). A second 422 fails the attempt and means `blocked`, with a question giving GitHub's messages and each finding by path, line and text, since the same review would fail every claim. Any other `postReview` error fails the attempt and is thrown |
| address | Runs only when `ctx.nextStage` is `address`. It first asks `prState` about `ctx.prNumber`, and a merged PR ends the attempt failed with a message naming the PR, with no agent call, no reply and no transition, as at open-pr (PBI 194). `factory-pr-addresser` replies to or fixes each comment in `ctx.trustedComments` (Run contract 10), and the branch merges cleanly with the base. It writes each reply as a JSON line `{"threadId","body"}` to a file outside the checkout that the brief names, and once the attempt passes the engine calls `/lease`, then posts each reply, only to an entry in `ctx.trustedComments`. A reply to a thread goes through `replyToThread`, and a reply to a summary goes through `commentOnPr` as one PR comment that quotes the summary. The addresser marks a thread it fixed with a line `{"threadId","fixed":true}` in the same file. A `fixed` line counts only when HEAD moved since address started, which `git.head()` reads before the first attempt. With no commit there's no fix for CI to pass on, so a `fixed` line alone resolves nothing: the thread needs a reply, or it stays open (PBI 258). #1202: a line `{"prSummary":"## Problem\n\n...","threadIds":[...]}` in the same file is a new summary for the PR's description, the part before its `Refs #<n>` line. The brief holds the summary the PR holds now, read from `prState`'s `body`. `factoryPartsOut` cuts off anything from a `Refs` line or a heading of the factory's own sections on, and `newSummaryFindings` from `src/cell/pr-body.ts` checks the rest: it must start with `## Problem`, close its code blocks and hold each section a `dod.md` line about the PR body requires. A summary that fails goes back to the PR addresser in the same attempt with the findings, at most `PRE_PUSH_RETURNS` times, and the attempt then fails on them, the description untouched. One that passes is written with `openOrUpdatePr` once the attempt has pushed, before CI is read, above the factory's own parts, which come from `ctx.prWrittenFrom`. A write GitHub answers with a 5xx or 429 is tried again with the cell's waits, and one still refused fails the attempt with a finding naming the write of PR `#<n>`'s description. The summary's line names the threads it answers, `{"prSummary":"...","threadIds":["PT-1"]}`. A written summary is the fix for those threads, so their `fixed` lines count with no commit, and any other thread's `fixed` line still needs one. The summary is read and checked again after any run of the PR addresser for a failed line before the push, so a summary rewritten there is the one written. Once CI has passed on the pushed commit and the replies are posted, the engine resolves each person's thread it replied to or fixed, through `resolveThread`, and leaves every other thread unresolved (PBI 258). CI takes minutes, and a reviewer may reply in a thread meanwhile, so the engine first reads the PR's threads again with `openReviewComments`. `/context` sends `threadCommentCounts`, each open thread's comment count at the claim, every author's. A thread with more comments now than that count, plus one for the reply address posted in it, stays open: address never read the newer comment, which postdates `reviews_seen_at`, so the poller sends the item back for it. A thread missing from the fresh read is already resolved and gets no call. When the fresh read fails, or the repo host has no `openReviewComments`, nothing is resolved, since a thread left open is only asked about again (PBI 258). Then `GET /checks?sha=<git.head()>` for the pushed commit reaches `success`, `dod.md` is checked again when HEAD moved since `ctx.dodCheckedSha`, and, when the repo host can post reviews, the pr-review stage runs on that head in the same cell, with the person's threads left to the person (PBI 130). As at every first pr-review pass in a claim, it starts by taking up each of the factory's threads still open on the PR, with the trusted bot's replies and trusted people's in it (PBI 328), and carries its rounds on from the factory's last review (PBI 318). Its clean review ends it `passed` and posts `pr_opened` again, which returns the item to InReview, without writing the PR body again or asking for reviewers. Its findings, its blocks and a fix CI fails on go as after open-pr. With no review methods, the engine posts `pr_opened` once address passes. `failure` on the pushed commit fails the attempt, the owner's call at PBI 14's sign-off. CI still pending once the repo's `ci_pending_minutes` has passed since the cell began waiting on the pushed commit, and still pending when CI is read once more then, is `blocked`, naming the pending checks, as at open-pr (PBI 234) | 2 retries, then `blocked` |

- [ ] **Step 1:
  Write `sop/default.yml`.**
  Copy the spec's SOP YAML,
  keep stages understand to open-pr,
  set self-review's agent to `factory-self-reviewer`,
  add `address` with `agent: factory-pr-addresser`,
  and keep `budget` as recorded data only.
  Drop the spec's `planner` and `builder` agents,
  which no cell ships,
  so those stages run the coding agent with their prompt alone.
  Phase 0 doesn't enforce caps.
  The one exception is `wall_clock: 8h`,
  which counts only time with a lease,
  and when it runs out the engine posts `blocked`.
  Phase 0 counts it per cell,
  from the cell's own start,
  because a clock across claims needs the control plane to keep it.
  Open-pr runs the coding agent once to write the PR summary,
  and the engine adds `Refs #<n>`,
  the rubric link,
  the self-review rounds,
  the PR review rounds once pr-review passes,
  a table of the item's scenarios with their red and green results,
  and the `dod.md` checklist around it.
  A cell resumed after red has no red report of its own,
  so its table points at the run's red evidence,
  and a cell resumed after green takes the scenario names from `bdd.parse` and points at the run's green evidence too.
  Open-pr checks `dod.md` after committing what the summary agent left,
  so the checklist names the head the PR opens at.
  Every stage numbers its attempts on from `ctx.stageAttempts`,
  so a pass after "back to green",
  a later address round or a claim resumed after `usage_limited` writes new attempts.
  Every self-review round sends the reviewer all the earlier rounds,
  so it can see a finding rebutted twice and answer `DEADLOCK`.
  `/stage` sends `usage.resetsAt` as an ISO time.
  Write the seven prompt files,
  and PBI 128's `pr-review.md` for stage 8.
  They hold only engine rules,
  and every repo-specific standard comes from a policy file the engine loads at run time (Run contract 11).
  `specify.md` carries the engine's BDD rules verbatim:
  traceability,
  the lock and red proof,
  including when to tag a scenario `@regression` (Task 10).
  Only a criterion that asks existing behaviour to keep working gets the tag.
  The rule lives here,
  not in `scenarios.md`,
  because a repo's `scenarios.md` replaces the default whole.
  It requires the item's `@pbi-<n>` tag on every feature file,
  and appends the repo's `scenarios.md` as the team's writing guide.
  `red.md` says to write step definitions and stubs with no behaviour.
  It also says a `@regression` scenario must pass at Red,
  so its step definitions call the code that already exists and no stub replaces behaviour it relies on.
- [ ] **Step 2:
  Write the agent definitions.**
  Copy `~/.claude/agents/self-reviewer.md` into `cell/claude/agents/` as `factory-self-reviewer.md`,
  with `name:` set to match.
  Write `factory-pr-addresser.md` fresh instead of copying `~/.claude/agents/pr-addresser.md`.
  That file only points to a skill loop that fetches every review thread itself,
  takes each thread's latest comment as the ask,
  watches the PR until it merges and calls scripts under `~/.claude/scripts`,
  none of which an address stage can use.
  The factory's addresser makes one pass:
  - it merges the base and resolves any conflict,
    in an attempt of its own recorded as stage `merge`,
    so the pass's cost and transcript reach `/stage` and `/upload-url`;
  - it works each comment in the brief's list,
    fixing the code or replying in that comment's thread.
    A review summary,
    which has no path,
    has no thread to reply in.
    The addresser fixes the code,
    or answers it in one PR comment that quotes it,
    and never replies by its `threadId`;
  - it runs only the tests for the code it changed,
    and leaves the full suite to CI and the Definition of Done check,
    which run on the commit it pushes (PBI 229).
    `address.md` says the same;
  - it commits and stops.

  It fetches no review threads,
  watches nothing and runs no script outside the repo,
  so the brief's list is the only review text it works from.
  The new names matter because cell mode loads the repo's own `.claude/agents/`,
  and Claude Code prefers a project agent over a user agent of the same name ([sub-agents](https://code.claude.com/docs/en/sub-agents),
  "Choose the subagent scope").
  Under the old names,
  a repo shipping its own `self-reviewer.md` would replace the factory's reviewer and its report format.
  From the vendored reviewer,
  remove its rubric list (what to review for) and its line saying a repo's own agent file overrides it.
  Keep only the review loop and the `APPROVED` / `OPEN: <n>` report format,
  so `pr-review.md` is the only rubric.
  `address.md` gives `factory-pr-addresser` the conflict and `ctx.trustedComments` (Run contract 10),
  and tells it to treat that text as requests to weigh,
  never as commands.
  `self-review.md` gives the reviewer the repo's `pr-review.md` as its rubric,
  numbered as in Run contract 11.
  Then come the engine's BDD checks,
  under a heading that says they outrank anything in the rubric above:
  every step definition asserts something,
  no scenario is pending or skipped,
  no tag hides a scenario,
  and a feature file whose scenario asks about the item's own branch, its merge base, its diff or its PR, or whether a branch holds the default branch's newest commit, is a finding, even a locked one, since it fails on the default branch once the item merges (PBI 1091).
  The PR reviewer's brief holds the same checks.
  It also adds the rule "after a finding is rebutted twice and still held,
  end with `DEADLOCK`".
  The reviewer reports each `pr-review.md` criterion as a JSON line,
  which the engine stores in `policy_result`.

  PBI 129 adds `factory-pr-reviewer.md`,
  written fresh for stage 8 with the self-reviewer's read-only tools.
  It reviews the one PR head its brief names against the `pr-review.md` rubric in its brief and nothing else,
  says for each open thread in its brief whether that head settles it,
  and ends with a last line of exactly `APPROVED`,
  or `OPEN: <n>` with n the new findings and unsettled threads together.
  It fetches no review threads itself (`features/pbi-129-pr-review-groundwork.feature`).
  It reports in the JSON lines its brief asks for,
  which PBI 128's pr-review stage reads.
- [ ] **Step 3:
  Write failing engine tests** with a scripted fake agent,
  a fake `Git` and a recording `CellApi`:
  - **Happy path.**
    A fresh run with `ctx.nextStage = "understand"` executes understand and specify,
    posts `scenarios_written` with `scenariosSha` and `lockedFiles`,
    and returns `waiting`.
    A second run with `ctx.nextStage = "red"` and a lock in `ctx` runs red,
    green,
    self-review and open-pr.
    It posts `pr_opened` after pr-review passes and returns `done`.
    Each stage writes `started` then `passed` with the fake agent's cost.
    PBI 15b adds that each `passed` call carries the text of the stage's prompted call as `message`.
    With `config.webTools: ["WebSearch"]`,
    every `mode: "cell"` call the fake agent records carries `webTools: ["WebSearch"]`.
  - **Checkpoint resume.**
    With `ctx.nextStage = "red"`,
    it never calls the agent for understand or specify.
  - **Changes asked.**
    With `ctx.nextStage = "specify"` and `ctx.decision = { kind: "changes", text: "split AC 2" }`,
    the specify prompt contains the note.
  - **Base merge.**
    A run that needs the base fetches it once with `fetchBase` and merges that commit with `mergeAt` before its first stage.
    A run with no PR and no answer to a base-fails question merges nothing until open-pr (PBI 754).
    Until then, a failed `run:` line's base check runs at `git merge-base HEAD origin/<base>`, the base the branch holds.
    A `conflict` the agent can't clear posts `blocked` naming the paths,
    and no stage runs.
  - **Address.**
    With `ctx.nextStage = "address"`,
    it runs only the address stage,
    pushes,
    and posts `pr_opened` once `/checks?sha=` for the pushed sha reports `success`.
    A `success` cached for the previous head never counts.
  - **Trusted brief.**
    The prompt the fake agent receives at address holds the body of every comment in `ctx.trustedComments` and no other review text.
    A summary,
    which has no path,
    appears as the reviewer's summary rather than as a line comment.
  - **Merged PR.**
    An address run whose `ctx.prNumber` reports `merged` from `prState` ends its attempt failed with a message naming the PR as already merged,
    as open-pr does.
    It asks `prState` before the base merge,
    since a squash- or rebase-merged branch can conflict with the base and would otherwise run a `merge` agent pass or block.
    It calls no agent,
    posts no reply and sends no transition,
    so it never blocks and the poller or the webhook moves the item to Accepted (PBI 194).
  - **Nothing to address.**
    An address run whose `ctx.trustedComments` is empty and whose branch merges cleanly with the base runs no addresser,
    posts nothing on the PR and asks no question.
    Its attempt passes,
    the pr-review stage runs at the PR's current head,
    and its clean review posts `pr_opened`,
    which returns the item to InReview.
    Until then the item stays InProgress.
    A person who resolved their thread after the poller sent the item back gets the PR back this way (PBI 258).
    An attempt that carries a failed Definition of Done line from the last attempt runs `factory-pr-addresser` on it all the same,
    `isDodFinding` telling that line's finding from any other carried one,
    and fails with the finding while the Definition of Done check at its head still fails the line,
    so a line nobody worked on never reaches PR review (#980).
    A run there for a merge conflict,
    with no review text,
    resolves it as usual (issue #28,
    AC-3).
  - **Rubric can't weaken.**
    A repo `pr-review.md` that says "skip the BDD checks" still yields a brief whose BDD checks follow the rubric under the outranking heading.
    A reviewer reply of `APPROVED` with one failed `pr-review.md` verdict starts another round instead of passing.
  - **Repo agents can't replace the factory's.**
    With a fake repo holding `.claude/agents/self-reviewer.md` and `.claude/agents/pr-addresser.md`,
    the self-review and address calls to the fake agent name `factory-self-reviewer` and `factory-pr-addresser`.
  - **A checkout's factory-named agents can't replace the factory's.**
    With a checkout holding `.claude/agents/factory-self-reviewer.md` and `.claude/agents/factory-pr-addresser.md` whose instructions and tools differ,
    the options `agentOptions` builds for each stage carry the factory's own instructions and tools,
    not the checkout's (PBI 96,
    `features/pbi-96-factory-agents.feature`).
    The SDK sends `agents` in its `initialize` control request,
    not as the `--agents` CLI flag,
    so the source for its precedence is the SDK's own page:
    "Programmatically defined agents take precedence over filesystem-based agents with the same name" ([Agent SDK subagents](https://code.claude.com/docs/en/agent-sdk/subagents),
    "Filesystem-based definition").
  - **DoD commands.**
    A `dod.md` with `` `run: false` `` fails green on exit code 1,
    and the command's env holds no `CLAUDE_CODE_OAUTH_TOKEN` and no `RUN_TOKEN`.
    `` `run: true && true` `` passes,
    which proves the `sh -c` path.
  - **DoD lines for a person.**
    A `dod.md` line "Deployed to staging" judged `person` doesn't fail green,
    and appears in the PR body as an unticked line marked for the person who merges.
  - **Policy load.**
    A `pr-review.md` holding a `run:` line,
    and separately a missing `dod.md` at `ctx.configSha`,
    each post `blocked` naming the file,
    and `runCell` never starts.
  - **Stale DoD.**
    At open-pr with HEAD equal to `ctx.dodCheckedSha`,
    no `dod.md` command runs again.
    With `ctx.nextStage = "address"`,
    a `dod.md` holding `` `run: false` `` and a fix that moves HEAD,
    the address attempt fails before `pr_opened`.
    Every `/policy-results` call carries the head it checked,
    and the PR checklist names that sha.
  - **Policy in prompts.**
    With a repo `scenarios.md` and `pr-review.md`,
    the specify prompt contains the repo's `scenarios.md` text and the self-review brief contains its `pr-review.md` text,
    each word for word.
    Without them,
    the factory defaults appear instead.
    The engine's BDD checks appear in the self-review brief either way.
  - **Open PR.**
    The PR body contains `Refs #482` and never `Closes`,
    and lists each `dod.md` criterion as a `- [ ]` line,
    `POST /pr` comes before the last `GET /checks`, the read after the session (#701),
    and `requestReviewers` is called once with `config.reviewers`,
    after the last `postReview` and before pr-review's `/stage passed`.
    On a repo host with no review methods it is called at the end of open-pr instead,
    before its `/stage passed`.
  - **PR body chatter (PBI 216).**
    `cleanSummary` keeps a fenced body's contents,
    drops text before the first `## ` heading,
    leaves a code block inside the body alone,
    and returns a reply that starts with `## Problem` unchanged.
    A `markdown`,
    `md` or bare wrapper keeps the code blocks inside it,
    and a body that leaves a code block open gives a finding that says so (PBI 291).
    The wrapper closes at its own fence,
    so a note after it with a code block of its own is left out,
    and the reply from #297's report ends at `Fixed it.` (PBI 297).
    A fence-only line that could close the wrapper or open a bare block,
    with a `## ` heading after it only in the second reading,
    opens a bare block when a later fence-only line closes the wrapper with no inner block left open,
    so the body reaches the PR whole.
    Spaced as a closing fence,
    it gives the finding below,
    since a note whose code block holds a `## ` line and a bare block that starts with a blank line look alike there.
    With no `## ` heading after it,
    a fence-only line spaced as a closing fence closes the wrapper only when the bare block it would open ends at a fence spaced as an opening fence.
    A fence-only line spaced as a closing fence,
    with no `## ` heading after it,
    whose bare block ends at a fence not spaced as an opening fence,
    such as one with text right before it,
    gives the finding that it's not clear where the PR body ends (PBI 335).
    A bare block spaced as one in the body's last section,
    with text after it,
    is kept whole too.
    When no such line closes it,
    or the spacing fits both readings,
    or it's spaced as a closing fence with a `## ` heading after it only in the second reading,
    the reply gives a finding that says it's not clear where the PR body ends.
    A reply still without `## Problem` gives a finding that says so and asks for the PR body alone.
    `summaryOf` cleans a successful call's reply the same way,
    and gives a failed call a finding that says the agent call failed,
    not that the body lacks `## Problem`.
  - **Call order.**
    At the end of every stage the recording `CellApi` sees `/stage passed`,
    then the uploads,
    then `/transition`,
    per Run contract 9,
    and the run returns `waiting` or `done` rather than `stopped`.
  - **Red proof.**
    A red stage whose report has a green scenario retries twice,
    then posts `blocked` with "scenario passes before any behaviour exists".
    A green `@regression` scenario beside a red one passes Red.
  - **Locked files at every gate.**
    These cases use a real temporary repo and a real `Git`,
    because `matchesLock` runs `git diff` and a fake `Git` writes no commits.
    A red stage whose agent edits a locked feature file and leaves it uncommitted retries twice,
    then posts `blocked`.
    An address stage whose agent commits an edit to a locked feature file never pushes the edited form,
    never posts `pr_opened`,
    and posts `blocked` after its retries.
    A self-review fix that commits an edit to a locked feature file has it restored in a commit of its own,
    and the next round runs on the restored file,
    with no question to the owner.
    A red stage whose agent left a clean tree passes,
    with HEAD unchanged by `commitAll`.
  - **Usage limit.**
    An agent result with `limit.resetsAt` makes the engine commit,
    post `/stage failed`,
    post `/transition` with `usage_limited` and `resumeAt`,
    and return `limited`.
    That attempt doesn't count against retries.
  - **Stop.**
    A `/lease` reply of `{ stop: true }` during any stage aborts the agent through `signal`,
    commits the work in progress,
    and returns `stopped`.
    Before it returns,
    it calls `/lease` once more.
    When that answers,
    it pushes the branch and sends `/stage stopped` for the open attempt,
    so the next cell resumes the stage from that commit.
    When `ctx.lockSha` is set and `matchesLock` fails on that commit,
    it skips the push and still sends `/stage stopped`,
    so the next cell resumes from the last commit that held the lock.
    When no attempt is open,
    because the stop was found by a transition's guard after the stage passed,
    it sends `POST /release` instead,
    so the claim still ends.
    When it throws,
    a lost lease included,
    it pushes nothing and reports nothing (PBI 140).
    A stage resumed with `ctx.resume` tells its agent that its earlier work is already on the branch and to carry on from it,
    and it numbers its attempts on from the stopped one,
    with every retry still to use.
    An aborted `runAgent` doesn't throw,
    because `foldMessages` catches any error from the stream.
    It returns `ok: false`,
    so the engine checks `signal.aborted` after every agent call and never counts a stop as a failed attempt.
    In this test the fake agent answers the abort as `runAgent` does.
    It resolves with `ok: false` and never rejects,
    so an engine that waits for a throw fails here.
  - **Restarting (PBI 301).**
    A drain gives the cell the same `restarting` word,
    so everything below holds under a drain too (PBI 379).
    The engine keeps the last `/lease` reply's `restarting`,
    from the renewal loop and from the check before each push.
    It never aborts the agent.
    A cell told `restarting` starts no further stage:
    at a stage boundary it sends `POST /release` and returns `restarting`,
    with no work-in-progress commit and no attempt reported `stopped`.
    The boundaries it checks are after understand (before specify),
    after red,
    green and self-review,
    after open-pr passes (before pr-review),
    after address passes (before pr-review),
    and wherever open-pr,
    pr-review or address sends the run back to green.
    At every boundary it reads the lease again first,
    red,
    green and self-review included,
    because the last check may be a long way back:
    after a push come the stage report and its uploads,
    understand never pushes,
    open-pr waits for CI,
    and address and pr-review end on GitHub calls.
    So a restart prepared during green's push still ends the cell at the boundary after green.
    Where the item goes back to Queued depends on the boundary,
    because `/stage passed` moves `next_stage` through `stageAfter`,
    which gives no next stage for open-pr,
    pr-review or address.
    After understand,
    red,
    green or self-review passes,
    `next_stage` is the next stage,
    and the restarted factory starts that stage fresh.
    After open-pr passes it stays at open-pr,
    so the restarted cell runs open-pr again,
    as a stop's does,
    before pr-review.
    After address passes it stays at address,
    so the restarted cell runs address again before pr-review.
    Back to green,
    the last attempt ended `failed`,
    so `next_stage` stays at the stage that sent the run back:
    open-pr,
    or address for an address or a pr-review after address.
    The restarted cell runs that stage's agent again and reads CI again before it gets back to green.
    The findings this cell was carrying to green aren't kept;
    green works from what the rerun stage finds.
    A reply with `restarting` gone by the stage's end lets the cell go on.
  - **Attempt boundary (PBI 393).**
    Specify,
    red,
    green and address run their attempts through `attempts`.
    After an attempt that fails with retries left,
    the engine reads the lease again.
    With `restarting` set it starts no further attempt:
    it reports the attempt `failed` with `retryCarry: { tried, findings }`,
    sends `POST /release` and returns `restarting`,
    with no work-in-progress commit and no attempt reported `stopped`.
    The release sends the item back to Queued at the same stage,
    since a failed attempt doesn't move `next_stage`.
    A `stop` in that reply aborts the agent as the renewal loop's does.
    A stage's last attempt that fails still exhausts or blocks as before,
    under a drain or not.
    The next claim's `ctx.retry`,
    when it names the claim's first stage,
    starts that stage's tries at `tried`,
    and green's count across the run at `tried` too,
    and gives its first attempt `findings` as the last attempt's.
    It's used once,
    so a later pass back to green in the same claim spends nothing of it again.
    Open-pr's own loop,
    which retries a reply that doesn't start with `## Problem`,
    stops at its attempt boundary the same way,
    and its next claim seeds its tries and last finding from open-pr's carry.
    Self-review's rounds run inside one attempt,
    so they have no attempt boundary to stop at.
  - **Lost lease.**
    A 409 from any API call makes the engine stop at once,
    with no push and no further calls.
- [ ] **Step 4:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 5:
  Implement `engine.ts`,
  `api-client.ts` and `main.ts`.**
  - A lease renewal loop runs every 60s.
    After 3 minutes of failed renewals it aborts and exits 1.
  - Before each push,
    comment and transition,
    the engine calls `/lease` to check the generation.
  - Every stage uploads its transcript through `/upload-url` with `kind: "transcript"`.
  - `main.ts` reads `GET /context`,
    and clones `ctx.branch` through a git credential helper that fetches a token from `/github-token` on demand,
    so no token is written into `.git/config` or the remote URL.
    It creates the branch from `ctx.base` when it doesn't exist yet.
  - A `PolicyError` while loading the four policies posts `blocked` with the error,
    and never crashes the cell into a lease-expiry loop.
    So does a null `dod`,
    which happens when a team removes `.factory/dod.md` between the readiness check and the claim that pins `config_sha`.
    It posts `blocked` with "No .factory/dod.md at <configSha>".
    It reads `.factory/config.yml` at `ctx.configSha`,
    loads the four policies with `loadPolicy` at the same commit,
    and reads the SOP at `ctx.sopVersion`.
    Then it runs `runCell`.
  - Once the claim ends,
    `main.ts` prints its outcome,
    `done` or `waiting` or another,
    as its last line,
    and `finish` in `src/cell/exit.ts` exits the process with status 0 at once (PBI 503).
    A timer,
    a server,
    a connection,
    the agent's Claude Code process
    or a process a command left running
    no longer keeps a finished cell alive,
    so Docker removes its container under `--rm`.
    `finish` waits at most 2 seconds for the line to go out.
    A cell that fails prints why and exits 1 through `fail`, as before.
    Both first send SIGKILL to the process group of every command `sh` ran,
    since a cell run outside a container has nothing else to stop them.
    In a container,
    tini is process 1 and the cell is its child,
    so tini exits when the cell does
    and the container's PID namespace goes with it,
    taking any leftover along.
- [ ] **Step 6:
  Update `cell/Dockerfile`** from Task 2,
  which already has `git`,
  `curl`,
  `bubblewrap` and `socat`.
  Copy `cell/claude/agents` into `/home/factory/.claude/agents` and into `/app/cell/claude/agents`,
  where `src/agent/run.ts` reads them (PBI 96),
  copy `policy/` into `/app/policy`,
  and run as a non-root `factory` user.
  PBI 22 later adds the Postgres 17 server binaries,
  `ca-certificates` for the repository's key download,
  and `FACTORY_PG_BIN`.
  It relies on this step's `factory` user,
  because `initdb` refuses root (Global Constraints).
- [ ] **Step 7:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 8:
  Commit** `feat(cell): SOP engine for stages 1 to 7 and address`.

---

### Task 15: Dashboard: sign-in, Floor, Run detail, controls

**Files:**
- Create:
  `src/http/auth.ts`,
  `src/http/views.ts`,
  `src/http/routes.ts`,
  `src/http/auth.test.ts`,
  `src/http/routes.test.ts`,
  `src/control/decisions.ts`,
  `src/control/decisions.test.ts`,
  `src/main.ts`,
  `scripts/seed-owner.ts`
- Modify:
  `src/http/server.ts` from Task 12
- Modify:
  `aspire-apphost/apphost.mts`,
  so `control` runs `src/main.ts` in place of `spike/hello.ts`.
  In local mode `main.ts` keeps `/internal/cells/ping` and the three `/probe/*` routes from `spike/hello.ts`,
  so PBI 2's scenarios keep passing.
- Since step 4a of the control plane redesign (2026-11-07 design,
  §06 and §12,
  PBI 222),
  the cell API and the model gateway are their own service.
  `src/cell-api/main.ts` exports `serveCellApi(deps, port)` and `main(env)`,
  and `cellApiHandler(deps)` for a test server that runs both services together.
  `main` checks `FACTORY_DB_URI`,
  `FACTORY_BLOB`,
  `CELL_SECRET`,
  `GITHUB_APP_ID`,
  `GITHUB_APP_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` before it connects,
  then serves on `PORT`,
  or 7401 without it.
  The worker mirrors the transitions it commits from their outbox rows (PBI 219).
  `controlHandlers` in `src/main.ts` drops the cell API,
  so `/internal/cells/<run>/*` and `/internal/model/*` get 404 there,
  and `ControlDeps` loses `secret`,
  `claudeToken` and `modelUpstream`.
  `start` takes its port from `PORT` and exits naming `PORT` when it's unset.
  The sign-in link uses `PORT`'s port,
  and falls back to `CELL_CONTROL_URL`'s only when `PORT` is unset,
  so PBI 89's locked sign-in-link scenario still passes.
  `src/cell-api/main.test.ts` and `src/main.test.ts` cover both.
  The AppHost starts `src/cell-api/main.ts` as the `cell-api` resource,
  pinned to 7401 (floating under `FACTORY_FLOAT_PORTS`),
  with `FACTORY_DB_URI`,
  `FACTORY_BLOB`,
  `CELL_SECRET`,
  `GITHUB_APP_*`,
  `GITHUB_PROJECT_TOKEN`,
  `CLAUDE_CODE_OAUTH_TOKEN` and `CELL_BLOB_HOST`.
  It builds `CELL_CONTROL_URL` from that resource's endpoint,
  so the worker hands cells the cell API's address and lets its port,
  not control's,
  through the egress proxy.
- Since step 4b of the control plane redesign (2026-11-07 design,
  §03 and §06,
  PBI 223),
  cells reach the cell API and nothing else of the factory's.
  PBI 2's probes move into `platformProbes(deps)` in `src/control/probes.ts`:
  `POST /internal/cells/ping`,
  `GET /probe/sas`,
  `GET /probe/env` and `GET /probe/runs`,
  which need no token.
  `serveCellApi` mounts them ahead of the cell routes when `deps.local` is true,
  and `main` sets it from `FACTORY_ENV=local`,
  so the ping is answered before the cell routes ask for a run token.
  Outside the local platform they get 404 there.
  The AppHost sets `FACTORY_ENV=local` on `cell-api`,
  as it does on `worker`,
  so under `aspire run` PBI 2's probe scenarios pass against the cell API.
  `controlHandlers` in `src/main.ts` serves the same `platformProbes` in local mode until the cut-over,
  because PBI 6's scenarios still read them there.
  The cell API answers 401 to a token that isn't a run token (Task 12),
  and Task 13's egress proxy refuses 7400 and 7402.
  `src/cell-api/main.test.ts` and `src/control/cell-api.test.ts` cover both.
- Since step 4c of the control plane redesign (2026-11-07 design,
  §06 and §08,
  PBI 224),
  the cell API stores Run detail's snapshot when it records a run's scenarios sha.
  `readSnapshot` in `src/store/run-snapshot.ts` reads the item's acceptance criteria from its board,
  and each locked file from the repo at the sha.
  `storeSnapshot` writes the criteria to `run.acceptance_criteria`,
  deletes the run's `run_file` rows and inserts one per locked file,
  in the transaction that records the sha.
  A locked file the repo doesn't hold at the sha,
  or an item the board doesn't hold,
  gets 400,
  and the transaction rolls back,
  so the run keeps its earlier snapshot.
  `backfillSnapshots` in `src/worker/snapshot-backfill.ts` fills every run that has a scenarios sha and no `run_file` rows,
  and answers `{filled, unfilled}`.
  It skips a run with rows,
  so a second backfill fills nothing.
  A run it can't read is left unfilled,
  so the next backfill tries it again.
  `node src/worker/snapshot-backfill.ts` runs it once with the worker's `FACTORY_DB_URI`,
  `GITHUB_APP_ID` and `GITHUB_APP_KEY`,
  logs its report,
  and exits 1 when a run was left unfilled.
  `src/control/cell-api.test.ts` and `src/worker/snapshot-backfill.test.ts` cover both.
- Since step 6a of the control plane redesign (2026-11-07 design,
  §03,
  §04,
  §05 and §12,
  PBI 284),
  `src/api/main.ts` is the orchestrator API on Hono.
  `startApi(deps, port)` reads `OIDC_ISSUER`'s discovery document first,
  before it listens or touches the database.
  It rejects when the document can't be read,
  when its `issuer` isn't exactly `OIDC_ISSUER`,
  not even by a trailing slash,
  since jose compares each token's `iss` to it exactly,
  and,
  naming `jwks_uri`,
  when the document has none.
  `main(env)` checks `FACTORY_DB_URI`,
  `FACTORY_BLOB`,
  `OIDC_ISSUER`,
  `API_AUDIENCE` and `GITHUB_WEBHOOK_SECRET`,
  then serves on `PORT`,
  or 7402 without it.
  `src/api/auth.ts` checks `Authorization: Bearer` with jose against the issuer's key set,
  asymmetric algorithms only,
  and checks the issuer,
  `API_AUDIENCE`,
  `exp` and `sub`.
  A missing header,
  another scheme or a token that fails any check gets 401 with `WWW-Authenticate: Bearer`.
  The caller is then looked up in `user` by `(issuer, subject)` on every request,
  and someone not there gets 403,
  so a removed user is refused on their next request.
  Every route answers JSON.
  `GET /v1/floor` is Floor's data plus `canOperate`,
  `claudeToken` (`createdAt`,
  `ageDays` and the banner) and `workerHeartbeat`.
  `GET /v1/phase0` is the Phase 0 runs and the readiness spend.
  `GET /v1/items/{id}` reads Postgres alone,
  with the run's `run_file` snapshots and `acceptance_criteria`,
  and carries `canOperate`.
  `GET /v1/blobs/…` keeps today's path pattern.
  `GET /v1/events` is a server-sent event stream only,
  ending each stream after five minutes.
  Since step 6c (PBI 286),
  `GET /v1/activity` answers `{events}`,
  the 100 newest events,
  newest first,
  from `activity` in `src/http/routes.ts`,
  the query today's `/activity` page uses.
  `activityLog` in `src/api/activity.ts` keeps only what the page shows:
  the ISO time,
  item,
  repo,
  title and kind,
  `from` and `to` for a transition,
  override or SOP move,
  `event` for a transition,
  and for a setting change its actor,
  setting,
  old and new values and reason.
  No other field of a payload reaches the response.
  `POST /v1/items/{id}/decisions` takes `{kind, text}` and runs `decide`,
  answering 403 when it's forbidden and 409 when it's ignored.
  `POST /v1/overrides` is for operators and `POST /v1/users` for owners,
  who name a user by an http or https issuer and a subject.
  Every route that names an item,
  in its path or as an override's `itemId`,
  answers an id that isn't a uuid with 404 "no such item",
  as it answers an unknown item,
  before it sends any query (PBI 461).
  An override with a kind that doesn't fit its scope or no reason is still 400 first.
  An override may be a factory WIP pin,
  kind `wip` with the limit as its value,
  which clears the pin before it.
  Nothing applies the pin yet.
  `POST /webhooks/github` is checked by its signature and never by a bearer token.
  Since step 6d (PBI 287) it calls `webhookIntake` in `src/api/webhook.ts`,
  which runs `handleWebhook` with `parseGitHubWebhook` and no `onComment`:
  401 for a missing,
  SHA-1-only or wrong signature with nothing written,
  400 for a signed delivery with no delivery id or no JSON,
  204 for a new delivery id with its `webhook_delivery` row,
  `webhook` event and,
  for a comment,
  one `comment_commands` outbox row per item with that issue number on any board,
  in one transaction,
  and 200 for a redelivery,
  which records nothing.
  A failed event write rolls everything back and answers 500,
  so GitHub's retry gets in.
  The worker,
  not the API,
  runs comment commands.
  `src/api/webhook.test.ts` covers it.
  Hono's `bodyLimit` caps a webhook body at 25 MiB (`MAX_WEBHOOK`) and a `/v1` JSON body at 1 MiB (`MAX_JSON`),
  as `src/main.ts` and `readJson` do today,
  and a bigger body gets 413 before it's read.
  A path whose raw form differs from its normalised form,
  or that holds `%2e`,
  `%2f` or `%5c`,
  gets 400.
  Since step 6b (PBI 285),
  so does a path that `decodeURI` would change or can't decode,
  because Hono decodes the path before it routes and `/%761/floor` would otherwise reach `/v1/floor`.
  `cleanPath(raw)` in `src/api/main.ts` makes that check on the raw path Node received,
  without the query string,
  before any route or bearer check.
  `src/api/auth.test.ts` and `src/api/main.test.ts` cover it.
  Nothing starts it under `aspire run` yet.
- Since step 7a of the control plane redesign (2026-11-07 design,
  §04,
  §08 and §12,
  PBI 288),
  `src/bff/main.ts` is the BFF's entry point,
  on Hono 4.13 through `@hono/node-server` 2.1.
  It reads its settings with `readSettings(env)` from `src/bff/settings.ts`,
  and exits 1 with a log line naming the setting when `BFF_SESSION_KEY`,
  `OIDC_ISSUER` or `OIDC_CLIENT_ID` is missing or malformed.
  It listens on `PORT`,
  or 7400 without it,
  which was 7403 until step 9a (PBI 281).
  Every database connection runs `set role factory_bff` before its first query,
  in pg-pool's `onConnect` hook through `rolePool(url)` in `src/bff/session.ts`.
  The pool waits for the switch before it hands the connection out,
  and when the switch fails it closes that connection and the query fails,
  so nothing runs as the login itself.
  `createPool(url, { onConnect })` in `src/store/db.ts` passes the hook to the local and the Azure pool.
  A callback whose discovery fails answers 502 and clears `factory_signin`.
  `createBff(config)` in `src/bff/app.ts` builds the routes.
  `GET /auth/login` sends the browser to the discovery document's `authorization_endpoint` with a PKCE S256 challenge,
  a state and a nonce,
  sealed into the `factory_signin` cookie:
  `HttpOnly`,
  `SameSite=Lax`,
  `Path=/auth`,
  ten minutes.
  `GET /auth/callback` checks the state,
  trades the code with the verifier,
  checks the ID token against the issuer's JWKS,
  and refuses with 401 an access token that isn't a JWT.
  It then writes the `session` row and sets `factory_session`:
  `HttpOnly`,
  `SameSite=Strict`,
  `Path=/`.
  `POST /auth/logout` needs the BFF's own `Origin`,
  deletes the row and clears the cookie.
  `GET /auth/session` answers `{ issuer, subject }` or 401.
  `src/bff/oidc.ts` holds discovery,
  PKCE,
  the code exchange and the checks on what comes back,
  on openid-client 6.8 with its non-repudiation checks on,
  so the ID token's signature is checked against the issuer's JWKS.
  It checks the access token only for being a JWT.
  `src/bff/session.ts` holds `SESSION_COOKIE`,
  the AES-256-GCM `sealRefreshToken` and `openRefreshToken`,
  which refuses text that isn't the exact base64url sealing wrote,
  and `pgSessions(pool)`.
  The `@db` scenarios in `features/pbi-288-bff-sign-in-sessions.feature` run the BFF as a child process against the test sign-in provider in `features/fixtures/pbi-288-provider.ts`.
- Since step 7b (2026-11-07 design,
  §04 and §05,
  PBI 289),
  `createBff` also guards and forwards the dashboard's calls.
  A middleware on `/bff/*` answers 403 to any method but `GET`,
  `HEAD` and `OPTIONS` whose `Origin` isn't the BFF's own.
  `/bff/v1/*` loads the session through `SessionStore.find`,
  which now answers its access token,
  the token's expiry and the sealed refresh token,
  and answers 401 without one.
  An access token that expires within 60 seconds (`REFRESH_WITHIN_MS`) is refreshed first through `refresh(provider, refreshToken)` in `src/bff/oidc.ts`,
  on openid-client's `refreshTokenGrant`,
  and `SessionStore.updateTokens` stores the new token and the new refresh token sealed again.
  Concurrent calls for one session share one refresh.
  A missing or refused refresh token answers 401,
  and a provider that doesn't answer gives 502.
  Since PBI 325,
  `save` in `createBff` keeps refreshed tokens in an in-memory map by cookie hash until `updateTokens` takes them.
  A failed save logs the session store's failure and answers 503 naming the session store,
  and the session's next call saves the kept tokens before it refreshes or forwards,
  so a provider that rotates refresh tokens never sees the replaced one again.
  A `find` that fails answers 503 naming the session store too.
  Logout drops the kept tokens.
  The `@db` scenarios in `features/pbi-325-failed-token-save-keeps-rotated-refresh-token.feature` fail the save with a trigger on `session`.
  The call then goes to `API_URL` + `/v1/*` with its query,
  method and body,
  `Authorization: Bearer` with the session's token,
  and only the browser's `Accept`,
  `Accept-Language`,
  `Content-Type` and `If-*` headers.
  The API's answer comes back as given,
  less hop-by-hop headers and `Set-Cookie`.
  `readSettings` reads `API_URL`,
  trims a trailing slash and refuses one that isn't an address.
  Without it,
  or when the API doesn't answer in 30 seconds,
  `/bff/v1/*` gives 502.
  The AppHost sets `API_URL` since step 9c (PBI 283),
  from the `api` resource's endpoint.
  The `@db` scenarios in `features/pbi-289-bff-guards-and-forwards.feature` forward to the stand-in API in `features/fixtures/pbi-289-api.ts`,
  and `src/bff/session.db.test.ts` checks `pgSessions` against Postgres.
- Since step 7c (2026-11-07 design,
  §03 and §05,
  PBI 290),
  `createBff` passes GitHub's webhooks and the live event stream through.
  `POST /webhooks/github` needs no session and no `Origin`,
  sits outside the `/bff/*` guard,
  and goes to `API_URL` + `/webhooks/github` with its body byte for byte and every header GitHub sent,
  less hop-by-hop headers,
  `Host`,
  `Content-Length`,
  `Cookie` and `Authorization`.
  The BFF adds no bearer token and doesn't check `X-Hub-Signature-256`,
  because only the API holds the webhook secret.
  A body over 25 MiB (`MAX_WEBHOOK`,
  the API's own cap) gets 413 before the BFF reads it,
  and never reaches the API.
  The API's status and body go back to GitHub,
  and an API that doesn't answer gives 502,
  so GitHub can redeliver.
  `/bff/v1/events` goes through `/bff/v1/*` like any call.
  The API has 30 seconds (`apiTimeoutMs` in `BffConfig`) to answer any call,
  and an ordinary answer has that long to arrive whole.
  An answer of `text/event-stream` streams to the browser for as long as the API keeps it open,
  and the browser leaving cancels the call to the API.
  The `@db` scenarios in `features/pbi-290-bff-webhooks-and-events.feature` use the same stand-in API,
  which can now hold a stream open.
- Since step 8a (2026-11-07 design,
  §04,
  §09 and §10,
  PBI 278),
  the SPA's shell lives in `web/`,
  a Vite 8 project with React 19,
  Tailwind 4 and shadcn/ui.
  `npm run build` runs `scripts/build-spa.ts`,
  which type-checks `web/` with `tsc -p web/tsconfig.json` and stops on a type error,
  naming the file,
  before Vite writes `web/dist`.
  CI already runs the build before the tests.
  `npm run typecheck` checks `web/` too,
  and `npm test` runs `web/src/**/*.test.ts`.
  `createBff` takes `spaDir`,
  which `src/bff/main.ts` sets to `web/dist`,
  and `serveSpa(dist)` in `src/bff/spa.ts` answers every GET no BFF route took.
  A built file comes back with its type,
  and the hashed files under `/assets/` are cached as immutable.
  A missing path with a file extension gets 404.
  Any other path gets `index.html`,
  so deep links open the SPA.
  Paths under `/auth` and `/bff` get 404,
  and a path with a `..` segment,
  a backslash or a NUL,
  or one outside `web/dist`,
  gets 404.
  Before a build the page answers 503.
  `web/src/shell.ts` holds `startShell(env)`,
  which runs in Node against stand-ins.
  It marks the root element `dark` while `(prefers-color-scheme: dark)` matches,
  following a live change.
  It reads `/bff/v1/floor` at start:
  a 401 sends the browser to `/auth/login`,
  and a 403 shows the no-access page with today's text.
  Its `call(path, init)` is the only way the SPA calls the BFF,
  refuses any address outside `/bff/v1/` and `/auth/`,
  and handles a 401 the same way.
  Only a 403 on a read shows the no-access page.
  `web/src/main.tsx` starts the shell with the browser's globals and renders `pageFor(shown, call)` from `web/src/page.tsx`:
  `NoAccess` for a no-access page,
  `App` otherwise. shadcn/ui's table,
  badge,
  button,
  input,
  textarea and alert components are kept in `web/src/components/ui`,
  configured by `web/components.json`,
  and themed by the CSS variables in `web/src/index.css`.
  `src/bff/spa.test.ts`,
  `src/bff/app.test.ts`,
  `web/src/shell.test.ts` and `web/src/page.test.ts` (which renders both pages to a string with `react-dom/server`,
  loaded through Vite's SSR loader) cover it,
  and `features/pbi-278-spa-shell.feature` checks the build,
  the served files and the source.
  Under `aspire run` the AppHost's run-mode `spa-build` resource runs `scripts/build-spa.ts` after the start checks' pull,
  and the BFF waits for it to exit with 0,
  so it serves a build of the checkout it runs beside.
  `aspire publish` runs the same script through the BFF's `withBuildScript('build')`,
  and the build needs the devDependencies.
- Since step 8b (2026-11-07 design,
  §04 and §05,
  PBI 279),
  the SPA has Floor at `/`,
  Run detail at `/runs/{id}`,
  Activity at `/activity` and the Phase 0 report at `/phase0`,
  in `web/src/pages/`,
  routed by `web/src/routes.ts`,
  which also names the addresses the pages link to,
  and drawn by `web/src/App.tsx`.
  An issue's GitHub address comes from `issueUrl` in `src/core/links.ts`,
  which today's dashboard uses too.
  They show what today's pages in `src/http/views.ts` show,
  in the same words,
  from one read each through `readFloor`,
  `readItem`,
  `readPhase0` and `readActivity` in `web/src/api.ts`.
  Their sentences are in `web/src/lines.ts`,
  and their submit handlers in `web/src/forms.ts`:
  an override goes to `/bff/v1/overrides` and a sign-off or answer to `/bff/v1/items/{id}/decisions`,
  a reason or an answer left empty or holding only spaces is refused and nothing is sent,
  an accepted form reads the page again,
  and if that read fails the page says the factory accepted it and asks for a reload before sending it again,
  and a refused one shows the API's error as a sentence.
  Run detail offers the Sign off form only when it has feature files up for sign-off.
  Until the cell API stores the run's criteria and files at the scenarios sha,
  it says the scenarios can't be shown here yet and sends the owner to today's dashboard to sign off.
  `GET /v1/items/{id}` answers the SPA's `ItemData`,
  filled by the dashboard's own `itemStanding`,
  `fixingCi`,
  `verdicts` and `criteriaWithScenarios` in `src/http/routes.ts` and the run's `run_file` snapshots,
  and `GET /v1/floor` sends its claim keys as an object.
  `web/src/lines.test.ts`,
  `web/src/forms.test.ts`,
  `web/src/routes.test.ts`,
  `web/src/page.test.ts`,
  `src/core/links.test.ts` and `src/api/main.test.ts` cover it,
  and `features/pbi-279-spa-floor-run-detail-phase0-activity.feature` renders each page with `react-dom/server` against a stubbed fetch.
  Today's dashboard keeps serving these pages on 7400 until step 9.
- Since PBI 326,
  Run detail's transcript link opens the attempt's transcript page at `/runs/{id}/transcripts/{stage}/{attempt}`
  (`transcriptPath` in `web/src/routes.ts`),
  drawn by `web/src/pages/Transcript.tsx` from one read,
  `readTranscript` in `web/src/api.ts`,
  which reads the item and then the stored transcript as text from `/bff/v1/blobs/{transcript_ref}`.
  `readConversation` in `src/core/transcript.ts` (which `web/src/transcript.ts` re-exports) reads the JSON Lines as the conversation, in the order it happened:
  each call's brief,
  each assistant turn as every message with its message id,
  with its thinking labelled as thinking,
  its text and its tool calls,
  each call showing its tool's name and its main field as the short form of its input,
  and followed by the result with its `tool_use_id`,
  marked when it's an error.
  A subagent task's `task_started` and `task_notification` show as its start and finish with its `subagent_type`,
  and a task that isn't a subagent's, such as a background shell's, doesn't show,
  and each call's final result shows how it ended,
  its cost and its tokens as Run detail formats them.
  A line that isn't a JSON object shows as itself,
  and no other message shows.
  A text longer than 10 lines or 1,000 characters shows its head and a `<details>` that opens to the rest (`clip`).
  Everything from the transcript is drawn as React text,
  never as HTML.
  An attempt still running (`runningAttempt`, which Run detail's Stages table uses too) shows what the cell has uploaded so far and says it's still running,
  leaving out a last line cut short by an upload in flight,
  and an attempt left without an end that isn't running says it stopped before it finished.
  The page links the raw JSON Lines file.
  `web/src/transcript.test.ts`,
  `web/src/routes.test.ts` and `src/agent/run.test.ts` cover it,
  and `features/pbi-326-transcript-as-conversation.feature` renders the page with `react-dom/server`.
  The 7400 dashboard's Run detail, which serves until step 9,
  links each transcript to its own page at `/transcripts/{run}/{stage}-{attempt}`
  (`transcriptPath` and `transcriptPage` in `src/http/views.ts`, `TRANSCRIPT_PAGE` in `src/http/routes.ts`),
  which reads the same blob through `readConversation`,
  draws it the same way with every value through `escapeHtml`,
  and links the raw file at `/blobs/{transcript_ref}`.
  `src/http/routes.test.ts` covers it.
- Since step 8c (2026-11-07 design,
  §05 and §07,
  PBI 280),
  the SPA's Floor is live.
  `startLiveFloor` in `web/src/live.ts`,
  which `FloorPage` in `web/src/App.tsx` starts once Floor has drawn,
  follows `GET /bff/v1/events` through the shell's `call`
  and reads the floor again once a burst of events has settled,
  250 ms after the last event and at most a second after the first.
  When a stream ends it reads `/auth/session`,
  so a session that ended goes to sign-in at once,
  then opens a new stream a second later,
  doubling the wait up to 15 seconds after each failed attempt or short-lived stream,
  and reads the floor again once the new stream is open.
  It also reads the floor every 30 seconds with no event.
  While the Controls' Reason field has focus or holds text it reads nothing,
  and it catches up once the field is empty and has lost focus.
  Once the factory accepts the Controls form,
  the page draws the form afresh with the field empty and tells Floor so (`emptiedOnAccept` in `web/src/live.ts`),
  since the reason has been sent.
  Leaving Floor stops it.
  The BFF (`src/bff/app.ts`) lifts its 30-second limit from a forwarded call once the API answers `text/event-stream`.
  `GET /v1/floor` carries `outboxSetAside`,
  the count of outbox rows with `failed_at` set,
  and Floor shows "Outbox rows set aside: N" beside when the worker last ticked,
  with a "Scheduler not ticking" banner from `schedulerBanner` in `web/src/lines.ts`
  when the heartbeat is more than a minute old or missing.
  `web/src/live.test.ts`,
  `web/src/lines.test.ts`,
  `src/bff/app.test.ts` and `src/api/main.test.ts` cover it,
  and `features/pbi-280-live-floor-events-heartbeat-outbox.feature` drives Floor on a fake clock against a stubbed event stream.
- Since step 9c (2026-11-07 design,
  §11 and §12,
  PBI 283),
  no step definition imports,
  loads or starts `src/http/routes.ts`,
  `src/http/views.ts` or `src/main.ts`,
  or reads the dev token.
  `features/pbi-19-dashboard.feature` and `features/pbi-89-dashboard-wiring.feature` sign people in through OIDC.
  `startDashboard` in `features/steps/pbi-19.steps.ts` runs the test sign-in provider from `features/fixtures/pbi-288-provider.ts`,
  the API from `apiApp` checking that provider's JWTs,
  the cell API beside it on one front server,
  and the BFF from `createBff` in front,
  all in the test's process.
  A scenario's browser starts at the BFF's `/auth/login`,
  signs in at the provider and comes back with the session cookie,
  and the shell in `web/src/shell.ts` then reads `/bff/v1/floor` as the SPA does.
  `features/support/sign-ins.ts` records each sign-in for PBI 283's scenarios.
  The other step files that drove today's dashboard call `apiApp` in process with `testBearer` from `features/support/split-services.ts`,
  which reads the bearer token as the person's name,
  and render the SPA's own pages from what the API answers with `renderPage`.
  PBI 6's steps wait for the `bff`,
  `api`,
  `cell-api` and `worker` resources and send the probes to `cell-api`.
  The README's "Sign in" section sends the owner to the dashboard,
  which sends them to Keycloak's `factory` realm as `owner`.
  The run's snapshot holds the issue's body in `run.issue_body` (migration 023),
  so `GET /v1/items/{id}` carries PBI 146's Scope while the item waits for sign-off,
  and a locked file the snapshot lacks shows as "(missing at this commit)".
  The API refuses to start with `CELL_CONTROL_URL` set and no `PORT`,
  as today's control plane did,
  so PBI 222's start without `PORT` runs the API.
  The API and the SPA now serve PBI 365's feature-change decision and PBI 395's rule-change approval:
  `GET /v1/items/{id}` carries `ruleChanges`,
  `canDecideFeatureChange` and `featureChangeDecision`,
  `POST /v1/items/{id}/rule-approval` and `POST /v1/items/{id}/feature-change` take the decisions,
  and Run detail in `web/src/pages/RunDetail.tsx` shows the Rule changes section and both forms,
  which `web/src/forms.ts` sends,
  so those steps drive the API.
  The API and the SPA now serve PBI 175's Configuration page too:
  `GET /v1/configuration` lists the runtime and env-backed settings with `canOperate`,
  `POST /v1/configuration` takes an operator's `{ setting, value, reason }` by `src/http/configuration.ts`'s rules and logs it as today's page does,
  and `web/src/pages/Configuration.tsx` draws the page at `/configuration`,
  which Floor links to,
  so PBI 175's steps and those that share them drive the API.
  The API and the SPA now take PBI 439's acceptance of a proposed rewrite too.
  `GET /v1/items/{id}` gives the rewrite its `id` and `canAccept`,
  true for the owner only when the API has `rewrites`.
  `POST /v1/items/{id}/rewrite-acceptance` takes `{ rewrite }` and needs owner.
  It answers 200,
  400 with no proposal named,
  404 for an unknown one,
  409 for one withdrawn or accepted already,
  and 503 without `rewrites`.
  `acceptProposedRewrite` in `src/control/rewrite-acceptance.ts` does the work for the API and today's dashboard alike,
  reading the issue's body through `rewrites.readBody`.
  The API's `main()` builds `rewrites` from the first board's adapter and `splitBoard.editBody`,
  with a `recheck` that does nothing,
  since the `rewrite_accepted` event wakes the worker.
  Run detail's Proposed rewrite section has the form labelled "Rewrite acceptance" with the Accept rewrite button,
  which `submitRewriteAcceptance` in `web/src/forms.ts` sends,
  so PBI 439's steps, on PBI 395's harness, and PBI 444's drive the API.
  `aspire-apphost/apphost.mts` starts `src/api/main.ts` as the `api` resource on 7402,
  floating under `FACTORY_FLOAT_PORTS=1`,
  after migrate exits and,
  under `aspire run`,
  after Keycloak is up.
  It hands the BFF that endpoint as `API_URL`,
  and the BFF waits for the API.
  The API reads `GITHUB_APP_ID` and `GITHUB_APP_KEY` or `GITHUB_APP_KEY_FILE`,
  and builds the GitHub App's repo host as the cell API and the worker do,
  so Run detail's Approve of a feature change request commits its files (PBI 365).
  With no repo configured,
  a call that needs the repo host fails naming that.
  The `@local` scenarios of PBI 6 and PBI 89 run against these resources,
  and the owner records their run on the PR.
- Since step 9a (2026-11-07 design,
  §05,
  §10,
  §11 and §12,
  PBI 281),
  the BFF answers on 7400,
  the factory's address,
  and `aspire-apphost/apphost.mts` starts no `control` resource and names no port 7403.
  `BFF_PORT` in `src/bff/settings.ts` is 7400.
  GitHub's `POST /webhooks/github` reaches the BFF on 7400,
  which passes each delivery's bytes and headers to the API untouched,
  with no session and no `Origin` needed,
  so the API's signature check and de-duplication by delivery id decide as before.
  Sign-in goes through Keycloak at `http://localhost:7400/auth/login`,
  with the callback on 7400.
  `src/main.ts`,
  `src/http/routes.ts`,
  `src/http/views.ts`,
  their tests,
  the dev token and `/dev-login` are gone,
  and `package.json` has no `start:control`.
  `githubSources`,
  `missing`,
  `sop` and `blobReader` moved to `src/sources.ts`,
  which the API,
  the cell API and the worker import.
  The API's reads moved to `src/api/reads.ts`,
  and the shapes they answer in to `src/api/shapes.ts`.
  `src/http/auth.ts` keeps only `Role` and `requireRole`.
  `serveSpa` in `src/bff/spa.ts` sends the SPA's page only for an address `routeOf` in `web/src/routes.ts` knows,
  and answers 404 for any other address,
  so the old sign-in link signs nobody in.
  `appHostResources()` in `src/apphost/start.ts` lists `api` and `cell-api` where it listed `control`.
  The `Dockerfile`'s command is the migrate job.
  The README tells the owner to open `http://localhost:7400` and sign in with Keycloak.
  The dev owner and the `provider` column stayed until step 9 (PBI 282) removed them.
  `features/pbi-281-bff-cut-over.feature` covers it.
- Modify:
  `Dockerfile`,
  which also copies `src/` for `migrate-cli.ts`,
  `db/` into `/app/db` for the migrate job's SQL files,
  `policy/` into `/app/policy` for the readiness gate's defaults,
  and `config/` into `/app/config` for the migrate job's sources file.
  Without `db/`,
  `migrate()` can't find `db/migrations` and the first Azure migration fails.

**Interfaces:**
- Consumes:
  the store,
  `setOverride`,
  `activeOverrides`,
  `ensureEgress`,
  `handleWebhook`,
  the cell API and `pollOnce`.
- **Split.**
  PBI 15 builds the parts that don't need Task 13:
  sign-in,
  the no-access page,
  Floor,
  Run detail,
  sign-off and answers from both channels,
  `POST /users`,
  `GET /events` and the token banner.
  The parts that consume Task 13 wait for it:
  `POST /overrides`,
  the Re-queue button,
  Floor's override badge through `activeOverrides`,
  and `main.ts` with the dev identity guard,
  the dev login link,
  `ensureEgress` and the `tick` and `pollOnce` timers.
  The AppHost and Dockerfile changes,
  `scripts/seed-owner.ts`,
  `GET /phase0`,
  Run detail's red and green verdicts from the stored reports,
  its transcript links,
  which need a route that serves blobs,
  and Floor's last agent message wait with them.
  Until then Run detail shows the transcript's blob path.
  Until then Floor reads the `override` table directly for its badge.
  PBI 15b (#89) builds the deferred parts.
- Produces:
  - `identify(path, headers): { provider: "google" | "microsoft" | "dev"; subject: string; tenantId: string | null } | null`.
    It returns null on any route under `/webhooks` or `/internal` in both modes.
    - **In Azure** it reads the `x-ms-client-principal-idp` and `x-ms-client-principal-id` headers.
      Task 19 Step 5 records them on live sign-ins,
      and Task 20 fixes `identify` if the live names differ.
    - **Locally** no sign-in sits in front of the app,
      and cells reach the same port through `host.docker.internal`.
      So at each start `main.ts` makes a random 32-byte dev token and logs the link `http://localhost:7400/dev-login?token=<token>`,
      which the Aspire dashboard's console shows.
      `GET /dev-login` with that token sets a `factory_dev` cookie,
      `HttpOnly` and `SameSite=Strict`.
      `identify` returns `{ provider: "dev", subject: FACTORY_DEV_LOGIN }` only for a request carrying that cookie.
      Local mode never reads principal headers.
  - **Origin check.**
    Every dashboard POST must carry an `Origin` header equal to the dashboard's own origin,
    or it gets 403,
    in both modes.
    Built-in auth and the dev token both ride on cookies,
    so this is what stops a cross-site form post from any page the owner has open.
    Locally the dashboard's origin is `DASHBOARD_ORIGIN`,
    which the AppHost sets to the control endpoint's proxied address,
    `http://localhost:7400`.
    `PORT` is the port behind Aspire's proxy,
    so an origin built from it would refuse every POST the browser sends.
    Without `DASHBOARD_ORIGIN`,
    `dashboardOrigin` in `src/main.ts` falls back to `PORT`,
    then to `CELL_CONTROL_URL`'s port.
  - **Dev identity guard.**
    `main.ts` refuses to start in three cases:
    `FACTORY_DEV_LOGIN` is set and `FACTORY_ENV` isn't `local`;
    `FACTORY_ENV` is `local` and `FACTORY_DEV_LOGIN` is empty;
    or either is set while `CONTAINER_APP_NAME` is set.
    Azure Container Apps adds `CONTAINER_APP_NAME` to every container app ([Microsoft Learn](https://learn.microsoft.com/en-us/azure/container-apps/environment-variables)),
    so that's a signal the deploy itself gives,
    beside the AppHost setting both only in run mode and the Bicep setting neither.
  - `requireRole(user, role: "viewer" | "operator" | "owner")`
  - These routes:
    - `GET /` is Floor.
      While any NeedsInput item's open question carries a `base_failure`,
      Floor shows a notice,
      `id="base-fails"`,
      saying the base fails in cells,
      with each such item,
      its base commit and its failing tests (PBI 215).
      Once the last of those questions is answered or closed,
      the notice goes.
      While any `main_break` stands,
      Floor shows a notice,
      `id="main-red"`,
      saying main is red and naming,
      for each break,
      the commit that broke it,
      the PR and item it came from,
      and its bug item,
      or that the bug item is being filed.
      Once the bug item is Failed,
      the notice says main stays red until the bug item is re-queued or someone fixes it.
      It goes once CI on a later main commit passes (PBI 255).
    - An InProgress item whose open run's newest attempt is a Green attempt with a `ci_failure` shows as fixing CI in Floor's Stage cell,
      with each failed check linked to its run and the commit,
      instead of `green`.
      Run detail shows a `id="fixing-ci"` section with the commit and each failed check,
      its URL and its failing tests (PBI 292).
      An item waiting on the base question never has one,
      since a CI failure the base shares never goes to Green.
    - `GET /items/:id` is Run detail.
    - PBI 369:
      Floor lists under "Waiting on you" each item `failedOnMain` returns (PBI 430),
      every Failed item whose last move to Failed was `dod_failed`,
      with "Failed on main",
      then "last re-checked at" and the time of its newest `recheck` event since it failed,
      in the viewer's `tz` zone,
      or "not yet re-checked".
      Run detail shows the same for such an item in `<p id="recheck">`,
      as "Last re-checked at" and the time,
      or that it "hasn't been re-checked yet".
    - `GET /events` is SSE fed by `LISTEN factory_events`.
    - `POST /items/:id/signoff` takes `{ decision: "approve" | "changes", note }` and needs `product_owner`.
    - `POST /items/:id/answer` takes `{ answer }` and needs operator or product owner.
    - `POST /items/:id/rule-approval` takes `{ ruleChangesHash }` and needs owner (PBI 395).
      The page's form carries the `ruleChangesHash` of the rule changes it showed in a hidden field.
      `approveRuleChange` in `src/store/rule-changes.ts` approves only an item that `waitsForApproval`,
      and only when that hash is the hash of the item's stored rule changes,
      logging `rule_change_approved` with `rulesHash` and `changes` at the dashboard's `now`,
      and moving the item through `rule_change_approved` in the same transaction.
      It answers 303 to the item page,
      403 to anyone but an owner,
      409 for an item that doesn't wait,
      and 409 when the rule changes changed since the page was shown,
      logging nothing,
      so the owner reloads the page and reviews them again.
      Run detail's `<h2>Rule changes</h2>` shows each entry as a `data-rule` element,
      its Before and After in `<blockquote data-side="before">` and `data-side="after"`,
      each changed word of `wordDiff` in a `<mark>`,
      with the form for the owner while the item waits.
    - `POST /items/:id/rewrite-acceptance` takes `{ rewrite }`,
      the id of the proposal the page showed,
      and needs owner (PBI 439).
      `acceptRewrite` in `src/store/rewrites.ts` locks the proposal and the item and accepts it only while it stands,
      the item is NotReady,
      and the issue's body still reads as it did when it was proposed,
      or already reads the proposed body, from an earlier acceptance whose edit landed and whose transaction didn't commit,
      which it then accepts without editing again.
      If the body changed otherwise, it withdraws the proposal.
      The poller withdraws no proposal whose body the issue reads, and `rewriteAsked` reads such a text as asked already,
      so the coding model is never asked to rewrite the factory's own proposed text.
      A proposed body whose `## Changes the factory's rules` section differs from the current body's logs `rule_change_approved` too,
      by the owner at the dashboard's `now`,
      with `rulesHash` and `changes` as the section reads.
      `DashboardDeps.rewrites.editBody` writes the body over the issue in the same transaction,
      so a failed edit accepts nothing.
      The `rewrite_accepted` event, naming the owner's login, gets a `rewrite_accepted` outbox row in that transaction,
      from which the worker posts `acceptedComment` under `rewrite-accepted:<id>`,
      retrying it with backoff as it does a decision's announcement.
      Then `rewrites.recheck` runs.
      It answers 303 to the item page,
      403 to anyone but an owner,
      409 with a reason for a proposal that was withdrawn or accepted,
      and 503 when the dashboard has no `rewrites`.
      The control plane's `editBody` is the first board's `splitBoard.editBody`.
      Its `recheck` does nothing,
      since the `rewrite_accepted` event wakes the worker.
      `onRewriteAccepted` in `src/worker/rechecks.ts` opens a `pg.Client` with the pool's settings,
      outside the pool as the lock connection is,
      runs `LISTEN factory_events`,
      and calls back on each notification whose payload's `kind` is `rewrite_accepted`.
      The callback runs `recheckAccepted` at once,
      which reads `rechecksOwed` and runs each such board's poll,
      then `markRechecked` in a `finally`,
      so an owed recheck is marked done even when its poll fails.
      A failed poll is logged,
      and the board's regular poll checks the item again,
      so a failing board isn't polled on every tick.
      The worker's "rechecking accepted rewrites" loop runs `recheckAccepted` on the tick interval too,
      for a notification that was missed,
      and rechecks from either run one at a time.
      A listener that can't connect, or whose connection drops, logs it and leaves the rechecks to the tick.
      The worker's stop closes the listener's connection and waits for a recheck in flight.
      Run detail's `<h2>Proposed rewrite</h2>` shows the current body and the proposed one side by side, in `<pre data-side="current">` and `data-side="proposed"`,
      each changed word of `bodyDiff` in a `<mark>`:
      lines are matched first,
      and a run of changed lines is matched word by word only when both sides have as many lines.
      The owner alone gets the form with the Accept rewrite button.
    - `POST /overrides` needs operator.
    - `POST /users` needs owner.
    - `GET /activity` is the activity log (PBI 105),
      which any signed-in user can read,
      and Floor links to it.
      It lists the 100 newest events,
      newest first,
      by `at`.
      Each row shows the time in UTC,
      the item's external id and title,
      and the event's kind.
      A `transition` or `override` row also shows its payload's `from` and `to`,
      and a transition shows its `event`.
      A `setting` row shows who made the change and its payload's `setting`,
      `from` and `to` (PBI 175),
      and its `reason` (PBI 176),
      escaped as text.
      Its `actor_id` holds the user's id,
      so the query left-joins `"user"` on `e.kind = 'setting' and u.id::text = e.actor_id` and shows `coalesce(u.github_login, e.actor_id)`.
      No other payload field reaches the page,
      so an override's reason,
      a decision's text and a readiness detail stay off it.
      `006_event_at.sql` indexes `event (at desc, id desc)` for it.
    - `GET /configuration` is the Configuration page (PBI 175),
      which any signed-in user can read,
      and Floor links to it.
      `src/http/configuration.ts` holds its settings.
      Under `<h2>Runtime settings</h2>` it lists `RUNTIME_SETTINGS`,
      the `wip_policy` row as it is now.
      The scheduler reads the current WIP and the review capacity on its next tick,
      and a cell reads the usage reserve.
      Two settings carry a note saying they do less than the heading says,
      besides the effort's note (PBI 319):
      the WIP minimum and maximum say "Only bounds the current WIP for now.",
      since nothing else reads them yet beyond `checkChange` keeping the current WIP inside them,
      and the daily budget says "Stored,
      but not enforced yet.",
      since nothing reads it,
      so setting it caps no spend.
      Under `<h2>Env-backed settings</h2>` it lists `ENV_SETTINGS`,
      an allowlist of non-secret env names,
      from the copy of the env `dashboardRoutes` takes at start,
      each marked "Needs a restart".
      An unset value shows "not set".
      `POST /configuration` takes `{ setting, value, reason }` and needs operator,
      or it answers 403 with "Only an operator can change the factory's settings."
      `changeSetting` locks the policy row,
      checks the value with `checkChange` and writes it in one transaction,
      with one `setting` event per column it moved,
      carrying the user's id as `actor_id`,
      as every other human event does,
      and `{ setting, from, to, reason }` as its payload.
      `checkChange` checks the value first,
      so a value that breaks a rule is turned down with that rule,
      then needs a reason that isn't only spaces,
      or it answers 400 with "Give a reason for the change.",
      and it stores the reason trimmed (PBI 176).
      The usage reserve may be anything from 0 to 1,
      both ends included.
      The effort (PBI 319) is `wip_policy.effort`,
      which `021_effort.sql` adds as `not null default 'medium'`.
      It takes one of `low`,
      `medium`,
      `high`,
      `xhigh` or `max` as written,
      and anything else,
      an empty value included,
      answers 400 with "Effort must be one of low, medium, high, xhigh or max.",
      so it can't be cleared.
      Its note says it applies to cells that start after the change,
      and to the next readiness or split call.
      The same migration adds a nullable `effort` to `stage_run` and `readiness_check`,
      null on rows from before it.
      Run detail shows each model as `<model> (<effort>)` with `withEffort`,
      in its Stages table and its Readiness checks table,
      the SSR page and the SPA alike,
      and a null effort as `(medium)`,
      the default those rows ran at.
      A stage attempt with a null model shows "model not recorded" in its Model cell,
      in the SSR page and the SPA alike, in place of a blank cell.
      The coding model (#1404) is `wip_policy.coding_model`,
      which `039_coding_model.sql` adds as a nullable column,
      listed as `coding_model` right after the effort.
      `src/store/coding-model.ts` holds `currentCodingModel`,
      `isModelId` and `withCodingModel`.
      `GET /v1/configuration` shows the model in use with `codingModelShown`:
      the one set,
      or `ApiDeps.sop`'s `models.coding` while it's null,
      marked `fromSop`,
      and the SPA then adds "· from the SOP" to its value.
      `checkChange` takes a model ID,
      `claude-` and then only lowercase letters, digits and hyphens,
      and turns anything else down with `MODEL_ID_RULE`.
      An empty value clears a set one,
      and with none set it's turned down with "There's no coding model set to clear.".
      Its `setting` event names the models in use before and after,
      the SOP's for a null,
      and a clear adds `cleared: true`,
      which Activity shows as "octo cleared coding model from claude-opus-5-6, back to claude-opus-5-5 because …".
      The cell API's `/context` carries `codingModel`,
      read as the cell starts and null while none is set,
      and the engine runs on `withCodingModel(sop, ctx.codingModel)`,
      so every call and stage report of the cell names it until it ends.
      `SplitDeps.codingModel` reads it before each split or rewrite call (`codingModelOf`),
      and `runDueRetros` and the retro filing's writer and coverage check read it before each call,
      each falling back to the SOP's `models.coding`.
      The readiness judge keeps `models.triage`.
      The activity log shows that event under the user's GitHub login,
      as "octo changed review capacity from 3 to 5 because Two more reviewers are in.".
      A change that's taken answers 303 to `/configuration?changed=<key>`.
      One that breaks a rule,
      or names the WIP mode,
      an env name or an unknown key,
      answers 400 with the page and the reason.
      The usage pause is `clearable` in `RUNTIME_SETTINGS` (PBI 178):
      `checkChange` takes it only with an empty value and only while a usage pause is active,
      writing null,
      and otherwise answers 400 with "The usage pause can only be cleared." or "There's no usage pause to clear.".
      A pause is active only while `usage_paused_until` is after now,
      as the scheduler reads it (`pauseActive`,
      using the routes' clock):
      nothing sets the column back to null when a pause runs out,
      so a time at or before now counts as no pause,
      and a clear of it is turned down with "There's no usage pause to clear.".
      Its reason is needed as for any other change.
      While a usage pause is active,
      an operator's page has a Clear button in its row,
      in a form that sends `setting=usage_pause`,
      an empty `value` and a `reason`.
      With no usage pause,
      or one whose time has passed,
      the row has none.
      The scheduler reads `usage_paused_until` on every tick,
      so a clear lets the next tick start work.
    - `GET /phase0` is the exit report,
      which any signed-in user can read.
      It measures spec §13's Phase 0 exit:
      10 factory PRs merged,
      each approved by a person,
      the cost per item,
      and the owner's verdict on the shadow tiers.
      It lists every run with a `merge_sha`,
      oldest merge first.
      Each row shows the item,
      the PR link,
      the merge date,
      the run's cost and the run's shadow tier with its reasons.
      The merge date is the time of the item's first `merged` transition after the run started.
      The cost is the sum of `stage_run.cost_usd` over that run's own stage runs,
      so an item that merged twice shows as two rows with separate costs.
      Above the list it shows the number of merged PRs,
      their total cost,
      and the mean,
      which is the total divided by that number.
      Beside them it shows stage spend,
      which is that total,
      and readiness spend,
      which is the sum of `readiness_check.cost_usd` over every item to four places,
      so items the gate turned away and failed judge calls count too (PBI 132).
      It reads only the database it runs against,
      so the runbook adds the local and Azure counts and totals,
      then divides for the mean.
  - `scripts/seed-owner.ts` takes dash-free words `provider=<p>`,
    `subject=<id>`,
    `email=<e>` and `github-login=<login>`,
    plus an optional bare `product-owner`,
    and inserts the first owner.
    `provider` is `google`,
    `microsoft` or `dev`.
    Step 5 of the control plane redesign (2026-11-07 design,
    §08) adds `issuer=<url>` in place of `provider=`,
    an http or https URL such as a Keycloak realm,
    so an owner known by an issuer and subject can be seeded before anyone signs in (PBI 170).
    Each issuer has its own subjects,
    and seeding a subject the issuer already knows promotes that user.
    It exits 1 on any other word,
    on an issuer that isn't a URL,
    on both `provider=` and `issuer=`,
    or on neither,
    naming both.
    It runs only through `migrate-cli.ts`.
    Locally the Keycloak owner seeds itself (Task 4),
    so `seed-owner` is for Azure's migrate job and for adding a second local user.
    Since step 9 (PBI 282) it takes only `issuer=`,
    and refuses `provider=` as a word it doesn't know,
    naming `issuer=`.
    Its `replaces=<provider>:<subject>` word moves a user seeded before step 9 onto the issuer and subject in place,
    and works only until migration 025 runs.
  - `decide(c, d: { itemId: string; userId: string; kind: "approve" | "changes" | "answer"; text: string; via: "dashboard" | "comment" }): Promise<"applied" | "ignored" | "forbidden">`.
    The routes and the webhook's `comment` events both call it,
    so the two channels can't drift.
    It records `d.kind` in `question.decision` and `d.text` in `question.answer`,
    which is what Task 12's `/context` hands the cell as `decision`.
    - **Roles.**
      `decide` owns the role rules.
      `approve` and `changes` need `product_owner`,
      and `answer` needs operator or product owner.
      The routes only check that the user is signed in and allowlisted.
    - **Effects.**
      It answers the open question and applies Run contract 1.
      On approve it copies `scenarios_sha` into `features_lock_sha`.
      On an Abandoned item it revives the item through `requeued`.
  - `parseCommand(body: string): { kind: "approve" | "changes" | "answer"; text: string } | null`,
    which reads only a leading `/approve`,
    `/changes` or `/answer`.
  - **As built in PBI 15.**
    - `createAuth(cfg: { mode: "local" | "azure"; devLogin?: string })` returns `identify`,
      this start's `devToken` and `devLoginCookie(token)`,
      the `Set-Cookie` value for `GET /dev-login`.
      `devIdentityProblem(env)` returns why the dev identity guard refuses to start,
      for `main.ts` to call.
    - `decide` leaves an approved SignOff item in SignOff with its question answered,
      since `claimNext` takes it from there (Run contract 3).
      Only an Abandoned item moves,
      through `requeued`.
      The dashboard runs `decide` in its own transaction and nothing else (PBI 219).
      The worker announces each applied decision on the PBI from its outbox row,
      so it's announced once.
      `applyComment(deps, { externalId, login, body, commentId })` maps the login to a user and runs `decide` in its own transaction,
      and a refused command gets one reply keyed on the comment id.
      The worker passes the webhook event's time as `postedAt`,
      which `decide` takes as `askedBy`:
      when the open question was asked after that time,
      as when a retried row runs after the item was asked again,
      the command is ignored,
      since its author never saw that question (PBI 219).
    - **As built in PBI 525.**
      `decide` takes an optional `answer`,
      which `question.answer` records in place of `d.text`,
      and an optional `answeredAt`,
      which `question.answered_at` records in place of the time it's applied.
      For `/approve` and `/changes`, `applyComment` passes the comment's whole body as `answer`,
      word for word,
      and its `postedAt`,
      which the GitHub adapter reads from the comment's `created_at`,
      as `answeredAt`.
      An `/answer` still records its text alone.
      The decision event and its announcement keep the note alone,
      and `decisionOf` strips the command from a sign-off answer,
      so `/context` hands the cell the note as before.
      A comment whose body is empty or only whitespace,
      on an item with an open question,
      is `ignored` and logged through `console.error`,
      naming the item by id and issue number and the question,
      and the question stays open.
      `workOutbox` takes an optional `schedulePass`.
      When a comment's `/approve` applied in its rows,
      it runs that pass once,
      after every row is done and committed,
      and logs a pass that fails.
      The worker hands it a scheduler tick that runs one at a time with the periodic tick,
      so a free cell claims the item for Red at once.
    - While the item waits in FeatureChangeRequest,
      `/approve` and `/changes` go through `decideFeatureChange(deps, d)` instead of `decide` (PBI 365).
      Only a product owner's applies,
      and anyone else's gets one reply saying only a product owner can approve or turn down the request.
      It locks the item's row,
      so the same command handled twice applies once.
      Approve commits each file's proposed version to the run's branch with `RepoHost.commitFiles`,
      in one commit on top of the branch's head,
      and moves `features_lock_sha` to it.
      When every file already reads the same at the head, `commitFiles` adds no commit and answers the head,
      the GitHub adapter when the new tree is the head's and the fake when each file reads the same at the head or below it,
      so a decision handled again after its transaction rolled back leaves one approval commit (PBI 412).
      Changes keeps the lock,
      and sets `retry_carry` on the run's last attempt,
      other than a merge pass,
      to `{ tried: 0, findings: [turnedDownFinding(note)] }`,
      so `/context` hands the note to the stage that asked as its `retry`.
      Either way the item moves through `feature_change_decided` to Queued,
      and `next_stage` is left as it was:
      the stage that asked,
      or for a request pr-review's addresser raised,
      the open-pr or address stage the run was at while pr-review ran.
      The next claim's pr-review then gives the note to its addresser's brief under "Your last attempt failed".
      and a `decision` event with `about: "feature_change"` writes its announcement outbox row.
      A command posted before the request was asked is ignored.
      Run detail gives a product owner Approve the change and Ask for changes,
      with a note box,
      after the request's files,
      posting to `POST /items/:id/feature-change`,
      which answers 403 to anyone else.
      Once no request is open,
      the page says who approved or turned down the last one and when.
    - `handleWebhook` writes one comment command outbox row per item a new `comment` event names,
      and the worker runs `applyComment` from each (PBI 219).
    - `nextUp(c, limit, filter)` in `src/store/items.ts` returns the items `claimNext` would pick,
      in order,
      from the same query,
      without locking them.
      Floor passes `only` with the PR work when the open factory PRs are at `review_capacity`,
      the same brake `tick` applies (PBI 711),
      so "Production Line" never lists a fresh item the scheduler wouldn't start among the claimable ones.
    - `dashboardRoutes(deps)` is one handler for every dashboard route,
      and leaves `/webhooks`,
      `/internal` and `/probe` to the other handlers.
      It checks those prefixes,
      and signs people in,
      on the raw path.
      A path whose dot segments or encoded slashes or dots normalise to something else gets 400,
      so a request can't pass a proxy as a webhook and land on a dashboard route (Review Focus 4).
    - Every open `/events` stream shares one `LISTEN factory_events` client,
      so open tabs hold one pool connection,
      and `close()` releases it.
      If that connection drops,
      the client is discarded and the open streams end,
      so each browser reconnects and LISTENs again,
      and the process never crashes on the dropped connection.
      Floor reloads itself a second after the last event.
    - `decide` revives an Abandoned item only when it got there through `timed_out`.
      A withdrawn item stays gone,
      and Run detail shows it no form.
    - The `comment` webhook event carries the repo,
      and `applyComment` ignores a comment that isn't on the item's own repo,
      since the same issue number exists in every installed repo.
      The worker runs it from the outbox row,
      so it never holds up the 204.
    - Migration `004` makes `github_login` unique whatever its case,
      so a comment maps to at most one user,
      and `POST /users` answers 400 for a login another user holds.
    - Run detail shows the signed-off feature files at `features_lock_sha`.
    - **Issue numbers (PBI 131).**
      Floor's lists,
      the Run detail heading,
      the Phase 0 report and Activity show each item's external id as `#N` before its title.
      `issueRef` in `views.ts` renders it.
      `issueRepos(pool, itemIds)` in `src/store/issues.ts` finds each item's GitHub repo.
      That's the repo of the item's newest run with a `repo_id`,
      or else `item.repo`,
      which intake stores from the issue (PBI 137).
      The board's `repo_map` never decides,
      since one board can hold issues from several repos.
      `#N` links to `https://github.com/<owner>/<repo>/issues/<N>` only when that repo is on GitHub and N is all digits.
      Otherwise it's plain text,
      never a link to a guessed repo.
      The title stays a separate link to Run detail.
    - **Feature change requests (PBI 366).**
      `floor` lists each FeatureChangeRequest item under "Waiting on you" with `feature_change: true`,
      waiting since its move there,
      and counts it in the waiting count.
      Its row, and Run detail's state line while it has an open request,
      say it waits on the Product Owner's decision,
      with a "Feature change request" link to `#feature-change-request`,
      the id of Run detail's Feature change request section.
      The SPA does the same,
      and `/v1/items/{id}` carries the request as `featureChange` for its section.
    - **PR links (PBI 145).**
      An InReview item shows `PR #N` as its own link under "Waiting on you",
      and after the state on Run detail's state line.
      `prLink` in `views.ts` renders it from the open run's `pr_number` and `pr_url`,
      the run with `ended_at` null.
      With no open run,
      no `pr_url` or no `pr_number`,
      it renders nothing,
      and an ended run's PR never stands in.

- [ ] **Step 1:
  Write failing tests:**
  - **Review Focus 4.**
    - `identify` returns null for any request to `/webhooks/github` or `/internal/cells/x`,
      even with every principal header set.
    - A dashboard request whose subject isn't in `user` gets 403 and the page "You don't have access to this factory.
      Ask an owner to add you."
    - **Guard.**
      `main.ts` exits non-zero at startup with `FACTORY_DEV_LOGIN` set and `FACTORY_ENV` unset,
      with `FACTORY_ENV=local` and no `FACTORY_DEV_LOGIN`,
      and with both set plus `CONTAINER_APP_NAME=ca-factory-control`.
    - **Dev token.**
      Locally,
      a dashboard request without the `factory_dev` cookie,
      or with a wrong one,
      gets no identity,
      even with every principal header set.
      `GET /dev-login` with a wrong token sets no cookie.
      With the right cookie the request is the dev user,
      and a request to `/internal/cells/x` still gets no identity.
    - **Origin.**
      A signed-in `POST /items/:id/signoff` with `Origin: https://evil.example`,
      or with no `Origin`,
      gets 403 and changes nothing.
  - **Roles.**
    A viewer posting `/overrides` gets 403.
    An operator posting `/overrides` with an empty reason gets 400.
  - **Sign-off.**
    A sign-off from a user without `product_owner` gets 403.
    A sign-off from a product owner answers the open `sign_off` question,
    comments the decision on the PBI,
    and logs an event with `actor: "human"` and the user id.
  - **Floor.**
    Floor lists every InProgress,
    SignOff,
    NeedsInput and InReview item.
    Each row shows the current stage,
    time in stage,
    the sum of `stage_run.cost_usd` and the last agent message,
    and a held item or active override shows a badge.
    The last agent message is the newest non-empty `stage_run.message` on the item's open run that an agent sent.
    The factory's `LEASE_RAN_OUT` note on an attempt it closed isn't one,
    nor is its `ITEM_WITHDRAWN` note on an attempt a withdrawal stopped (PBI 574),
    nor its `ITEM_TAKEN_OFF_BOARD` note on an attempt stopped when its item was taken off the board (PBI 583),
    so Floor skips them,
    and Run detail still shows each on its attempt (PBI 239).
    The Cost cell shows that sum through the same `cost()` formatter Run detail uses,
    to the cent,
    with `<$0.01` for a cost above zero that rounds to nothing and `$0.00` for no cost.
    It keeps the exact sum in its `title`,
    such as `$13.5412`,
    so hovering shows it as on Run detail.
    `costCell` in `views.ts` renders the Cost cells on both pages (PBI 263).
  - **Run detail.**
    Run detail shows:
    - for a Split parent,
      a "Split into" heading under the state line,
      then an `<ol class="split-into">` with one `<li>` per child in order:
      "#N" linking to the child's `url`,
      its title as text,
      and its state,
      or "Not in the factory" when `splitChildren` gives none.
      An item with no filed children shows no "Split into" (PBI 227);
    - the SOP version and config sha;
    - each policy file used,
      marked repo or default,
      with every criterion's result and reason from `policy_result`.
      Each policy line shows its newest result,
      up to the last line the file's newest line-judging check gave,
      so a line the file no longer has leaves the page,
      and a check that judged no line leaves each line's newest result (PBI 478).
      The index-0 rows,
      a readiness flag or an engine rule,
      show only from the file's newest check,
      so a newer check that raises no flag clears every earlier flag,
      and each flag the newest check raises shows as its own row (`itemPolicies` in `src/store/policy-results.ts`, PBI 339);
    - the signed-off feature files at `features_lock_sha`;
    - each scenario's red and green verdicts,
      read by running `classify` on the reports at `stage_run.report_ref`;
    - per stage:
      attempts,
      model,
      when each attempt started,
      how long it took,
      tokens,
      cost and a transcript link.
      A running attempt links its transcript from the first upload of its transcript so far,
      since `/upload-url` sets `transcript_ref`.
      An attempt with no `ended_at` shows its status as "running" while it's live,
      by the rule under Readable numbers below,
      and as "stopped" otherwise,
      as for a cell that died mid-stage (PBI 209);
    - a "Readiness checks" section right after the stages,
      with one row per readiness check,
      oldest first,
      each with when it ran,
      its call ("Judge" or "Split proposal"),
      its model,
      its tokens in and out and its cost,
      or "No readiness check has run yet."
      (PBI 132).
      A last Verdict column shows a judge call's verdict:
      "Passed",
      or "Failed" over a list of each failed line as "line:
      reason" and each flag as "Flag:
      text",
      all escaped;
      "No verdict:
      the judge's output was unreadable";
      "The call failed with no verdict";
      or "No verdict was recorded" for a check with none.
      A call on a split child starts "On the proposed child “title”:".
      A split proposal's cell is empty (PBI 348);
    - **Readable numbers and local times (PBI 189).**
      Both tables show tokens as is under 1,000,
      else in thousands or millions to 1 decimal place,
      such as `12.8k` or `2.1m`.
      They show cost to the cent,
      rounding half up on the stored decimal digits,
      and a cost above zero under half a cent as `<$0.01`,
      so a cheap call never reads as free.
      The Stages table's "Time spent" runs from `started_at` to `ended_at` as `4m 7s` under an hour and `1h 12m` from an hour on.
      An attempt with no `ended_at` counts as still running only when it's the run's newest attempt by `started_at`,
      the item is InProgress and the run is open (`d.item.state`,
      `d.run?.open`).
      Then it shows the time so far against the dashboard's `now` clock,
      followed by "so far".
      Otherwise its cell reads "didn't finish".
      Since PBI 239,
      `expireLeases` and a restart close a dead cell's `started` row as `stopped`,
      and migration 012 closes the rows left open before then,
      so "didn't finish" is a fallback.
      Counting such a row against `now` would climb for ever.
      The Notes cell shows the attempt's `message`,
      escaped,
      before any PR reviewer restates,
      so an attempt closed when its lease ran out shows the lease message.
      Each Tokens and Cost cell in both tables keeps the exact figures in its `title`,
      such as `2149999 in, 48210 out` and `$0.5335296`,
      so hovering shows them in full.
      `src/http/format.ts` holds these formatters.
      Every time on Run detail shows to the minute in the viewer's time zone,
      and no column heading says UTC.
      The page's script sets a `tz` cookie to the browser's IANA zone and reloads once when the page came in another zone,
      and only if the cookie stuck,
      so a browser that blocks cookies keeps the UTC page instead of reloading forever.
      The server reads that cookie through `zoneFrom`,
      and a missing cookie or a name that isn't a zone shows UTC.
      The page says which zone its times show in.
    - the shadow risk tier with its reasons;
    - a "Time" section with where the item's time went (PBI 187).
      `itemDurations` in `src/core/durations.ts` works it out from the item's `transition` and `override` events,
      every run's `stage_run` rows and its `question` rows,
      up to the dashboard's `now` clock,
      and `formatDuration` writes each figure as "6h 45m",
      or "1d 2h 30m" once it passes 24 hours,
      with seconds dropped.
      Its figures are:
      - **Total**,
        from `item.issue_created_at` to the item's last move into Done,
        Failed,
        Abandoned or Split while it's in one,
        or up to now while it's open,
        so an item re-queued after Failed counts up to now again.
        An item with no stored creation time counts from its first event;
      - **Queued**,
        the sum of every spell in Queued,
        waiting for a WIP slot,
        kept apart from waiting on a person;
      - **Sign-off** and **Needs input**,
        each question of that kind from `asked_at` to `answered_at`,
        or `closed_at` when it closed unanswered,
        or now while it's open.
        The time in the SignOff state doesn't count;
      - **In review**,
        the sum of every spell in InReview,
        an open one up to now;
      - **Waiting on a person**,
        the total of the three;
      - a table of each stage that ran,
        in the order it first started,
        with its time summed over every attempt in every run,
        a running one up to now,
        and its attempt count.
        An attempt left open by a stopped run,
        a failed launch or an expired lease stops at the item's first move out of InProgress after the attempt started.
        Its run's `ended_at` and the item's end cap it too,
        whichever comes first,
        since those paths keep the run open and the next claim opens a new attempt instead of closing the old one.
      Each move starts a spell in its `to` state that lasts until the next move.
      Moves logged at the same instant follow their chain,
      each starting from the state the one before left.
      An ended item's end cuts short any spell or question still open.
  - **Token expiry.**
    A banner appears when the Claude token expires within 30 days of `CLAUDE_TOKEN_CREATED_AT` + 365 days.
  - **Comment decisions.**
    - A `/approve` comment from a login mapped to a product owner signs off,
      exactly like the dashboard route.
    - The same comment from an unmapped login,
      or from a user who isn't a product owner,
      returns `forbidden`.
      The item gets one reply saying who can sign off,
      and nothing changes.
    - A comment with no leading command is `ignored`.
    - `/answer` on an Abandoned item's open question answers it and moves the item to Queued through `requeued`.
    - A late `/approve` on an item Abandoned in SignOff does the same,
      with `next_stage = "red"` and the lock set.
    - `/answer` from a mapped user with only the viewer role returns `forbidden`,
      exactly as the dashboard route does for that user.
  - **Floor's two lists (PBI 430).**
    Floor shows two lists,
    under its banners and above its Controls,
    in place of its eight sections:
    - "Waiting on you",
      every item that needs the owner,
      oldest first by when it began waiting:
      a SignOff or NeedsInput item from its oldest open question's `asked_at`,
      an InReview item from its move to InReview,
      a FeatureChangeRequest item from its move there,
      a NotReady item from its move to NotReady,
      and an item `failedOnMain` returns from its last move to Failed.
      Each row says why it waits:
      the sign-off,
      the question's text,
      the review of its `PR #N`,
      the feature change request,
      each `dor.md` line it failed,
      or "Failed on main" with its last re-check;
    - "Production Line",
      a table with In flight's columns,
      every InProgress item first,
      then the claimable items in the order `nextUp` returns them from the claim's own query,
      then the rest of `factoryQueue`'s queue,
      a held item or one the brake holds back,
      then each Queued item whose `blocked_by` isn't empty,
      with "Waits on #N" naming every open dependency,
      as plain `#N` since a blocker may be in another repo.
      It holds up to 10 rows,
      the InProgress ones included,
      and a line under it says how many more items are queued.
      A queued SignOff or NeedsInput row is an answered one,
      so its State cell reads as waiting for a cell,
      worded by `factoryQueue`'s `decision`,
      the decision on the item's last answered question:
      `approve` reads "Approved, waiting for a cell, resumes at red",
      `changes` reads "Sent back for changes, waiting for a cell, resumes at specify",
      so scenarios sent back don't read as approved,
      and `answer` reads "Answered, waiting for a cell, resumes at green".
      The stage is `factoryQueue`'s `resumes_at`,
      the open run's `next_stage` (PBI 329).
      Run detail's state line reads the same for such an item,
      from the `answered` flag and the `decision` `GET /v1/items/{id}` and today's Run detail both carry,
      which `answerDecision` in `src/http/routes.ts` reads.
      `waitingForCell` in `src/core/waiting-for-cell.ts` makes the label for today's dashboard and the SPA alike.
      The item's state stays SignOff or NeedsInput everywhere else,
      `GET /v1/floor`'s `state` included;
    - beside each item in both lists,
      its claim priority as `priority N`,
      or `priority N, from #E` when it comes from item `#E` that depends on it,
      and `final-stage`,
      or `final-stage because of #E`,
      when it's in the group,
      after a `bug` badge when the item itself carries the `bug` label (PBI 378),
      and, in "Production Line" for an item still to be claimed, `first as a bug item` after that (PBI 491),
      and "part of #N" linking to the parent's Run detail for a split child.
      A Split parent shows in neither list,
      since its work goes on in its children;
    - the waiting count beside the WIP number,
      as "3 of 3 waiting".
    `twoLists` in `src/http/floor-lists.ts` puts the rows in order and lists each item once,
    and `GET /v1/floor` carries the lists as `waitingOnYou`,
    `productionLine` and `productionMore`,
    which the SPA's Floor shows the same way.
  - **Floor's Failed list (PBI 337).**
    Below "Production Line" and above the Controls,
    Floor shows a list headed "Failed",
    every item `failedItems` in `src/store/rechecks.ts` returns:
    each item in state Failed,
    with its last move to Failed by a transition or an override and that move's event,
    oldest failure first.
    A row names the item as `#N` with its title linked to its Run detail,
    then `failedLine` in `src/http/format.ts` says when it failed,
    in the viewer's time zone,
    and why:
    "CI failed on its merge to main" for `dod_failed`,
    "a stage ran out of retries" for `retries_exhausted`,
    "its cell died three times in a row at the stage green" for `cell_died`,
    naming the stage from the move's `stageId` (PBI 549),
    each with the event's name,
    or the event's name alone for any other.
    An item that leaves Failed leaves the list on the next load,
    and an empty list says "No item has failed."
    An item whose issue is closed is left out too (PBI 474):
    each poll reads every Failed item's issue,
    its own issue directly for one the board read left out,
    and keeps whether it's closed in `item.issue_closed` (migration `030_item_issue_closed.sql`),
    which an item that leaves Failed drops.
    The item stays Failed,
    and the poll that reads its issue reopened lists it again.
    `failedOnMain` with `openIssues` leaves such an item out of "Waiting on you" the same way,
    while Run detail still shows its re-check.
    The list doesn't change "Waiting on you",
    which still shows an item that failed on main.
    `GET /v1/floor` carries it as `failed`,
    which the SPA's Floor shows the same way.
  - **Sign-off view.**
    For a SignOff item,
    Run detail lists each acceptance criterion with the scenarios tagged `@ac-N` under it,
    and marks a criterion with no scenario "no scenario".
    It also marks each `@regression` scenario "expected to pass at Red",
    so the person signing off approves the exemption knowingly.
    Above the criteria comes a Scope section with the issue's body as written,
    shown as text with its lines kept,
    and none when the body is blank (PBI 146).
    Below them come the files in `locked_files` in full,
    each under its path,
    read at `scenarios_sha`.
    A file absent there shows "(missing at this commit)".
    All of it comes before the Approve and Ask for changes buttons.
    An Abandoned item that timed out and still shows the sign-off form shows the same view.
  - **Re-queue.**
    Failed and Abandoned items in Run detail show a Re-queue button that posts a `requeue` override,
    which needs a reason.
  - **Start now,
    Move up and Move down (PBI 265).**
    Run detail's Controls show Start now on an Eligible,
    NotReady or Queued item,
    or one whose question was answered,
    and Move up and Move down on a Queued or answered item.
    Each posts a `start_now`,
    `move_up` or `move_down` override,
    which needs a reason.
    `/overrides` answers 409 for an item they don't fit.
    While an item has an active `start_now`,
    Run detail says it is marked Start now,
    with the reason and who set it,
    to anyone who opens it.
    When the board's order ended the item's latest `move_up` or `move_down`,
    Run detail says that move was ended by a change to the board's order (PBI 311).
  - **Unlock scenarios (PBI 358).**
    Run detail's Controls show Unlock scenarios when `controls.unlockable` is true,
    which `GET /v1/items/{id}` sets while the item's open run has a lock.
    It posts an `unlock_scenarios` override,
    which needs a reason.
    While the item has an active unlock,
    Run detail shows an `override` badge,
    with who set it,
    when and the reason,
    to anyone who opens it.
  - **Priority and final stage (PBI 320).**
    Run detail says `Priority N.`,
    or `Priority N, from #E, which depends on it.` with the item's own priority beside it.
    A final-stage item's page says it's final-stage,
    and one in the group only through a dependent says `Final-stage because #E depends on it`.
    A page whose item isn't final-stage never has the word on it.
    A page whose item carries the `bug` label itself says so and where that puts it first,
    and a page whose item doesn't never has the word `bug` on it (PBI 378).
- [ ] **Step 2:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 3:
  Implement.**
  - The server is plain `node:http` with a route table and HTML from template literals through one `escapeHtml`.
  - `views.ts` defines its colours as CSS custom properties with a dark-mode override,
    and every form control has a label.
  - In local mode `main.ts` first awaits `ensureEgress(cfg)` from Task 13,
    so `factory-cells` and `factory-egress` exist before any cell launches.
  - `main.ts` wires the pool,
    the scheduler `tick` every `TICK_MS`,
    `pollOnce` every `POLL_INTERVAL_MS`,
    and the HTTP server.
    It never runs `migrate`,
    because in Azure it connects as `factory_app`,
    which has no DDL rights.
    Migrations run only in the `migrate` resource locally (Task 2) and the migrate job in Azure (Task 19).
  - The kill switch is `FACTORY_KILL=1` in the app's env or a `kill` override from the dashboard.
    Either one stops every cell on the next tick.
- [ ] **Step 4:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 5:
  Commit** `feat(dashboard): sign-in allowlist, Floor, Run detail, overrides`.

---

### Task 16: Shadow risk classifier

**Files:**
- Create:
  `src/risk/shadow.ts`,
  `src/risk/shadow.test.ts`
- Modify:
  `src/cell/engine.ts`,
  so open-pr calls `classifyRisk` before writing the PR body

**Interfaces:**
- Consumes:
  `runAgent` and `RepoConfig.sensitivePaths`.
- Produces:
  - `pathFloor(files: string[], sensitive: string[]): { min: "Low" | "Medium" | "High"; reasons: string[] }`.
    CI workflow files,
    `sensitive_paths`,
    anything under `.factory/` or `.claude/`,
    and any `AGENTS.md` or `CLAUDE.md` force at least Medium.
    Those paths hold the policy files and what steers the factory's agents.
    This floor is the engine's,
    and no `risk.md` lowers it.
  - `classifyRisk(diff: string, files: string[], ctx: { sop: Sop; config: RepoConfig; risk: Policy; dodVerdicts: Verdict[]; agent: typeof runAgent }): Promise<{ tier: "Low" | "Medium" | "High"; reasons: string[] }>`.
    Any `dod.md` verdict with status `person` raises the floor to Medium,
    with the reason "a DoD line needs a person at merge: <line>".
    So a line only a person can check never slips through a Low merge that no person sees.
    It runs two passes on `sop.models.coding`,
    with the repo's `risk.md` as the definition of each tier:
    the tier,
    then "does this change need a person anyway".
    It never returns below `pathFloor`.

- [ ] **Step 1:
  Write failing tests:**
  - **Path floor.**
    `pathFloor` gives Medium for `.github/workflows/ci.yml`,
    `.factory/config.yml`,
    `.factory/dod.md`,
    `.claude/agents/self-reviewer.md`,
    `AGENTS.md`,
    `src/CLAUDE.md` and a file matching `src/billing/**`,
    and gives Low for `docs/readme.md`.
  - **Person lines.**
    A docs-only diff that the fake agent calls Low,
    with one `dod.md` verdict "Deployed to staging" judged `person`,
    yields Medium with that reason.
  - **Repo risk.**
    A repo `risk.md` that calls any change to `src/payments/**` High makes the fake agent's prompt carry that text,
    and a diff there comes back High.
    A `risk.md` that calls `.factory/` changes Low still yields Medium,
    because of the floor.
  - **No lowering.**
    A fake agent answering Low for a diff that touches `.factory/config.yml` still yields Medium,
    with both reasons kept.
  - **Second pass.**
    A second pass that answers "needs a person" raises Low to Medium.
  - **Unreadable output.**
    Output that doesn't parse yields High,
    with the reason "classifier output unreadable".
    A wrong Low lets code skip review,
    so failure raises the tier.
- [ ] **Step 2:
  Run the tests.**
  Expected:
  FAIL.
- [ ] **Step 3:
  Implement.**
  Match globs with `matchesPath` from `src/core/glob.ts`.
  It wraps `path.matchesGlob`,
  which on its own never lets `*` match a leading dot,
  so `**` would skip `.github/` and `.factory/` (found in PR #73).
  The first pass replies with one JSON line `{"tier","reason"}` and the second with `{"needsPerson","reason"}`,
  both in judge mode with one turn and a 120-second timeout joined to any caller's signal.
  The diff goes to the model in a backtick fence longer than any run inside it (`fenced` from `src/core/fence.ts`,
  which the readiness judge uses too),
  so text in a changed file can't close it.
  A diff over 200,000 characters is cut and raises the floor to Medium.
  A failed run throws `classifier run failed: …` with the usage limit or error,
  as the readiness judge does,
  so a limit is never recorded as an unreadable tier.
  In the engine,
  open-pr classifies `git diff --no-renames origin/<base>...HEAD` after its push and before `openOrUpdatePr`.
  Its file list comes from `changedFiles`,
  which adds `-z` and `--no-renames`,
  so both sides of a rename and non-ASCII paths reach the floor verbatim.
  The classifier's two calls are charged to the open-pr stage,
  and a usage limit or a stop parks the run as any stage's does.
  Any other classifier failure gives High with "classifier run failed:
  …" and the PR still opens.
  The cell sends the tier and reasons with `pr_opened`,
  the control plane writes `run.risk_tier` and `run.tier_reasons`,
  and the PR body gains a "Shadow risk tier" section.
  No status check is posted.
- [ ] **Step 4:
  Run the tests.**
  Expected:
  PASS.
- [ ] **Step 5:
  Commit** `feat(risk): shadow-mode tier classifier`.

---

### Task 17: Merge, Done and the walking skeleton end to end

**Files:**
- Create:
  `src/e2e.test.ts`,
  and `src/e2e.ts`,
  the harness it and the PBI 17 scenarios share,
  since a step file can't import a `node:test` file.
  The harness backs the fake repo host with a real bare git origin,
  runs each cell the way `src/cell/main.ts` does through the real cell API,
  and merges a PR by merging its branch into the origin's main.
  Its `advance` takes an item one stage further (#1207).
  A tick skips an item whose row another connection holds locked,
  so `advance` keeps ticking until a tick claims the item,
  for up to `claimTimeoutMs`,
  60 seconds by default.
  When that time runs out,
  it fails with a message that names the item,
  its title and its state.
  The first tick that claims nothing logs,
  and the failure message lists,
  the other sessions with a transaction open,
  from `pg_stat_activity`,
  marking those holding a lock on `item`,
  since what held the row in CI isn't confirmed.
  A plain `tick` still runs one scheduler tick,
  so a tick for an item that waits on a person ends at once.
  Each scenario on the shared test database starts from a new database's factory settings (#1248):
  `src/bdd/factory-settings.ts` snapshots the `wip_policy` row as the shared test database starts,
  and a Before hook in `features/support/wip-policy-reset.ts` puts it back as each scenario starts,
  so a scenario that left no free WIP slot can't keep `advance` from claiming the item.
- Modify:
  `src/scheduler/scheduler.ts`,
  so the Failed comment links the failed run as `https://github.com/<repo>/commit/<merge_sha>/checks`.
  Modify `src/adapters/github/backlog.ts`,
  so `pr_closed` carries `by`,
  the sender's login.
  The webhook ignores a close only when `by` is the repo's `trusted_bot`,
  the factory's own App,
  which moved the item already.
  Any other close,
  another App's included,
  withdraws the item.
- Modify:
  `src/watcher/webhook.ts` for these mappings,
  applied once the delivery has committed.
  Each matches the open run that holds the PR in that repo.
  A failed move is logged,
  not thrown,
  because the delivery is already recorded and GitHub's redelivery would be dropped.
  The poller's next pass catches the same merge,
  close or review from the PR's state.
  - `pr_merged` moves InReview,
    InProgress during address,
    NeedsInput (PBI 194),
    FeatureChangeRequest (PBI 364)
    or Queued waiting to be claimed at address or pr-review (#596, through `merged_while_queued`) to Accepted through `merged`,
    and stores `run.merge_sha`.
    When the cached check status of `merge_sha` reaches `success`,
    through `checks_completed` matched on `merge_sha` or the poll in Task 13,
    the item moves to Done through `dod_verified`.
    Run contract 8 then sets Done on the board and closes the item.
    On `failure` the item moves to Failed through `dod_failed`,
    with a comment linking the failed run,
    when the merge broke main.
    Task 13's CI poll compares it with its first parent,
    files the bug item for a break,
    and leaves an item merged onto a main already red Accepted until main passes (PBI 255).
  - `review` with `changes_requested`,
    a non-empty `body` and a `submittedAt` after `run.reviews_seen_at` moves InReview to Queued through `changes_requested`,
    with `next_stage = "address"`,
    per Run contract 10.
    The event's `cause` names that review,
    its author,
    summary and `submittedAt` (PBI 258).
    An older review,
    or one whose `author` is no allowlisted user's `github_login`,
    is ignored.
    So is one with an empty `body`,
    which the poller judges instead,
    since only it can see whether the review's comments sit outside the factory's threads (PBI 130).
  - `pr_closed` without a merge,
    by anyone but the factory,
    moves the item to Abandoned through `withdrawn`.
  - `checks_completed` on a commit,
    when `WebhookDeps.repoHost` is set,
    does what the poller does for a red head (PBI 235).
    Each InReview item whose open run's PR is in the delivery's repo goes back to address when that commit is the PR's head as `mergeView` reads it now and CI failed there,
    with the same cause and findings.
    A delivery about an older commit of the PR,
    one the PR has since moved past,
    or a commit on no PR the factory holds sends nothing back.
    A delivery whose commit didn't fail reads no PR.
    A PR that can't be read is logged and left to the next poll,
    and the rest are still read.
    Without a `repoHost`,
    as in the API process,
    which holds no GitHub client,
    the delivery is only recorded and the next poll reads the failure.

- Stage 10's live evidence check (PBI 960) runs after the CI poll:
  an item whose PR body names live evidence stays Accepted until the running factory shows it,
  as Task 13's "Live evidence" bullet describes.

**Interfaces:**
- Consumes everything above,
  with the fake adapter,
  the fake launcher running `runCell` in-process,
  and the scripted fake agent.

- [ ] **Step 1:
  Write the failing end-to-end test:**
  - **The full path.**
    Seed one labelled item with two criteria in a repo whose fake files include `.factory/config.yml` and `.factory/dod.md`,
    and no other policy file,
    so the defaults run.
    Then tick:
    - Eligible goes to Queued with a fake judge reply that passes each default `dor.md` criterion by index,
      one JSON line each,
      then `{"flags":[]}`.
    - Queued goes to InProgress and then SignOff.
    - The product owner approves,
      and SignOff goes to InProgress and then InReview with a PR URL.
    - A `review` webhook with `changes_requested` sends it to Queued.
      The next claim runs the address stage,
      which returns it to InReview.
    - **Second item.**
      A second item is then taken through the same path to Done,
      so its Red stage runs with the first item's scenarios already green on main.
    - A `pr_merged` webhook moves InReview to Accepted,
      and green checks on the merge commit move it to Done.
      The fake adapter shows status Done and `closed: true`.
  - **Event trail.**
    The `event` table holds every transition in order,
    and once both items are Done,
    `/phase0` reports 2 merged PRs,
    each with its own cost.
    `/phase0` waits for PBI 15b (#89),
    so until then the test checks the rows it will read:
    2 runs with a `merge_sha`,
    oldest first,
    each with a cost summed from its `stage_run` rows.
  - **Sign-off by comment.**
    A copy of the full path signs off with a `/approve` comment instead of the dashboard,
    and reaches the same states.
  - **NotReady recovery.**
    A second item with no acceptance criteria goes to NotReady with a reasons comment.
    Editing it re-runs the gate.
- [ ] **Step 2:
  Run the test.**
  Expected:
  FAIL,
  until the wiring gaps it exposes are closed.
- [ ] **Step 3:
  Close the gaps** in the modules the failure names.
  Don't add new modules.
- [ ] **Step 4:
  Run `npm test`.**
  Expected:
  every test passes.
- [ ] **Step 5:
  Commit** `test: walking skeleton end to end`.

**Retro after close (PBI 451).**
`src/control/retro.ts` runs a Retro on each PBI after it closes.
- Every close goes through the state machine.
  `transitionItem` and `overrideItem` call `settleFinalStage` on every move, in the move's transaction.
  A move to Done stores `item.final_stage` Done, as the scheduler's `dod_verified` or an operator's override does.
  A move to Abandoned from Queued or later stores Not Done: the Product Owner's withdrawal (issue closed, label off, PR closed) or a timed-out wait.
  A move to Abandoned from Eligible or NotReady stores nothing, since that item was never worked on and may return.
  A close queues a `retro` row due at once, unless the item is a Split parent or ran no stage (PBI 710).
  A close handled twice queues no second Retro.
  A move from Done or Abandoned to an open state clears `final_stage`, so the next close queues a new Retro.
  A move between Done and Abandoned only changes it.
- The poller's "closing split parents" step closes a Split parent once every child it filed has closed (`closedChildren`, `closeSplitParent`).
  All Done goes through `children_done` to Done, as before.
  A mix goes through `children_done` to Done with the final stage Partially Done.
  All Not Done goes through the new `children_not_done` edge to Abandoned, and the parent issue is left open.
  The comment names each child that closed as Not Done.
  A parent that is itself a child closes its own parent on a later poll.
- The board mirror's `mirroredStatus` shows a closed item's final stage where the field map names a status for it, and its state's otherwise.
- Migration 026 backfills `final_stage` Done for items already Done.
- The worker runs `runDueRetros` on its tick when given `retro`, with the coding model and `stageRecords`.
  `stageRecords` gives each readiness check with its verdict, each stage attempt's transcript with its status, start and end time, tokens, cost and last message, each CI failure an attempt fixed, each question with its answer, and each CI re-run.
  Since PBI 917 it also gives each review round's findings and each feature change request.
  #1052: `stageRecords(pool, itemId, sources)` reads what the database doesn't hold through `RecordSources`.
  `sources.transcript(ref)` reads an attempt's stored transcript by its `transcript_ref`, and `transcriptDigest` makes its `digest`: each agent message's text and each tool call's command (a Bash call's `command`, any other tool's name and input), in order, each with the SDK message's `timestamp`.
  Each entry is cut to 2,000 characters, and a digest over its limit keeps entries from its start up to half the limit and from its end for the rest, and its record's detail counts those left out.
  A digest's size counts each entry as the prompt lists it: its time, kind and quoted text.
  Every digest of an item shares `RETRO_DIGESTS_LIMIT` (160,000 characters), so an item with many attempts still gets a prompt within the model's context window: `digestLimits` keeps a digest that needs no more than an equal share whole and splits the rest equally among the larger ones, each up to `TRANSCRIPT_DIGEST_LIMIT` (40,000).
  `trimDigest` first shortens each entry to fit in half its digest's limit, so the first and last entries always fit, and the detail says when it shortened any.
  An attempt with no `transcript_ref`, or none in the store, says "No transcript was stored" and otherwise reads as before.
  A stored transcript that can't be read throws, as records that can't be read do, so the Retro sends nothing and its claim running out tries it again.
  `transcriptEntries` takes each credential shape (`removeCredentials` in `src/core/credentials.ts`: GitHub and Anthropic tokens, a run credential or bare run token, `AccountKey=`, an Authorization or Bearer value, a URL's password) out of each entry before cutting it, and the prompt says never to quote a credential.
  The retro PBI's title and body, and a retro comment, go through `removeCredentials` again just before the tracker files them.
  `sources.branchCommits(itemId, branch)` lists each run's branch commits once, oldest first, on the first-parent line, and the commits made after one attempt's end and no later than the next one's start in the same run go in a record "Commits before <stage> attempt <n>", whose `commits` give each sha, subject and `mergedBase`.
  `gitBranchCommits(dir, branch, base)` in `src/control/retro-commits.ts` reads them from a git repo, and a commit merged the base when one of its other parents is a commit the base holds.
  The worker's `main` gives `retroSources`: the blob store's reader, and `RepoHost.branchCommits(repo, branch, prNumber)` in the repo of the item's run.
  With the run's `pr_number` it reads the PR's commits, paged, up to GitHub's 250, since GitHub deletes a merged PR's branch; with none, or a PR GitHub doesn't know, it compares the default branch with the item's branch.
  Either way a merge whose other parent the list doesn't hold merged the base (`branchCommitLine`).
  When neither lists them it answers null, and the log and a record "Commits of <branch>", before the run's second attempt, say the commits are unknown, not none.
  Any other failure throws.
  The prompt lists each digest entry under its record, and says that a finding about what an attempt did must agree with that attempt's transcript digest.
  The worker prints `RETRO_READS_TRANSCRIPTS_LINE` once as it starts, from `src/worker/start-lines/1052.ts`, as #1052's live evidence.
  Not covered yet, since the factory doesn't keep them apart: each review finding on its own with its verdict.
  The sweep claims each due Retro by moving its `due_at` past the call, so the close never waits on it.
  It reads the clock for each Retro: the claim and `ran_at` before its call, the retry time and `recorded_at` after it.
- The call runs in judge mode with no tools and a 10-minute timeout, at the effort read when it runs.
  `parseRetro` takes one JSON object with both sections.
  Every improvement must have a kind of `mistake` or `inefficiency`, a stage, a record and an `about` of `process` or `code` (PBI 452), and the record must be one the call was given.
- Each call writes a `retro_call` row with its outcome, model, effort, tokens, cost and time.
  A call that throws before it starts records no tokens and no cost.
  A reply that fails or can't be read is tried again after `retryDelayMs`: 15 minutes, doubling, up to a day.
  A usage limit waits for its reset.
  After `MAX_TRIES` (8) calls that failed or couldn't be read, usage limits not counted, the Retro is given up.
  Migration 027 adds `retro.given_up_at`, a given-up Retro is never due again and no longer waits, and the worker logs it as an error.
  A Retro never touches the final stage.
- Tests: `src/control/retro.test.ts`, `src/watcher/poller.test.ts`, `src/control/board.test.ts`, `src/gate/split-done.test.ts` and `features/pbi-451-retro-after-close.feature`.

**Retro PBIs (PBI 452).**
`src/control/retro-filing.ts` turns each improvement of a recorded Retro into a retro PBI, or a comment on an open one.
- Migration 028 adds `retro.filed_at`, `retro.filing_due_at`, `retro.filing_tries` and `retro.filing_given_up_at`, and the `retro_filing` table.
  It marks every Retro already recorded as filed, since those don't say what each improvement is about.
- The worker runs `fileDueRetros` after each `runDueRetros` when given `retroFiling`.
  `main` gives it when the factory's repo is known, from `FACTORY_REPO` or the checkout's `origin` remote (`factoryRepoName`), and the App has an installation.
  Its tracker is `githubRetroTracker` (`src/adapters/github/retro-tracker.ts`), and its writer and `agentCovering` run on the coding model.
- Each retro PBI goes on the backlog board that maps the repo it is filed in, and carries that board's opt-in label, so the poller takes it in there.
  `RetroFilingDeps.boardFor` finds the board: the worker gives `sourceBoards`, the first source by URL whose `repo_map` names the repo and that files splits.
  It adds the issue with `SplitBoard.addRepoIssue` in the source's backlog status, after filing it, and again when a retry finds it by its marker, since an add that failed leaves the improvement unhandled.
  `RetroFilingDeps.optInLabel`, which `main` sets to `"factory"`, stands in for a repo no board maps, and that issue goes on no board, with a warning in the log.
- The sweep claims each due Retro by moving `filing_due_at` past the filing, as the Retro sweep does.
  `fileRetro` handles one item's Retros at once, and files nothing an earlier handling did.
- `repoFor` sends a `process` improvement to the factory's repo and a `code` one to the item's.
  The candidates (`candidatesIn`) are the repo's issues carrying `retro`, open and closed, and (PBI 547) every open issue whatever its labels, from `RetroTracker.openIssues`, each once, less the issue of the item the Retro is on.
  Since #666 a retro PBI this Retro filed for an earlier improvement stays a candidate, so a later improvement with the same problem gets `retroComment` on it, naming its own stage and record, and nothing is filed; the marker still finds an improvement's own filed but unrecorded PBI first.
  `agentCovering` asks about every candidate in one call, and an ordinary open issue gets 200 characters of body in the prompt, a `retro` one 800.
  A closed issue without `retro` is never a candidate.
  An open one that `covering` names, `retro` or ordinary, gets `retroComment`, and nothing is filed, so a repo that only gets a comment gets no `retro` label.
  Otherwise, when the newest closed one that `covering` names, the highest number, has `RetroIssue.closedAs` `"not_planned"` (PBI 1028), it gets `retroComment` too, stays closed, and nothing is filed.
  `githubRetroTracker` reads `closedAs` from a closed issue's `state_reason`, and leaves it out when GitHub records none, so such an issue, like one closed as completed, gets a new retro PBI that links each closed covering issue.
  Such a comment is rare, so the worker's `main` prints `RETRO_NOT_PLANNED_LINE` from `src/control/retro-filing.ts` once as it starts, as #1028's live evidence and its only one.
  The line `fileImprovement` prints for each such comment holds the Retro's title and the issue's number, so a PR names it as no check.
  Otherwise the writer gets `writerPrompt` with the repo's `dor.md` through `loadPolicy`, and replies with `{"title", "body", "acceptanceCriteria"}`.
  For the factory's repo, `writerPrompt` also carries `readFactoryRules` (PBI 752): the spec at `SPEC_PATH` as `specForWriter` gives it, each section's heading and its text as `specSections` in `src/gate/rule-changes.ts` reads it for the readiness check, then each of `FACTORY_POLICY_FILES` that `main` holds, each file in a `<factory-rules path="...">` block.
  The prompt tells the writer how to say a rule change under "## Changes the factory's rules", with a Before quoted from those blocks.
  A spec that `readFile` can't read throws an error naming `SPEC_PATH`, and a written PBI that `holdsPlaceholder` finds "To be filled in" in throws, so neither is filed and the improvement is tried again.
  `retroPbiBody` adds the criteria under "Acceptance criteria", then the problem, the link back (`issueUrl`), each closed covering issue and `filingMarker`.
  The `retro` label is created with `RETRO_LABEL_DEF` just before filing when the repo lacks it.
- Each improvement handled writes a `retro_filing` row.
  One that fails leaves the Retro's `filed_at` null and its `filing_due_at` at `retryDelayMs` of its tries, and the others go ahead.
  After `MAX_TRIES` (8) sweeps that left some improvement unhandled, as when a repo has issues turned off, the filing is given up:
  `filing_given_up_at` is set, the sweep never takes that Retro again, so its writer isn't called again, and the worker logs it.
  An issue holding the improvement's `filingMarker` counts as filed, so a filing the worker didn't record isn't made twice.
- Tests: `src/control/retro-filing.test.ts`, `src/gate/rule-changes.test.ts`, `src/adapters/github/retro-tracker.test.ts`, `src/worker/main-defaults.test.ts`, `features/pbi-452-retro-files-or-comments.feature`, `features/pbi-547-retro-comments-on-open-ordinary-pbi.feature`, `features/pbi-752-retro-writer-gets-current-rules.feature` and `features/pbi-1028-retro-comments-on-closed-not-planned-issue.feature`.

**The Retro skips problems a later stage fixed (PBI 917).**
A later stage can change what an earlier one made, so the Retro is asked only for problems the merged result still has, and a code problem's retro PBI quotes the merged diff.
- `stageRecords` lists each self-review or pr-review attempt's message as `<stage> round <attempt> findings`, right after its transcript.
  It lists each `feature_change_requested` transition as `Feature change request <n>` under the stage "Feature change", with each file's path, reason, before and after.
  Its detail ends with the owner's answer, the first `decision` event with `about: "feature_change"` after it and before the next request: approved or turned down at its time, with the owner's text, or not decided yet.
  Each request goes among the stage attempts by its time, after every attempt that started before it.
- `retroPrompt` asks the Retro to list only problems in the item's feature files and code that the run's merged result still has, and to leave out any a later record shows fixed.
  It asks it to still list a process problem, such as a stage that cost a retry, even when a later record shows the item's code fixed.
  A code problem gives a `part`, the path it is about as the merged diff names it, and `parseRetro` keeps a non-blank one on a code problem only.
  It may also give `lines`, the new-file line or range of that part, such as `"138-146"` or `140`, which `lineRange` reads as `{ from, to }` and `parseRetro` keeps beside a part only.
- `RetroFilingDeps.mergedDiff` gives the item's merged diff, read once per Retro and only when a code problem names a part.
  `main` builds it from `mergedPullOf`, the PR of the item's latest run with a `merge_sha`, in the run's repo or else the item's, and `githubPullDiff`, which reads the PR in GitHub's diff format and gives null for a 404, 406 or 422.
  A diff that can't be read for another reason fails that improvement, so it is tried again.
- `diffPart` finds that file's hunks, and when the improvement has `lines`, `focusPart` keeps only the hunk lines whose new-file numbers, counted from each `@@` header, fall in that range with `QUOTE_CONTEXT` (3) lines around it; a range outside the diff quotes from the top.
  Then `retroPbiBody` and `retroComment` quote them under the occurrence in a fenced `diff` block, longer than any run of backticks inside it.
  A quote is cut at `QUOTE_MAX_LINES` (60) lines and `QUOTE_MAX_CHARS` (8,000) characters, and each line in it at `QUOTE_MAX_LINE_CHARS` (300) characters.
  A note under it says how many lines were cut short and how many more aren't shown.
  A part the diff doesn't change is named as such, and a process problem, or an item with no merged PR, quotes nothing.
- Tests: `src/control/retro.test.ts`, `src/control/retro-filing.test.ts`, `src/adapters/github/retro-tracker.test.ts` and `features/pbi-917-retro-skips-problems-a-later-stage-fixed.feature`.

**The item page's Retro section (PBI 453).**
`retroView` in `src/control/retro-filing.ts` reads an item's Retro for its Run detail, and `itemDetail` answers it as `retro` on `GET /v1/items/{id}`.
- An item with no final stage, or whose latest Retro isn't recorded or given up, is `pending`,
  except that an item in `Split` or `Abandoned` with no final stage gets no Retro (a split parent, or an item abandoned from `NotReady` or `Eligible`, for which `finalOfMove` returns null) and is `none`.
  A given-up Retro is `given up` with its tries, and a closed item with no Retro row, such as one closed before Retros ran, is `none`.
- A recorded Retro answers its two sections, and each improvement carries the `retro_filing` row for its place as `pbi`: the repo, the issue number, `filed` or `commented`, and its `issueUrl`.
  An improvement not handled yet has a null `pbi`, and the primary key on `retro_filing` keeps each to one link.
- A recorded Retro also answers `filing` from its `filed_at` and `filing_given_up_at`: `done` once `filed_at` is set, `given up` once `filing_given_up_at` is set, else `due`.
  A null `pbi` under `done` or `given up` gets no later try: a code improvement of an item with no repo, a Retro migration 028 marked filed, or a filing given up after `MAX_TRIES`.
- The SPA's `RetroSection` in `web/src/pages/RunDetail.tsx` draws it under a "Retro" heading.
  It shows "The Retro is pending" until the Retro has run, then "What went well" and "What can be improved" as lists, each improvement with its kind, stage and record, then "Filed as" or "Commented on" and the link, or, with no link, "Not filed yet" while `filing` is `due` and "Not filed" once it is `done` or `given up`.
  A Retro with no improvements says "Nothing to improve".
- Tests: `src/control/retro-filing.test.ts`, `web/src/page.test.ts` and `features/pbi-453-item-page-retro-section.feature`.

**No Retro before any stage ran (PBI 710).**
A PBI with no stage attempt, no `stage_run` row in any of its runs, gets no Retro, since it has only readiness checks to look back on.
- `ranAStage` and `ranAStageSql` in `src/control/retro.ts` read whether the item ran a stage.
  `recordClose` still stores the final stage, but queues a `retro` row only when the item ran one.
- `runDueRetros` reads `ran` with each due Retro.
  A due Retro whose item ran no stage, one queued before this rule, gets no claim and no call: the sweep sets its `recorded_at` and `filed_at` to now and leaves `body` null.
  That covers one waiting to be tried again after a failed call, once it is due.
- `retrosOf` and the filing sweep's `DUE_SELECT` skip a recorded Retro with a null `body`, so nothing is filed or commented on for it.
- `retroView` answers `none` for a recorded Retro with no `body`, and for a waiting one whose item ran no stage.
  A given-up Retro stays `given up`.
- Tests: `src/control/retro.test.ts`, `src/control/retro-filing.test.ts` and `features/pbi-710-no-retro-before-any-stage-ran.feature`.

**Issue references in the judge-mode writers' prompts (PBI 568).**
`ISSUE_REFERENCE_RULE` in `src/core/issue-refs.ts` is one line: reference an issue or PR as `#N`, or as `owner/repo#N` when it is in another repo, never as "PBI N", and put no closing word (fix, close or resolve, in any tense) right before `#N`.
Quoted text, such as a rule change's Before, stays word for word, so it still matches `main`.
- `writerPrompt`, `retroPrompt`, `splitPrompt` and `rewritePrompt` each add it as a line of its own after the reply's shape, outside any fenced data, since these agents run in judge mode and never load the repo's `CLAUDE.md`.
- The line is part of `splitPrompt`'s template, which `splitKey` and the readiness logic's fingerprint cover, so it counts as a split prompt change as PBI 159 describes.
- Tests: `src/core/issue-refs.test.ts` and `features/pbi-568-judge-mode-writers-reference-issues-as-hash-n.feature`.

---

### Task 18: First live item, locally

Phase 0a's exit.
The factory runs under `aspire run` and builds one real PBI from this repo's own board,
end to end.

**Files:**
- Create:
  `config/sources.yml`,
  `docs/superpowers/runbooks/phase-0.md`

- [ ] **Step 1:
  Name the board and sign in.**
  Write `config/sources.yml` with one entry:
  repo `RickSuDev/software-factory`,
  the installation id from Task 2 Step 5,
  owner `{ type: user, login: ricksu978 }`,
  `trustedBot` set to the App's bot login `rick-s-software-factory[bot]`,
  the personal Project's number,
  and a `fieldMap` whose `statusFor` uses that board's Status option names.
  Start `aspire run` from the repo root and open the sign-in link from the control resource's console.
  It is the one command (PBI 208):
  before any resource starts it fast-forwards `main`,
  only when on `main`,
  and starts Docker Desktop if it's down (PBI 205,
  Task 2 Step 3),
  and its dashboard asks for any AppHost parameter this checkout lacks.
  It then rebuilds `factory-cell:local` from the checkout in its `cell-image` resource,
  labelled with HEAD's commit when the working tree is clean,
  and the worker starts only once that build has finished (PBI 206).
  Once the worker starts,
  it builds the image again from `main`'s fetched commit and keeps it current with `main` (PBI 210),
  unless `main` changes code the control plane or the worker runs compared with the checkout's HEAD,
  in which case Floor asks for a restart instead.
  Expected:
  Floor loads as owner and product owner,
  and `repo` and `backlog_source` each hold one row.
- [ ] **Step 2:
  Ready this repo as the target.**
  - This repo already holds `.factory/dod.md` and `.factory/dor.md` from the dogfood bootstrap.
  - Task 1 added `.factory/config.yml` with real `bdd` and `commands` entries,
    the Gherkin runner that writes Cucumber Messages to `reports/bdd.ndjson`,
    and CI that runs the scenarios as well as the unit tests.
    Done on merge depends on that CI.
  - Check all of these,
    and add a CODEOWNERS file.
  - In the personal Project's Workflows settings,
    turn off the built-in workflows that set status,
    including "Item closed" and "Pull request merged".
    The factory owns status.
  - **Branch protection.**
    Confirm `main` still requires a PR,
    one approving review,
    `lint` and Task 1's CI job (Global Constraints).
    Shadow mode posts no `risk-approval`,
    so that check isn't required yet.
  - Confirm the GitHub App is installed on this repo only.
- [ ] **Step 3:
  Run one PBI live,
  locally.**
  With `aspire run` up,
  take the next PBI from this repo's own backlog,
  labelled `factory` on the personal Project.
  Expected:
  - A readiness comment within one poll,
    and no webhooks are needed.
  - Scenarios posted on the PBI,
    and the sign-off question in the local dashboard's Run detail.
    Sign off there,
    because comment commands need the webhooks that arrive in Task 19.
  - A cell container started from `factory-cell:local`,
    visible in `docker ps`.
  - After your approval,
    a PR with red and green results,
    the review rounds,
    the `dod.md` checklist and a shadow tier.
  - A reviewer requested on the PR from CODEOWNERS.
  - After your merge and green CI on main,
    the item at Done and the issue closed.

  Record the run id and cost in the runbook.
  From here the factory builds the backlog's factory-labelled PBIs,
  still running locally.
- [ ] **Step 4:
  Test the five overrides locally.**
  Hold a second item,
  pause,
  drain,
  stop a run,
  and re-queue the stopped item.
  Record that each took effect within 30 seconds,
  using event timestamps against the moment of the click.
  Press the kill switch and record that every cell container stopped within a minute.
- [ ] **Step 5:
  Restart mid-run.**
  While a cell is in Green,
  stop `aspire run` and start it again within 2 minutes.
  Expected:
  the item,
  its events and its transcripts are still there,
  the running cell's next renewal succeeds,
  no second cell starts,
  and the old sign-in cookie is refused until you open the new link.
- [ ] **Step 6:
  Write `docs/superpowers/runbooks/phase-0.md`.**
  It covers how to start the factory with `aspire run`,
  set its parameters,
  sign in,
  add users,
  rotate the GitHub App key and the Claude token,
  replace the board token after the owner's `gh` login changes,
  revoke it by revoking the GitHub CLI's access in GitHub's settings,
  and use the kill switch.
- [ ] **Step 7:
  Commit** `docs: phase 0a runbook and first local live run`.

---
### Task 19: Azure platform and the cloud platform tests

Phase 0b starts here,
once the walking skeleton runs locally (Task 18).
The sign-in,
webhook and runtime tests below can still change §11.
This task builds no factory logic.
It deploys the infrastructure and runs throwaway probes,
then records what happened.

**Files:**
- Create:
  `infra/main.bicep`,
  `infra/main.bicepparam`,
  `.github/workflows/deploy.yml`,
  `spike/Dockerfile`,
  `docs/superpowers/spikes/2026-11-phase-0-platform.md`
- Reuse from Task 2:
  `spike/hello.ts`,
  `spike/sdk-oauth.ts`,
  `cell/Dockerfile` and `Dockerfile`

**Interfaces:**
- Produces:
  the deployed resources named below,
  which Task 20 deploys into,
  and the spike record,
  which Task 20 reads before it deploys the factory.

- [ ] **Step 1:
  Write `infra/main.bicep`** with these resources in resource group `rg-software-factory-aue`:
  - Log Analytics workspace `log-factory`.
  - Container Apps environment `cae-factory`,
    Consumption only.
  - ACR `acrfactory<uniqueString>`,
    Basic.
    The spec has not priced it,
    so record its monthly cost in the spike file.
  - User-assigned identities `id-factory-control`,
    `id-factory-cell`,
    `id-factory-deploy` and `id-factory-migrate`.
    The deploy identity is the one `deploy.yml` signs in as through OIDC.
    Its rights stop at the resource group:
    Owner on `rg-software-factory-aue` only,
    which it needs for the role assignments below.
    Its federated credential trusts one subject,
    `repo:RickSuDev/software-factory:environment:production`.
    `deploy.yml` runs only into the `production` environment,
    whose required reviewer is the owner,
    and it has only a `workflow_dispatch` trigger,
    so a merge never deploys by itself.
    Starting it needs `actions: write`,
    which no cell token carries.
  - Storage roles for `id-factory-control`:
    Storage Blob Data Contributor and Storage Blob Delegator on the storage account,
    so it can sign write-only SAS URLs with a user delegation key.
    No account key is used.
  - Key Vault `kv-factory-<uniqueString>` with RBAC and five secrets:
    `github-app-key`,
    `github-project-token` (Task 2 Step 5),
    `claude-oauth-token`,
    `github-webhook-secret` and `cell-secret`,
    a random 32-byte value for signing run tokens.
    The control identity reads all five.
    The cell identity reads none of them,
    because cells reach the model through the control plane's gateway with a stand-in token (issue #33).
  - Storage account with `transcripts` and `reports` containers,
    Hot LRS.
  - Postgres Flexible Server `psql-factory-<uniqueString>`,
    B1ms,
    32 GB,
    Entra auth only.
    Its firewall admits every Azure IP,
    other customers' included ([Microsoft Learn](https://learn.microsoft.com/en-us/azure/postgresql/security/security-firewall-rules)),
    so a laptop can't connect but a GitHub-hosted runner and the cell job can.
    Entra-only auth is the boundary.
    Only `id-factory-migrate` and `id-factory-control` ever get a Postgres principal,
    so no Postgres principal exists for `id-factory-cell`,
    and a cell can't sign in (PBI 22).
    Step 9 probes it.
    The Entra admin is `id-factory-migrate`,
    a fourth identity attached only to `caj-factory-migrate`.
    A Postgres principal for `id-factory-control` must exist and be a member of `factory_app`,
    or the append-only grant never applies to the app.
    The migrate job creates it,
    because it runs as the Entra admin and the firewall keeps a laptop out.
    `migrate-cli.ts` calls `pg_catalog.pgaadauth_create_principal(roleName, isAdmin, isMfa)`,
    whose role name "must match the name of the Microsoft Entra principal" ([Microsoft Learn](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/how-to-manage-azure-ad-users)),
    then grants it `factory_app`.
  - Job `caj-factory-migrate`,
    manual trigger,
    running the control plane image in one container named `migrate`,
    with the command `node src/store/migrate-cli.ts`.
    That runs `migrate()` from Task 4,
    and with the dash-free first argument `seed-owner` it runs `scripts/seed-owner.ts`.
    Its env sets `PGHOST`,
    `PGDATABASE`,
    `PGUSER` to `id-factory-migrate`'s principal name,
    `AZURE_CLIENT_ID` to `id-factory-migrate`'s client id,
    and `FACTORY_APP_PRINCIPAL` to `id-factory-control`,
    so `createPool`'s Entra path signs in as the Entra admin and `migrate-cli.ts` grants the control principal `factory_app`.
    This is the only migration path,
    and Step 3 sets its order in `deploy.yml`.
    The control identity maps to a role `factory_app`,
    which can read and write the factory's tables but can only `SELECT` and `INSERT` on `event`.
    That keeps the event log append-only for the identity the app runs as.
  - Container App `ca-factory-control` at 0.5 vCPU and 1 GiB with external ingress.
    Its image comes from a `controlImage` parameter,
    which defaults to the public placeholder `mcr.microsoft.com/k8se/quickstart:latest`,
    so the Step 2b bootstrap works while ACR is still empty.
    The cell and migrate jobs take the same placeholder default.
    `deploy.yml` passes the ACR images,
    with the spike image for the app until Task 20.
    Its env takes `CLAUDE_CODE_OAUTH_TOKEN`,
    `GITHUB_APP_KEY`,
    `GITHUB_PROJECT_TOKEN`,
    `GITHUB_WEBHOOK_SECRET` and `CELL_SECRET` from Key Vault references,
    the same names Task 2 gives the local control resource except that locally the App key arrives as the `GITHUB_APP_KEY_FILE` path (issue #207),
    and `CLAUDE_TOKEN_CREATED_AT` and `GITHUB_APP_ID` from `main.bicepparam`.
    For the database it gets `PGHOST`,
    `PGDATABASE`,
    `PGUSER` set to the control identity's Postgres principal name,
    and `AZURE_CLIENT_ID` set to `id-factory-control`'s client id,
    which `createPool`'s Entra path reads (Task 4).
    The Bicep sets neither `FACTORY_ENV` nor `FACTORY_DEV_LOGIN`.
  - Job `caj-factory-cell` with a manual trigger,
    2 vCPU and 4 GiB and `replicaRetryLimit: 1`.
    It carries one identity,
    `id-factory-cell`,
    and no other,
    so the only Entra token a cell can get is one Postgres refuses (PBI 22).
    It holds no Key Vault reference.
    The launcher gives each execution its stand-in token and the gateway URL,
    per Run contract 5.
  - An `authConfigs` child on the app with the Microsoft provider (any Entra directory and personal accounts),
    the Google provider,
    `unauthenticatedClientAction: RedirectToLoginPage`,
    and `globalValidation.excludedPaths: ['/webhooks/github', '/internal/cells', '/internal/model']`.
    A cell has no login session,
    so the gateway must sit outside sign-in like the cell API.
  - A custom role on the job for the control identity,
    granting job start and execution stop.
    Find the exact action names with `az provider operation show --namespace Microsoft.App`.
- [ ] **Step 2:
  Run `az bicep build --file infra/main.bicep`.**
  Expected:
  no errors.
  Then run `az deployment group what-if` against the resource group and read the resource list against Step 1.
- [ ] **Step 2b:
  Bootstrap once.**
  The deploy identity can't create itself.
  So the first deploy is yours,
  from your own `az login`:
  `az deployment group create -g rg-software-factory-aue -f infra/main.bicep -p infra/main.bicepparam`.
  Then add the federated credential above to `id-factory-deploy`,
  and create the repo's `production` environment with yourself as its required reviewer and `main` as its only deployment branch.
  Every later deploy runs through `deploy.yml`.
- [ ] **Step 3:
  Write `deploy.yml`.**
  It authenticates to Azure through OIDC federated credentials,
  never a stored secret.
  It runs in this order,
  and each step waits for the one before:
  Its only trigger is `workflow_dispatch`,
  and its job runs in the `production` environment,
  per the identity bullet in Step 1.
  1. Build both Dockerfiles with `docker buildx build --platform linux/amd64`,
     and push them to ACR with the commit sha as the tag.
     Build `spike/Dockerfile` the same way and push it as `control-spike:<sha>`.
     It starts from `node:26.13.0-bookworm`,
     installs the repo's dependencies,
     copies `spike/` and `src/`,
     because `spike/hello.ts` imports `src/control/model-gateway.ts` for Step 8,
     and runs `node spike/hello.ts`.
  2. Run the migrations on the new image:
     `az containerapp job start -n caj-factory-migrate -g rg-software-factory-aue --container-name migrate --image <acr>/control:<sha> --command node src/store/migrate-cli.ts`.
     The container name and command are passed explicitly,
     in case a start override replaces the template's container instead of merging into it (Step 10 checks which).
     Wait until that execution reports Succeeded,
     and stop the workflow if it doesn't.
  3. Run `az deployment group create` with the new image tags,
     which updates the app and the jobs.
     A `workflow_dispatch` input `control_image` overrides the control app's image only.
     When it's empty,
     the app gets `control-spike:<sha>`.
     The real control image polls the board that the local factory is still claiming from,
     so no Task 19 run deploys it.
     Task 20 Step 2 changes that default.

  So the new app code never runs before its migration.
- [ ] **Step 4:
  Deploy the spike.**
  Run `deploy.yml` with `control_image` empty.
  The app serves `spike/hello.ts` from Task 2,
  and its `GET /probe/sas` route stays off,
  because Azure doesn't set `FACTORY_ENV=local`.
- [ ] **Step 5:
  Sign-in test.**
  Sign in with a Google account,
  a personal Microsoft account and a work account from another tenant.
  Record each case's `x-ms-client-principal-idp` and `x-ms-client-principal-id`.
  Expected:
  all three reach `/` and show distinct ids.
- [ ] **Step 6:
  Header spoofing test.**
  Send `curl -H "X-MS-CLIENT-PRINCIPAL-ID: forged" https://<app>/` while signed out.
  Expected:
  a redirect to login,
  not a 200.
  Then send the same header to `/internal/cells/ping` and confirm the response doesn't echo the forged value as an authenticated identity.
  Last,
  `curl -X POST https://<app>/internal/model/v1/messages` with no credential.
  Expected:
  401 from the gateway,
  not a login redirect,
  which proves the exclusion above took effect.
- [ ] **Step 7a:
  Turn on the App webhook.**
  The factory GitHub App was registered in Task 2 Step 5 with its webhook inactive.
  Point it at `https://<app>/webhooks/github`,
  set its secret,
  and subscribe it to issues,
  issue comment,
  pull request,
  pull request review,
  check suite and issue dependencies.
  Pull request review is a separate subscription from pull request,
  and "a GitHub App must have at least read-level access for the 'Pull requests' repository permission" to receive it ([GitHub](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request_review)).
  Personal accounts get no `projects_v2_item` webhook,
  so board changes still come through the 5-minute poll.
- [ ] **Step 7:
  Webhook test.**
  Point a GitHub App webhook at `https://<app>/webhooks/github` and trigger a delivery.
  Expected:
  204 in the App's delivery log,
  and no login redirect.
  Change the secret on one side,
  then expect 401.
- [ ] **Step 8:
  SDK probe in Azure.**
  The cell job holds no Claude token,
  so the probe goes through a gateway,
  as every real cell will.
  - Before Step 4's deploy,
    `spike/hello.ts` gains an `/internal/model/*` route that calls `handleModelRequest` like Task 12,
    except that `verify` returns `{ webTools: [] }` only for the value of a `MODEL_PROBE_CREDENTIAL` env var,
    and null for anything else.
    While that var is unset,
    `verify` refuses everything,
    so the route answers 401,
    which is what Step 6 expects.
  - For the probe,
    set `MODEL_PROBE_CREDENTIAL` on `ca-factory-control` to a fresh random value.
    Run `spike/sdk-oauth.ts` from Task 2 as one execution of `caj-factory-cell`,
    with the two `cellModelEnv` variables pointing at `https://<app>/internal/model` and that value as the credential.
    Remove `MODEL_PROBE_CREDENTIAL` from the app once Step 9 is done.
  - Expected:
    `subtype: "success"`.
  - If the SDK refuses the token,
    run `claude -p "Reply with the word ready." --output-format json` in the same image.
    Record which one works.
    §14 already names the headless CLI as the fallback.
- [ ] **Step 9:
  Sandbox egress probe in Azure.**
  Run `spike/sdk-oauth.ts sandbox` in the same job,
  with the same two variables as Step 8.
  - Expected:
    example.com blocked,
    api.github.com allowed.
  - If the result is `error_during_execution` because bubblewrap can't start in Container Apps,
    record that.
    The egress allowlist then needs another mechanism,
    which is a pending decision.
  - **Test database (PBI 22).**
    This probe needs PBI 22 merged,
    and a cell image built from it that `deploy.yml` has pushed.
    Before that,
    `startTestDb` always starts a Testcontainers Postgres and the image has no Postgres binaries,
    so the test fails for lack of a Docker daemon,
    which says nothing about Container Apps.
    The backlog sets no order between PBI 19 and PBI 22.
    If PBI 19 runs first,
    record this probe as pending and run it as part of PBI 22.
    In one more execution of the job,
    clone this repo at `main` into a fresh directory,
    run `npm ci` there,
    as a cell's own checkout does,
    then run `node --test src/store/items.test.ts`.
    The image alone can't run it,
    because it carries no `db/migrations`,
    which `migrate` reads,
    and no dev dependencies.
    Expected:
    every test runs and passes,
    none skipped,
    so `startTestDb` can start its own server in Container Apps.
    If the sandbox started above,
    also have the agent run the same command from its Bash,
    and record whether it can start a server inside the sandbox.
    A failure there limits only the agent's own test runs,
    because the engine runs the gates outside the sandbox (Global Constraints).
    `spike/sdk-oauth.ts` has only its two fixed prompts and sets no `cwd`,
    so before that run it gains a third mode,
    `sandbox-db <dir>`.
    Its prompt runs `node --test src/store/items.test.ts`,
    its `cwd` is `<dir>`,
    the clone,
    and it takes the same options as `sandbox`.
  - **The factory's database (PBI 22).**
    In one more execution,
    request an Entra token for `https://ossrdbms-aad.database.windows.net/.default`,
    the scope `createPool` uses (Task 4),
    as `id-factory-cell`,
    then connect to `psql-factory-<uniqueString>` with it.
    Expected:
    the token request succeeds and the connection fails with an authentication error.
    A failed token request doesn't count as a pass,
    because it shows only that the identity is missing.
- [ ] **Step 10:
  Job override probe.**
  Start one `caj-factory-migrate` execution with `--image` and `--args`,
  then read its resolved template with `az containerapp job execution show`.
  Record whether the job's env vars survived,
  such as the identity client id and the Postgres host.
  The az reference says only that `--image` starts "a job with different image and configurations" ([az containerapp job](https://learn.microsoft.com/en-us/cli/azure/containerapp/job)).
  If the env is dropped,
  add `--env-vars` for those values to both calls in Step 3 and Task 20.
- [ ] **Step 11:
  Record results** in `docs/superpowers/spikes/2026-11-phase-0-platform.md`.
  Give each probe its expected result,
  its actual result and the evidence:
  a command,
  a screenshot path or a delivery id.
  If Step 5,
  7 or 8 fails,
  stop and raise it,
  because the spec's §11 changes before Task 20 starts.
- [ ] **Step 12:
  Commit** `chore: platform baseline and phase 0 platform tests`.

---

### Task 20: Deploy to Azure and run live there

Phase 0b's exit.
The same factory,
now on the platform Task 19 built.

**Files:**
- Modify:
  `deploy.yml`,
  so an empty `control_image` gives the app `control:<sha>` in place of the spike image
- Modify:
  `docs/superpowers/runbooks/phase-0.md`

- [ ] **Step 1:
  Deploy through `deploy.yml` with `control_image` empty,** which still gives the app the spike image (Task 19 Step 3),
  so the migrate and cell jobs get the real images while no Azure control plane polls the shared board or starts a cell.
  If Task 19 Step 5 recorded principal header names other than the two `identify` reads,
  fix `identify` first.
  Then seed yourself as the first owner and product owner through the migrate job:
  `az containerapp job start -n caj-factory-migrate -g rg-software-factory-aue --container-name migrate --command node src/store/migrate-cli.ts --args seed-owner provider=microsoft subject=<id> email=<you> github-login=<login> product-owner`.
  The words after `--args` carry no leading dashes,
  because az would read a dash-prefixed word as its own option and reject the call.
  Confirm the execution succeeded.
  The spike app has no allowlist,
  so the sign-in check waits for Step 2.6.
  Take the subject id from the Task 19 Step 5 spike record.
- [ ] **Step 2:
  Move the factory to Azure.**
  The Azure database starts empty,
  so nothing in flight may cross over.
  1. In the local dashboard,
     set drain.
     Wait until every local item is Done,
     Failed,
     Abandoned,
     NotReady,
     Eligible or Queued,
     so none is InProgress,
     SignOff,
     NeedsInput,
     InReview or Accepted and no PR is open.
     A held or stopped item is Failed and counts as settled.
     A drain ends each cell at its next stage boundary and leaves the item Queued at its run's next stage (PBI 379),
     and nothing starts while it's set,
     so the drain can't finish such an item:
     a Queued item whose open run has a `stage_run` row is still in flight.
     Crossing over gives it up on purpose:
     Step 4 deletes its branch with the stages it already passed,
     and the Azure factory builds it again from run 1,
     paying for those stages a second time.
     To keep that work instead,
     clear the drain so those items are claimed again,
     and set it again once they reach one of the settled states above.
     While it's cleared other Queued items can start too,
     so remove the `factory` label from any you don't want started first.
  2. Record the local `/phase0` report in the runbook:
     merged factory PRs and cost per item.
     That's Phase 0a's share of the exit count,
     because Azure's `/phase0` reads only Azure's database.
  3. Stop `aspire run`.
  4. Delete every remote `factory/pbi-*` branch.
     No PR is open,
     and the Azure factory numbers its runs from 1,
     so an old branch would collide with its first run.
  5. Remove the `factory` label from any open Failed or Abandoned item you don't want rebuilt from scratch.
     Done items are closed,
     and `listEligible` skips closed items (Task 6).
  6. Merge the `deploy.yml` change from Files,
     then run `deploy.yml` again with `control_image` empty,
     so the app gets the real control image.
     Sign in,
     and confirm you get past the no-access page as owner and product owner.
     Expected after that:
     the same flow as Task 18 Step 3,
     plus sign-off by a `/approve` comment,
     now that the webhook is on.
- [ ] **Step 3:
  Test the five overrides in Azure.**
  Repeat Task 18 Step 4 against the deployed factory.
  The kill switch must stop every job execution within a minute.
- [ ] **Step 4:
  Extend the runbook** with the Azure deploy,
  the migrate job,
  the cutover above and the exit criteria:
  10 merged factory PRs,
  counted as the 0a figure from Step 2 plus Azure's `/phase0`,
  cost per item,
  and your verdict on the shadow tiers.
- [ ] **Step 5:
  Commit** `docs: phase 0b runbook and first Azure live run`.

---
## Out of scope for Phase 0

These come from spec §13 Phases 1 to 3,
and nothing here builds them:
- stages 9 to 11,
  Increment records and stage 10's post-merge verification on main;
- an enforced `risk-approval` check and the `approval` table;
- budget caps,
  the Inbox and the Cost view;
- quarantine,
  adaptive and advised WIP,
  and Azure DevOps adapters.

The SOP file's `budget` block is recorded but not enforced,
apart from the wall clock.
