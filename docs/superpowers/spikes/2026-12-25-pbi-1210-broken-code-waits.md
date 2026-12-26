# #1210: the changed checks that catch broken code only once a wait gives up

The #1210 feature says that code a changed check catches only after a wait for an outcome gives up, at 60 real
seconds or more, runs in no scenario, because it would hold up every run of the suite. The pull request shows each
such case instead, with the output of the changed check run once against code broken that way. This file is that
output. Each case was run once on 2026-12-25 against the branch `factory/pbi-1210-r1` at 23d4ae1, with the breakage
shown applied to the working tree and taken out again afterwards. None of the breakage is committed.

All five fail on the check of the behaviour, with the message saying what the code didn't do, once the wait gives
up after 90 real seconds.

## #634: the worker leaves the item's claim in place after the cell's failed report, until the lease runs out

Breakage: the cell API no longer ends the claim when it gets a failed report that ends the claim.

```diff
-    if (status === "failed" && body.endsClaim === true && !(await overridesOver(deps, c, run, now)).stopRun) {
+    if (false /* broken for #1210 evidence: the claim waits for its lease */ && status === "failed" && body.endsClaim === true && !(await overridesOver(deps, c, run, now)).stopRun) {
```

`BDD_WORKERS=1 npm run bdd -- --name "A green attempt whose push is rejected ends the claim at once" features/pbi-634-push-failure-ends-claim.feature`

```
Failed scenarios:
  1) A green attempt whose push is rejected ends the claim at once # features/pbi-634-push-failure-ends-claim.feature:21
       And after that failed report, item 482 is no longer InProgress, with the clock not moved on since # features/steps/pbi-634.steps.ts:417
           AssertionError [ERR_ASSERTION]: item 482 was still InProgress after the cell's failed report of green's attempt 1, when the wait gave up
               + expected - actual
           
           
               at World.<anonymous> (features/steps/pbi-634.steps.ts:420:10)
               at process.processTicksAndRejections (node:internal/process/task_queues:104:5)

8 hooks (8 passed)
1 scenario (1 failed)
43 steps (39 passed, 3 skipped, 1 failed)
1m 35.124s (1m 31.772s executing your code)

```

## #290: the BFF keeps the API's stream open after the browser closes its own

Breakage: the BFF neither passes the browser's leaving on to its fetch from the API nor lets the browser's cancel
reach the API's stream.

```diff
-      r = await doFetch(to, { ...init, redirect: "manual", signal: AbortSignal.any([timer.signal, c.req.raw.signal]) });
+      r = await doFetch(to, { ...init, redirect: "manual", signal: timer.signal }); // broken for #1210 evidence: the browser leaving no longer reaches the API
+    if (streaming && body) {
+      // broken for #1210 evidence: the browser leaving doesn't cancel the API's stream
+      const reader = body.getReader();
+      body = new ReadableStream({ async pull(ctl) { const { done, value } = await reader.read(); if (done) ctl.close(); else ctl.enqueue(value); }, cancel() {} });
+    }
```

`BDD_WORKERS=1 npm run bdd -- --name "The API's stream stays open while the browser listens, and closes when the browser leaves" features/pbi-290-bff-webhooks-and-events.feature`

```
Failed scenarios:
  1) The API's stream stays open while the browser listens, and closes when the browser leaves # features/pbi-290-bff-webhooks-and-events.feature:149
       And the API's stream to the BFF closes once the browser has closed its own, though the API would hold it open # features/steps/pbi-290.steps.ts:474
           AssertionError [ERR_ASSERTION]: the API's stream to the BFF was still open when the wait gave up, 90 seconds after the browser closed its own
               + expected - actual
           
               -false
               +true
           
               at World.<anonymous> (features/steps/pbi-290.steps.ts:480:10)

8 hooks (8 passed)
1 scenario (1 failed)
42 steps (41 passed, 1 failed)
2m 27.244s (2m 18.055s executing your code)

```

## #649: the BDD command never stops a run whose workers have all gone quiet

Breakage: the watchdog's idle clock never says the run is idle.

```diff
-    return this.now() - this.last >= this.windowMs();
+    return false; // broken for #1210 evidence: the run is never stopped
```

`BDD_WORKERS=1 npm run bdd -- --name "Every worker blocks with no output, so the runner stops them all once the idle window elapses" features/pbi-649-bdd-run-never-hangs.feature`

```
Failed scenarios:
  1) Every worker blocks with no output, so the runner stops them all once the idle window elapses # features/pbi-649-bdd-run-never-hangs.feature:67
       Then the command ends by itself, stopped by its own watchdog # features/steps/pbi-649.steps.ts:544
           AssertionError [ERR_ASSERTION]: the command was still running when the test killed it at the wait's limit:
           
           > bdd
           > node scripts/bdd.ts
           
           npm run bdd: the watchdog stops the run after an idle window of 3 seconds in which no worker produces output and no scenario finishes (BDD_IDLE_SECONDS), and after 600 seconds while the suite loads, before its first scenario starts.
           ..................
               + expected - actual
           
               -false
               +true
           
               at World.<anonymous> (features/steps/pbi-649.steps.ts:546:10)

8 hooks (8 passed)
1 scenario (1 failed)
42 steps (38 passed, 3 skipped, 1 failed)
2m 4.314s (2m 0.084s executing your code)

```

## `src/bdd/run.test.ts`: the BDD command never stops a run that has gone quiet for the idle window

Breakage: the same as #649's, the watchdog's idle clock never says the run is idle.

`node --test --test-name-pattern="goes quiet for the idle window" src/bdd/run.test.ts`

```
✖ failing tests:

test at src/bdd/run.test.ts:119:1
✖ a run that goes quiet for the idle window is stopped, with every process under it, and exits non-zero (90003.35063ms)
  AssertionError [ERR_ASSERTION]: the run was still running 90 seconds on, so the watchdog never stopped it
  + actual - expected
  
  + 'still running'
  - 124
  
      at TestContext.<anonymous> (src/bdd/run.test.ts:138:12)
      at async Test.run (node:internal/test_runner/test:1409:7)
      at async startSubtestAfterBootstrap (node:internal/test_runner/harness:387:3) {
    generatedMessage: false,
    code: 'ERR_ASSERTION',
    actual: 'still running',
    expected: 124,
    operator: 'strictEqual',
    diff: 'simple'
  }

```

## `src/bff/app.test.ts`: the BFF keeps the API's stream open after the browser leaves

Breakage: the same as #290's, in `src/bff/app.ts`.

`node --test --test-name-pattern="an event stream to the API closes when the browser leaves" src/bff/app.test.ts`

```
✖ failing tests:

test at src/bff/app.test.ts:544:1
✖ an event stream to the API closes when the browser leaves (90387.953885ms)
  AssertionError [ERR_ASSERTION]: once the browser left, the stream was closed by no one recorded
  + actual - expected
  
  + undefined
  - 'caller'
  
      at TestContext.<anonymous> (src/bff/app.test.ts:573:12)
      at async Test.run (node:internal/test_runner/test:1409:7)
      at async startSubtestAfterBootstrap (node:internal/test_runner/harness:387:3) {
    generatedMessage: false,
    code: 'ERR_ASSERTION',
    actual: undefined,
    expected: 'caller',
    operator: 'strictEqual',
    diff: 'simple'
  }

```
