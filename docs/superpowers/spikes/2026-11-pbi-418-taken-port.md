# PBI 418: the BFF's taken port, cause and other callers

## Cause

CI failed twice on run 45646806738, at 52551a6. At that commit `freePort` in `features/steps/pbi-288.steps.ts`
bound port 0 on 127.0.0.1, so it drew from Linux's ephemeral range (32768-60999). The fake provider
(`features/fixtures/pbi-288-provider.ts`) draws from the same range with `listen(0, "127.0.0.1")`. Another worker's
provider could take the port between the step picking it and the BFF binding it. The BFF then exited on EADDRINUSE,
and `startBff` counted the provider's answer on that port as the BFF being up. That explains the first failure.

The second failure, "alice's browser's cookie names no session row", fits the same race in a different way: if another
worker's BFF is answering on the port, alice's browser gets a session from that BFF and its database, and this
scenario's database has no row for it. This is an inference from the symptom. Without the run's logs it isn't proven,
and no second cause has been found.

Since dddd8fa (#417), `freePort` (`src/bdd/ports.ts`) picks between 20000 and 32767, below the ephemeral range, so a
provider's `listen(0)` can no longer take a BFF's port. The race that remains is two workers' `freePort` calls landing
on the same port. `startOnPort` handles that: it moves to another port on EADDRINUSE, and it counts the BFF as up only
when the BFF it started says it listens on that port, is still running, and the port answers.

## Other callers

These step files call `freePort(` or `listen(0`. The question for each one is whether it starts a child process on a
picked port and trusts any answer there.

- pbi-133: Postgres container published on a picked host port. Docker fails if the port is taken, so no answer is trusted. No gap.
- pbi-154, pbi-16, pbi-209: in-process `listen(0)` servers only. No gap.
- pbi-157: spawns a worker process, but not on a picked port. No gap.
- pbi-171: in-process `listen(0)` fakes, and spawns migrate-cli, which doesn't listen. No gap.
- pbi-222: spawns `src/main.ts` on the scenario's ports and waits for its own "The control plane answers on port" log line, not just any answer. On a taken port it fails loudly and doesn't retry. Not the same gap, though it can still flake.
- **pbi-223: same gap.** It spawns the egress proxy on `freePort()` with `stdio: "ignore"` and counts it as up as soon as `listening(c.proxyPort)` succeeds. Another worker's server on that port would pass for the proxy. Needs a PBI; it could reuse `startOnPort`.
- pbi-223 (API and cell API), pbi-224, pbi-284: start `startApi` or `serveCellApi` in-process on a picked port. A taken port rejects `listen` with EADDRINUSE, a loud failure, and no answer is trusted. No gap.
- pbi-33: the gateway listens inside a container on a private Docker network, so other workers can't share the port. No gap.
- pbi-390: binds fixed ports on purpose ("another program already listens") and retries on EADDRINUSE. No gap.
- pbi-278, pbi-289: go through pbi-288's `startBff`, which this PR fixes.
