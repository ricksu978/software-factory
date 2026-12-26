// The BDD suite's memory budget (#661). Some scenarios start a nested suite or factory run of their own, and before
// this the memory those runs took added up in the test process, so the full suite could outgrow a cell limited to
// 2 CPUs and 4 GiB of memory. Now every nested run runs in a child process of its own with an explicit heap cap
// (src/bdd/nested-runs.ts), and this file holds the limits the harness holds the run to and what it records.
//
// What it measures:
// - "The test process" is the cucumber-js process `npm run bdd` starts (src/bdd/run.ts). cucumber-js runs its workers
//   as threads of that one process, so its resident memory is every worker's together. Its child processes are every
//   process under it: each nested run's child, and anything that child starts.
// - The run's peak is the highest resident memory of the test process and its child processes together, sampled every
//   SAMPLE_MS from /proc while cucumber-js runs: the test process's whole resident memory, and each child process's
//   proportional share of the pages it holds (sample below). A run whose peak reaches the budget, MEMORY_BUDGET_BYTES,
//   fails, except on GitHub Actions, where it only says so (enforcesBudget below).
// - Each scenario's growth is the test process's resident memory just after the scenario less just before it, which
//   features/support/memory.ts reads in a hook that runs before every other Before hook and one that runs after every
//   other After hook.
//
// `npm run bdd` writes what it measured to MEMORY_RECORD: the budget, the peak, which processes the peak counts, the
// scenarios running at the peak, each scenario's growth and nested runs, and any process killed for running out of
// memory.
import { readdirSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";

const MIB = 1024 ** 2;

/**
 * The suite's memory budget: 3584 MiB, half a GiB under a cell's 4 GiB limit, so a run that reaches it fails on its own
 * verdict before the kernel's out-of-memory killer ends it without one. A run whose peak resident memory, the test
 * process and its child processes together, reaches it fails, naming the budget, the peak and the scenarios running at
 * the peak.
 */
export const MEMORY_BUDGET_BYTES: number = 3584 * MIB;

/** The environment variable that sets the budget, in MiB, in place of MEMORY_BUDGET_BYTES, as a practice run does. */
export const MEMORY_BUDGET_ENV = "BDD_MEMORY_BUDGET_MIB";

/**
 * The threshold for a nested-run scenario: 384 MiB. A nested-run scenario is one that started a nested run through
 * src/bdd/nested-runs.ts. The threshold measures how far that scenario grows the test process's resident memory, from
 * just before the scenario to just after it. A nested-run scenario that grows it by more fails, naming the threshold,
 * the increase it measured and the scenario, wherever the run is held to its budget. On GitHub Actions, which reports
 * the budget without enforcing it, the harness reports the growth the same way and the scenario keeps its result
 * (growthVerdict below). A nested run's memory belongs in its own child process, so the test
 * process should grow by little more than its own bookkeeping. cucumber-js's worker threads run other scenarios in the
 * same process at the same time, and their growth lands in the same measure: over a scenario that runs for minutes on a
 * CI runner, the other threads' warm-up alone took the test process past the threshold (#661). So the increase leaves
 * out what the other worker threads' own V8 isolates, their heaps and what their objects own outside them, grew by
 * over the scenario, as each thread tells the others every second (features/support/memory.ts). What the scenario's
 * own thread keeps, as of a nested run whose output it holds, still counts in full.
 */
export const NESTED_GROWTH_THRESHOLD_MIB: number = 384;

/**
 * The heap cap each nested run's child process starts with unless its step asks for its own: 1536 MiB, below the
 * cell's 4 GiB, as --max-old-space-size in its NODE_OPTIONS, so every Node process the nested run starts has it too,
 * whatever cap the test process itself was started with.
 */
export const NESTED_HEAP_CAP_MIB = 1536;

/**
 * How many nested copies of the suite may run at once on a machine whose memory limit is `limitBytes`: 1 up to 6 GiB,
 * 2 above it (features/support/nested-runs.ts's NESTED_SLOTS). The owner's run of the full suite in a cell limited
 * to 2 CPUs and 4 GiB was killed for memory with 2: two of #990's scenarios each ran a nested suite at once, about
 * 1 GiB each, beside a test process of about 1.6 GiB, and the peak reached 3786.5 MiB. With one at a time the test
 * process's own peak, about 2 GiB, and one nested run fit under the budget. The factory's cells get exactly 6 GiB
 * (src/scheduler/launcher.ts) and are held to the same budget, with the same 2 workers, so they get 1 too: the 4 GiB
 * runs, which peaked at 3436.4 and 3341.7 MiB with one slot, left too little for a second nested run, and no full run
 * in a 6 GiB cell with 2 has been shown to stay under the budget. CI's runners have more than 6 GiB, so they keep 2.
 */
export function nestedSlotsFor(limitBytes: number): number {
  return limitBytes <= 6 * 1024 * MIB ? 1 : 2;
}

/**
 * The memory this process may use: the lower of the machine's memory and its cgroup's limit, as a container started
 * with `--memory 4g` sees it in /sys/fs/cgroup/memory.max (cgroup v2) or memory.limit_in_bytes (cgroup v1).
 */
export function memoryLimitBytes(read: (path: string) => string = (p) => readFileSync(p, "utf8")): number {
  let limit = totalmem();
  for (const path of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    let text: string;
    try {
      text = read(path).trim();
    } catch {
      continue;
    }
    const n = Number(text);
    if (/^\d+$/.test(text) && n > 0) limit = Math.min(limit, n);
  }
  return limit;
}

/**
 * The names of the suite's scenarios that start a nested suite or factory run, each through src/bdd/nested-runs.ts: a
 * run of the suite's own scenarios, or a run of the factory's workers. They're the scenarios whose record in a full run's
 * memory record holds such a nested run, with a Scenario Outline's rows under the names their examples give them.
 * #390's, #419's, #468's and #486's scenarios start nested runs too, through startNestedRun, but of small practice
 * projects of their own rather than of the suite, and #661's own scenarios start practice runs to measure this harness,
 * so none of those is listed. Later items' checks that run other items' scenarios through startNestedRun, such as
 * #990's, #997's and #1072's, aren't listed either, so #661's @ac-1 practice run, which runs every listed scenario, still
 * fits a cell's time limit. Their nested runs still get the heap cap, and features/support/memory.ts's checks still
 * apply to them. src/bdd/memory.test.ts checks that each name is a scenario of the suite.
 */
export const NESTED_RUN_SCENARIOS: readonly string[] = [
  // #157: the workers of #157's own scenarios, in its worker host, and its worker run as a process of its own.
  "A second worker claims no item while the first one runs",
  "A second worker polls no board and asks the readiness judge nothing",
  "The second worker's log says it is standing by for the running worker",
  "A standby stays idle through several retries while the first worker keeps running",
  "Three workers started together leave exactly one working",
  "The standby starts work within 30 seconds of the first worker stopping",
  "The standby polls the board within 30 seconds of the first worker stopping",
  "The standby takes over when the first worker's session ends without a clean stop",
  "After a takeover, a worker started later stands by for the new holder",
  "The process exits with a failure code so the platform restarts it",
  "When the working worker loses its lock connection, the standby takes over within 30 seconds",
  // #283: #396 runs of other items' scenarios.
  "PBI 19's scenario \"A dashboard POST from another origin gets 403 and changes nothing\" signs in at the test sign-in provider, and passes",
  "PBI 19's scenario \"A dashboard POST from the dashboard's own origin goes through\" signs in at the test sign-in provider, and passes",
  "PBI 19's scenario \"A product owner's /approve comment signs off exactly as the dashboard button does\" signs in at the test sign-in provider, and passes",
  "PBI 19's scenario \"Floor shows each not-ready item with the lines it failed\" signs in at the test sign-in provider, and passes",
  "PBI 19's scenario \"Floor shows the next ten items the factory would take\" signs in at the test sign-in provider, and passes",
  "PBI 19's scenario \"Floor shows what waits on the owner, oldest first\" signs in at the test sign-in provider, and passes",
  "PBI 19's scenario \"Only allowlisted people get past sign-in\" signs in at the test sign-in provider, and passes",
  "PBI 89's scenario \"/phase0 shows an item that merged twice as two rows\" signs in at the test sign-in provider, and passes",
  "PBI 89's scenario \"An operator's hold from the dashboard takes effect on the scheduler's next tick\" signs in at the test sign-in provider, and passes",
  "PBI 89's scenario \"An override with an empty reason gets 400\" signs in at the test sign-in provider, and passes",
  "PBI 89's scenario \"Floor shows an in-flight item's last agent message, cut to 500 characters\" signs in at the test sign-in provider, and passes",
  "PBI 89's scenario \"Re-queue needs a reason, and moves a Abandoned item back to Queued\" signs in at the test sign-in provider, and passes",
  "PBI 89's scenario \"Re-queue needs a reason, and moves a Failed item back to Queued\" signs in at the test sign-in provider, and passes",
  "PBI 89's scenario \"Run detail shows each scenario's red and green verdicts and links each stage's transcript\" signs in at the test sign-in provider, and passes",
  "A stranger who signs in at the provider is still refused in PBI 19's scenarios",
  "PBI 19 still checks that Azure's sign-in headers alone sign nobody in",
  // #376: `npm run bdd:repeat`.
  "Every run passes, so the script exits 0",
  "Some runs fail, so the script exits non-zero and names each run that failed",
  "A failed run doesn't stop the runs after it",
  "Only the named scenario runs",
  "A name that matches no scenario fails, because no run passed",
  "A run count that isn't a whole number above zero is refused, and nothing runs",
  "The takeover scenario passes on each of 3 runs back to back",
  "The second worker scenario passes on each of 3 runs back to back",
  "The takeover scenario fails on every run when the standby never takes over",
  // #435: `npm run bdd:repeat` on #435's scenarios.
  "The takeover passes on each of 3 runs back to back when the first worker hears of its lost lock late",
  // #571: `npm run bdd:repeat`, and a dry run of the suite.
  "The takeover scenario fails on each of 3 runs when the first worker keeps working without the lock",
  "The takeover scenario fails on each of 3 runs under the fault in CI's conditions",
  "A run that passes because the news got through names the way it came",
  "Only the run that passed names how the first worker heard",
  "The first-keeps-working scenario is no longer kept out of CI",
  // #581: `npm run bdd:repeat` in CI's conditions.
  "The takeover log scenario passes on each of 3 runs back to back in CI's conditions",
  "The takeover log scenario fails on every run when the standby never takes the lock",
  "The takeover log scenario fails on every run when the standby takes the lock but its scheduler never claims H",
  // #798: `npm run bdd:repeat` as CI runs it.
  "The standby takeover scenario passes on each of 3 runs back to back, as CI runs it",
  "A repeated run that fails because the lock was still held shows that reason in the script's report",
  // #829: `npm run bdd:repeat` on the scenario whose cucumber worker dies.
  "The scenario passes on each of 3 runs in a row while another process takes each port a BFF frees",
  "The scenario passes on each of 3 runs in a row beside the rest of the suite, as CI runs it",
];

/**
 * The sample list (#1285): the names of at most four of NESTED_RUN_SCENARIOS that CI's practice run of nested-run
 * scenarios runs together, in #1285's @ac-3. #661's @ac-1 runs every one of NESTED_RUN_SCENARIOS together, which took one
 * of CI's test jobs over 10 minutes, so it's tagged @local and the owner runs it. The sample is the four with the highest
 * memory peaks: each scenario on NESTED_RUN_SCENARIOS ran alone, at commit ad07756, as `BDD_WORKERS=1 node scripts/bdd.ts
 * --name "^<name>$" --tags "not @local"` on Linux (WSL2, 18 CPUs, 23 GiB), and the peak is `peakBytes` from its
 * reports/bdd-memory.json:
 * - #829's "beside the rest of the suite", 1636.3 MiB;
 * - #829's "another process takes each port a BFF frees", 1614.5 MiB;
 * - #798's "lock was still held shows that reason", 1278.9 MiB;
 * - #376's "standby never takes over", 1272.2 MiB.
 * The next ones are within a few MiB of the fourth: #376's "takeover scenario passes", 1272.1 MiB, and #798's "standby
 * takeover", 1271.4 MiB. Four more peaked between 1256 and 1270 MiB, and the other 39 stayed under 1240 MiB. Measure
 * them again when NESTED_RUN_SCENARIOS changes. src/bdd/memory.test.ts checks that each name is a scenario of the suite and on
 * NESTED_RUN_SCENARIOS, and that there are four at most.
 */
export const NESTED_RUN_SAMPLE: readonly string[] = [
  "The scenario passes on each of 3 runs in a row beside the rest of the suite, as CI runs it",
  "The scenario passes on each of 3 runs in a row while another process takes each port a BFF frees",
  "A repeated run that fails because the lock was still held shows that reason in the script's report",
  "The takeover scenario fails on every run when the standby never takes over",
];

/** Where `npm run bdd` writes the run's memory record, from the directory it runs in. */
export const MEMORY_RECORD = "reports/bdd-memory.json";

/**
 * The setting that names the directory where the test process writes what it records of each scenario, as
 * "<pid>:<directory>", where pid is the `npm run bdd` process's own. Only a process whose parent that is, the run's own
 * cucumber-js, writes there, so a nested cucumber-js that inherits the setting doesn't write its scenarios into the
 * outer run's record.
 */
export const RUN_MEMORY = "BDD_RUN_MEMORY";

/** The directory `env`'s RUN_MEMORY names, when this process is the run's own test process. */
export function runMemoryDir(env: NodeJS.ProcessEnv, parent = process.ppid): string | undefined {
  const m = /^(\d+):(.+)$/.exec(env[RUN_MEMORY] ?? "");
  return m && Number(m[1]) === parent ? m[2] : undefined;
}
/** The file in that directory, one JSON line per scenario as it starts and another as it finishes. */
export const SCENARIO_LINES = "scenarios.ndjson";

/** How often `npm run bdd` samples the resident memory of the test process and its child processes. */
export const SAMPLE_MS = 200;

/** A nested run a scenario started, as the memory record holds it. */
export type NestedRunRecord = {
  pid: number;
  /** The heap cap the child process started with, from its --max-old-space-size, or null when it started with none. */
  heapCapBytes: number | null;
  startedAt: number;
  /** When the child process exited, or null when it never did on its own. */
  exitedAt: number | null;
};

/** A scenario of the run, as the memory record holds it. */
export type ScenarioMemory = {
  name: string;
  startedAt: number;
  finishedAt: number;
  /** The test process's resident memory just before the scenario and just after it. */
  rssBeforeBytes: number;
  rssAfterBytes: number;
  /** How far the other worker threads' own isolates grew while the scenario ran (othersGrowth), when any did. */
  othersGrowthBytes?: number;
  nestedRuns: NestedRunRecord[];
};

/** What `npm run bdd` records about the run's memory, in MEMORY_RECORD. */
export type MemoryRecord = {
  budgetBytes: number;
  /** The processes the peak counts: "test process" and "child processes" together. */
  counted: string[];
  testPid: number;
  /** The test process's own resident memory as the run started, and its highest during the run. */
  testProcessStartBytes: number;
  testProcessPeakBytes: number;
  /** The highest resident memory of the test process and its child processes together. */
  peakBytes: number;
  /** The scenarios running at that peak. */
  peakScenarios: string[];
  /** The processes of the run killed for running out of memory. */
  oomKills: { pid: number; scenario: string | null }[];
  scenarios: ScenarioMemory[];
};

/** A line the test process writes of a scenario: as it starts, and again, in full, as it finishes. */
export type ScenarioLine =
  | { event: "start"; id: string; name: string; startedAt: number }
  | { event: "finish"; id: string; scenario: ScenarioMemory; oomKills: { pid: number; scenario: string | null }[] };

/** One sample: when, the test process and its child processes together, and the test process alone. */
export type Sample = { at: number; totalBytes: number; testBytes: number };

/** A size as the harness writes it: "<n> MiB", with one decimal unless it's whole. */
export function size(bytes: number): string {
  const m = bytes / MIB;
  return `${Number.isInteger(m) ? m : m.toFixed(1)} MiB`;
}

/** The budget `env` sets in MEMORY_BUDGET_ENV, in bytes, or MEMORY_BUDGET_BYTES; an error when it sets one that isn't a size. */
export function budgetFrom(env: NodeJS.ProcessEnv): { bytes: number } | { error: string } {
  const raw = env[MEMORY_BUDGET_ENV]?.trim();
  if (raw === undefined || raw === "") return { bytes: MEMORY_BUDGET_BYTES };
  if (!/^\d+(\.\d+)?$/.test(raw) || Number(raw) <= 0) {
    return { error: `${MEMORY_BUDGET_ENV} is ${JSON.stringify(env[MEMORY_BUDGET_ENV])}: the memory budget must be a number of MiB above zero, or unset for ${size(MEMORY_BUDGET_BYTES)}.` };
  }
  return { bytes: Math.round(Number(raw) * MIB) };
}

// ---- processes, from /proc ----

/** Each process's parent, from /proc, or an empty map where there's no /proc. */
function parents(): Map<number, number> {
  const out = new Map<number, number>();
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const stat = readFileSync(`/proc/${e}/stat`, "utf8");
      out.set(Number(e), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
    } catch {
      // gone
    }
  }
  return out;
}

