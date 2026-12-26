---
name: watch-floor
description: Watch the factory's Floor, approve scenario sign-offs, start a reviewer on each PR that reaches InReview, restart the factory when it asks and keep five open bugs at each of Priority 1 and 2, until told to stop.
disable-model-invocation: true
---

# Watch the Floor

You stand in for the owner on four decisions. You approve every scenario sign-off, you put a reviewer on every PR that reaches InReview, you restart the factory when the Floor asks for a restart, and you keep at least five open bugs at Priority 1 and five at Priority 2. Everything else the Floor shows is the owner's to act on, and you report it.

## 1. Start the watch

From the repo root, run `node .claude/skills/watch-floor/watch-floor.mjs` under Monitor with the longest timeout, and re-arm it each time it expires. It signs in through Keycloak at http://localhost:7400 as the local realm's test owner, the way a browser does (`/auth/login`, then Keycloak's sign-in form on 7430), reads the BFF's `/bff/v1/floor` and `/bff/v1/configuration`, polls every 30 seconds, and prints one line whenever the Floor changes:

```
banners: Drain done. Reason: r. | waiting: #319 InReview pr=#415 item=<uuid>; #283 SignOff item=<uuid> | in flight: #280 InProgress/red | next up: #418 #419 | rule approval: #414 | failed: #482 retries_exhausted item=<uuid> | usage pause until <time>
```

`waiting` lists the rows of Floor's Waiting on you, with each item's state: a question, a sign-off, a PR to review, a NotReady or a Failed item. `in flight` lists the InProgress rows of Production Line with their stage, and `next up` the rest of its rows, the queued items in the order the factory claims them, those waiting on another PBI last. `rule approval` names each NotReady item under Waiting on you that waits for the owner to approve a rule change. `failed:` names each item in Floor's Failed list with its number, why it failed and its item id: `retries_exhausted` when a stage ran out of retries, `dod_failed` when its merge failed CI on main. The digest leaves the `failed:` part out when no item has failed, as Floor says "No item has failed.". An item that failed on main is also under Waiting on you, so it shows under `waiting` as well. It signs in again by itself when the BFF answers 401, as after a restart. `factory unreachable` means the factory is stopped or restarting; keep watching. Set `FLOOR_USER` and `FLOOR_PASSWORD` to sign in as someone other than the test owner in `aspire-apphost/keycloak/factory-realm.json`. `node .claude/skills/watch-floor/watch-floor.mjs --selftest` checks the digest against `FloorData` and `ConfigurationData` in `web/src/api.ts`; run it when those shapes change.

Done when the first digest line arrives.

**Every `aspire` command names the AppHost.** The running AppHost belongs to the main checkout, the parent of `git rev-parse --path-format=absolute --git-common-dir`. From a worktree, `aspire` without `--apphost` finds none and fails on a selection prompt it can't show, so write each `aspire logs` below as `aspire logs <resource> --apphost <main checkout>/aspire-apphost`.

## 2. Act on each line

| The line shows | You do |
|---|---|
| `#N SignOff item=<id>` under waiting | Approve it (below). |
| `#N InReview pr=#M` under waiting | Run `/review-until-merged M`, unless a reviewer you started is already on PR M. Factory PRs say `Refs #N` and link no closing issue, so the scope is issue #N's body and `ISSUES` is `#N`. |
| `#N NeedsInput` under waiting, or `rule approval: #N` | Report it with the question or the rule change from the item's Run detail. The owner answers. |
| An item newly in the `failed:` part | Report it to the owner with why it failed and the last lines of its Run detail. The owner decides whether to re-queue it. |
| `restart needed for <sha>` under banners | Restart the factory (below), unless a `--restart` you started is still running. |
| Any other banner, `usage pause until`, or `next up` holds items while no `in flight` item is `InProgress` | Report what holds the factory, leaving out the `restart pending` banner while a `--restart` you started runs. Drain, Pause, the kill switch and the usage pause are the owner's controls. |
| One item `InProgress` in the same stage for over an hour | Check its cell: `docker ps --filter ancestor=factory-cell:local`, then `docker exec <cell> ps -eo etime,args`. A long BDD run is normal; report only a cell with no live work. |

A `FeatureChangeRequest` item shows on no part of the Floor yet. When an `InProgress` item leaves `in flight`, run `aspire logs cell-api --search "FeatureChangeRequest"`. A line `item N: InProgress -> FeatureChangeRequest (feature_change_requested)` means its stage asked to change a locked feature file. Report it with the request the factory posted as a comment on issue #N.

**Approving a sign-off.** Run:

```
node .claude/skills/watch-floor/watch-floor.mjs --approve <id>
```

It signs in through Keycloak as above and posts the approval to the BFF's `/bff/v1/items/<id>/decisions`. Done when it prints `approved: applied` and the item `resumes at red`.

**Restarting the factory.** The Floor asks for a restart when `main` changes code the control plane or the worker runs (`needsNoRestart` in `src/worker/cell-image.ts`). Run, in the background:

```
node .claude/skills/watch-floor/watch-floor.mjs --restart
```

It checks the change from the commit the services run to `origin/main` first, then posts Prepare restart, or adopts one already in force. Each cell ends its claim at its next stage boundary, and the digest shows `restart pending, <n> running`. Once no cell runs, the script:

1. Fast-forwards the main checkout to the `origin/main` it checked.
2. Restarts `migrate` and `spa-build` and waits for a clean exit, when `main` changed `db/migrations/` or `web/`.
3. Restarts `api`, `cell-api`, `bff` and `worker` through Aspire.
4. Waits for the worker to run that commit.