/** `root` and every process under it. */
export function processTree(root: number): number[] {
  const byParent = new Map<number, number[]>();
  for (const [pid, ppid] of parents()) byParent.set(ppid, [...(byParent.get(ppid) ?? []), pid]);
  const out: number[] = [];
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift()!;
    if (out.includes(pid)) continue;
    out.push(pid);
    queue.push(...(byParent.get(pid) ?? []));
  }
  return out;
}

/** The resident memory of `pid`, in bytes, or 0 when it's gone or there's no /proc. */
export function rssOf(pid: number): number {
  try {
    const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}

/**
 * The proportional resident memory of `pid`, in bytes: its resident pages, each page it shares with other processes
 * counted by its share. The resident memory of `pid` where the kernel gives no proportional count.
 */
export function pssOf(pid: number): number {
  try {
    const m = /^Pss:\s+(\d+)\s+kB/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"));
    if (m) return Number(m[1]) * 1024;
  } catch {
    // no proportional count here
  }
  return rssOf(pid);
}

/**
 * A sample of `testPid` and every process under it. The test process counts its whole resident memory, and each child
 * process its proportional resident memory. Every nested run is a Node process with the same binary and libraries, and
 * summing their whole resident memory counted those shared pages once per process, where a cell's memory limit counts
 * each page once. A page a child shares with the test process still counts in full on the test process's side.
 */
export function sample(testPid: number, at = Date.now()): Sample {
  const tree = processTree(testPid);
  const testBytes = rssOf(testPid);
  let totalBytes = testBytes;
  for (const pid of tree) if (pid !== testPid) totalBytes += pssOf(pid);
  return { at, totalBytes, testBytes };
}

// ---- the record ----

/** How close to the peak a sample must be to count as at the peak, when the peak is a plateau. */
const NEAR_PEAK = 0.05;

/**
 * The scenarios running at the peak of `samples`. Memory held for a while makes a plateau, and a sample at its very top
 * can fall in the moment a short scenario beside it was still running. So it takes every sample within NEAR_PEAK of the
 * peak while a scenario ran, and names each scenario running in at least half of them. When none is, it names those
 * running at the highest sample.
 */
export function peakScenarios(samples: readonly Sample[], scenarios: readonly { name: string; startedAt: number; finishedAt: number | null }[]): string[] {
  const at = (t: number) => scenarios.filter((s) => s.startedAt <= t && (s.finishedAt === null || t <= s.finishedAt)).map((s) => s.name);
  const busy = samples.filter((s) => at(s.at).length > 0);
  if (busy.length === 0) return [];
  const top = Math.max(...busy.map((s) => s.totalBytes));
  const near = busy.filter((s) => s.totalBytes >= top * (1 - NEAR_PEAK));
  const counts = new Map<string, number>();
  for (const s of near) for (const n of new Set(at(s.at))) counts.set(n, (counts.get(n) ?? 0) + 1);
  const most = [...counts].filter(([, n]) => n * 2 >= near.length).map(([name]) => name);
  if (most.length) return most;
  return at(busy.find((s) => s.totalBytes === top)!.at);
}

/** The run's memory record from its samples and the lines the test process wrote of its scenarios. */
export function memoryRecord(o: {
  budgetBytes: number;
  testPid: number;
  samples: readonly Sample[];
  lines: readonly ScenarioLine[];
  /** The test process ended on SIGKILL, as the out-of-memory killer ends a process. */
  testKilled?: boolean;
}): MemoryRecord {
  const finished = new Map<string, Extract<ScenarioLine, { event: "finish" }>>();
  const started = new Map<string, Extract<ScenarioLine, { event: "start" }>>();
  for (const l of o.lines) {
    if (l.event === "start") started.set(l.id, l);
    else finished.set(l.id, l);
  }
  const intervals = [...started.values()].map((s) => ({ name: s.name, startedAt: s.startedAt, finishedAt: finished.get(s.id)?.scenario.finishedAt ?? null }));
  for (const [id, f] of finished) if (!started.has(id)) intervals.push({ name: f.scenario.name, startedAt: f.scenario.startedAt, finishedAt: f.scenario.finishedAt });
  const scenarios = [...finished.values()].map((f) => f.scenario).sort((a, b) => a.startedAt - b.startedAt);
  const oomKills = [...finished.values()].flatMap((f) => f.oomKills);
  if (o.testKilled) {
    const last = o.samples.at(-1)?.at ?? Date.now();
    const running = intervals.filter((s) => s.finishedAt === null || s.finishedAt >= last).map((s) => s.name);
    oomKills.push({ pid: o.testPid, scenario: running[0] ?? null });
  }
  const peakBytes = Math.max(0, ...o.samples.map((s) => s.totalBytes));
  const testProcessPeakBytes = Math.max(0, ...o.samples.map((s) => s.testBytes), ...scenarios.map((s) => Math.max(s.rssBeforeBytes, s.rssAfterBytes)));
  const first = scenarios[0];
  return {
    budgetBytes: o.budgetBytes,
    counted: ["test process", "child processes"],
    testPid: o.testPid,
    testProcessStartBytes: first?.rssBeforeBytes ?? o.samples.find((s) => s.testBytes > 0)?.testBytes ?? 0,
    testProcessPeakBytes,
    peakBytes,
    peakScenarios: peakScenarios(o.samples, intervals),
    oomKills,
    scenarios,
  };
}

/**
 * Whether a run whose peak reached its budget fails for it. The budget keeps the suite inside a cell's 4 GiB, a limit
 * GitHub's runners don't have, so CI measures the peak and reports it without failing. A run given a budget of its own
 * in MEMORY_BUDGET_ENV holds to it anywhere, as a practice run does.
 */
export function enforcesBudget(env: NodeJS.ProcessEnv): boolean {
  return env.GITHUB_ACTIONS !== "true" || !!env[MEMORY_BUDGET_ENV]?.trim();
}

/** What the run says when it went over a budget it isn't held to. */
export const REPORTED_ONLY = "npm run bdd: on GitHub Actions the budget is reported and doesn't fail the run. A cell enforces it.";

/** What the run says when its peak reached its budget, or undefined when it stayed under. */
export function overBudget(record: MemoryRecord): string | undefined {
  if (record.peakBytes < record.budgetBytes) return undefined;
  const at = record.peakScenarios.length ? record.peakScenarios.map((n) => JSON.stringify(n)).join(", ") : "none";
  return [
    `npm run bdd: the run's peak went over its memory budget of ${size(record.budgetBytes)}: the peak resident memory of the test process and its child processes together was ${size(record.peakBytes)}.`,
    `npm run bdd: running at the peak: ${at}.`,
    `npm run bdd: the run's memory record is in ${MEMORY_RECORD}.`,
  ].join("\n");
}

/** What the run says of its memory when it stayed under its budget. */
export function underBudget(record: MemoryRecord): string {
  return `npm run bdd: peak resident memory ${size(record.peakBytes)}, the test process and its child processes together, under the memory budget of ${size(record.budgetBytes)} (${MEMORY_RECORD}).`;
}

/**
 * Why a nested-run scenario fails on its growth of the test process's resident memory, or undefined when it grew by no
 * more than the threshold.
 */
export function grewTooMuch(
  name: string,
  beforeBytes: number,
  afterBytes: number,
  thresholdMiB = NESTED_GROWTH_THRESHOLD_MIB,
  othersBytes = 0,
): string | undefined {
  const grew = afterBytes - beforeBytes - othersBytes;
  if (grew <= thresholdMiB * MIB) return undefined;
  const others = othersBytes > 0 ? `, ${size(afterBytes - beforeBytes)} less the ${size(othersBytes)} the other worker threads' own isolates grew by in that time` : "";
  return `the nested-run scenario "${name}" grew the test process's resident memory by ${size(grew)}, from ${size(beforeBytes)} to ${size(afterBytes)}${others}, more than the harness's threshold of ${thresholdMiB} MiB (NESTED_GROWTH_THRESHOLD_MIB in src/bdd/memory.ts)`;
}

/**
 * What the harness does with a nested-run scenario's growth past the threshold, `why` from grewTooMuch: fails the
 * scenario where the run is held to its budget, and only reports it on GitHub Actions, where the budget is reported
 * without failing the run (enforcesBudget). On a CI runner the other worker threads' growth outside their isolates, as
 * native memory and the allocator's pages, lands in the same measure, and a long nested-run scenario could fail for a
 * merge that did nothing wrong. A run given a budget of its own in MEMORY_BUDGET_ENV holds to the threshold anywhere.
 */
export function growthVerdict(env: NodeJS.ProcessEnv, why: string | undefined): { failure?: string; report?: string } {
  if (!why) return {};
  return enforcesBudget(env) ? { failure: why } : { report: `npm run bdd: ${why}. On GitHub Actions this is reported and doesn't fail the scenario. A cell enforces it.` };
}

/** The memory the calling thread's own V8 isolate holds: its heap, and what its objects own outside it, such as Buffers. */
export function isolateBytes(m: NodeJS.MemoryUsage = process.memoryUsage()): number {
  return m.heapTotal + m.external;
}

/**
 * How far the other worker threads' isolates grew while a scenario ran. `from` holds, by thread id, the isolateBytes of
 * each thread's first report measured at or after the scenario started, and `to` each thread's last report. A
 * thread's growth counts and its shrinking doesn't, since the process keeps pages a heap gives back. A thread with no
 * report measured after the start counts for nothing: a report that arrives late, or one sent before the thread took
 * more memory, doesn't say when that memory came, and counting it would take away from the scenario's increase what the
 * thread held before the scenario started (#1317). The harness asks every thread for its size as the scenario starts,
 * so the first report comes one turn of the thread's event loop later. What a thread takes before that report, as when
 * its event loop is blocked from the start until after it takes the memory, is left out of its growth and so charged to
 * the scenario.
 */
export function othersGrowth(from: ReadonlyMap<number, number>, to: ReadonlyMap<number, number>): number {
  let sum = 0;
  for (const [thread, bytes] of to) {
    const start = from.get(thread);
    if (start !== undefined) sum += Math.max(0, bytes - start);
  }
  return sum;
}