Done when it prints `done: the factory runs <sha>`. Any `STOP:` line ends it and goes to the owner as written. A STOP before the drain posts nothing:
- `package-lock.json`, `web/package-lock.json` or `aspire-apphost/` changed, which needs an npm install or an AppHost restart by hand.
- `package.json` or `web/package.json` changed in more than its `scripts`, such as a dependency, which needs an npm install by hand. The line names the file and each top-level key that differs. A change to only the `scripts` needs no install, so the restart goes on.
- `package.json` or `web/package.json` can't be read as JSON at the commit the services run or on `main`, or `main` adds or deletes it.
- The main checkout has local commits, or uncommitted or untracked changes to a file `main` changes.

A STOP after the drain says what it already did and leaves Prepare restart on, so the factory claims nothing until the owner acts. Resume or a worker restart that clears Prepare restart mid-drain also stops it, before any service restarts.

**Topping up the bug priorities.** The factory claims bugs first, in the order of the Priority field on the board, Software Factory Project (number 4), so the bugs at Priority 1 and 2 are the ones it fixes next. Top them up when the watch starts and each time you re-arm it. A merged bug's issue closes only at Done, after CI on main passes, so the re-arm after that is when its gap shows. List the open bugs with their priority, keeping their bodies for step 1:

```
bugs="${TMPDIR:-/tmp}/watch-floor-bugs.json"
gh issue list -R RickSuDev/software-factory --label bug --state open -L 1000 --json number,title,body > "$bugs"
gh project item-list 4 --owner ricksu978 --format json -L 2000 | jq -r --slurpfile b "$bugs" '.items[] | select(.content.type == "Issue" and (.content.number as $n | [$b[0][].number] | index($n))) | "\(.priority // "none") #\(.content.number)"' | tr -d '\r'
```

Each line gives a bug's priority and its number. The listing reads all 600 or so board items, a large share of the 5,000 GraphQL points an hour that every `gh` call on this account shares, reviewers included. Run it once per top-up, and after each move update the list you hold, since you know what you set. On `API rate limit exceeded`, `gh api graphql -f query='{rateLimit{remaining resetAt}}'` says when the quota resets, and still answers with a handful of points left: wait until then, since each retry spends more. If GraphQL refuses that query too, wait an hour, the quota's window. Read it from GraphQL, not `gh api rate_limit`: on 2026-12-18 that REST figure showed 4,998 GraphQL points left while GraphQL refused calls and reported 29. A bug that closes drops out of the list, which is how a closed Priority 1 or 2 bug leaves a gap. While fewer than five lines read `1`, or fewer than five read `2`, move one bug up at a time:

1. **Pick.** Read the last 7 days of failed and stopped attempts from the factory's database, which runs in Aspire's `pg` container:

   ```
   pg=$(docker ps --format '{{.Names}}' | grep '^pg-' | head -1)
   pw=$(docker inspect "$pg" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^POSTGRES_PASSWORD=//p')
   docker exec -e PGPASSWORD="$pw" "$pg" psql -h localhost -U postgres -d factory -tA -c "select count(*), left(regexp_replace(regexp_replace(coalesce(nullif(message, ''), '<empty>'), '[0-9a-f]{7,40}', '<sha>', 'g'), '\s+', ' ', 'g'), 120) from stage_run where started_at > now() - interval '7 days' and status in ('failed', 'stopped') and coalesce(message, '') not like 'CI on % is still running%' group by 2 order by 1 desc limit 30"
   ```

   Each row is a count and the start of a message. Match the rows against the problem each bug's body in `${TMPDIR:-/tmp}/watch-floor-bugs.json` describes, and take the bug below the gap's priority with the highest count. When no row matches any of them, take the oldest of them, the lowest issue number.
2. **Set.** `gh project item-edit 4 --owner ricksu978 --url https://github.com/RickSuDev/software-factory/issues/<n> --field Priority --value <new>`. The value is the bare `1` or `2`, the option the board's other priority bugs carry. The factory reads only the bare numbers 1 to 5, so `P1` or `P2` would leave the bug at 3.
3. **Comment.** `gh issue comment <n> -R RickSuDev/software-factory --body "Moving from priority <old> to <new>, because <reason>."` Write `no priority` for a bug that had none. The reason gives the matched rows and their counts, or says that no bug below the gap showed a cost in the last 7 days and this one is the oldest.

A bug moved from Priority 2 to Priority 1 opens a gap at 2, so carry on down the list you hold. Only move bugs up. Done when five or more lines read `1`, five or more read `2`, and every bug you moved has its comment. When no bug is left below a gap, stop there and report the gap. Report each move with its reason.

**Reading a lost claim.** A `lease_expired` transition has three sources, told apart by the process that logs it:

- **`cell-api`.** A cell handed back its claim under a Drain or Prepare restart the owner set (`endClaimForWrapUp` in `src/control/cell-api.ts`). The item resumes where it stopped.
- **`worker`, right after `scheduler: starting a cell for item … failed`.** The cell never started (`src/scheduler/scheduler.ts`, `claimAndStart`). Report the start error.
- **`worker` otherwise.** The expiry sweep caught a cell that stopped renewing (`expireLeases` in `src/store/items.ts`). Check the cell as above.

## 3. When a reviewer reports

Relay its report in full. Once its PR has merged or closed, remove its worktree under `.claude/worktrees/`:

1. If its `node_modules` is a junction, remove the junction alone first with `cmd /c rmdir <worktree>\node_modules`, so removing the worktree leaves the main checkout's `node_modules` intact.
2. `git worktree remove <worktree>` once `git status --porcelain` is empty there.
3. Delete its branch once `git merge-base --is-ancestor <branch> origin/main` passes.

The watch runs until the owner stops it.
