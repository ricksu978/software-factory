// Step definitions for features/pbi-957-apphost-change-pulled-stops-the-start.feature. Apart from the @local scenario,
// they run the AppHost's start, startAppHost() in src/apphost/start.ts, against PBI 205's fakes (pbi-205.steps.ts: a
// real clone of a bare `origin` in a temp directory, git recorded as it runs, fake Docker, fake clock, and fake
// resources that record the commit they started on). PBI 205's hooks set those fakes up for @pbi-957 too.
// - "commit X changes P" rewrites the remote's `main` from the checkout's commit on: it replays each commit the
//   remote has past the checkout, each changing the files its scenario names, and force-pushes the result. The
//   checkout hasn't fetched yet, so it sees only the rewritten commits.
// - "the owner starts the AppHost again" runs the start a second time against the same checkout, and keeps what the
//   first start recorded apart, so the Thens after it read the second start alone. The AppHost code a start runs is
//   the checkout's HEAD as that start begins, before its pull, as `aspire run` has loaded apphost.mts and src/apphost/
//   by then.
// - The @local scenario runs the owner's real `aspire run`, Docker Desktop and secrets, so the owner runs it.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { isPbi1280, pbi1280Changes } from "./pbi-1280.steps.ts";
import { appHostCtx, commit, git, head, lctx, pushToRemote, runStart, sha, type Ctx, type Event } from "./pbi-205.steps.ts";

type World957 = {
  /** The files each named commit changes, past the note every commit writes. */
  paths: Map<string, string[]>;
  /** What the first start recorded, once a second start has begun. */
  first: Pick<Ctx, "events" | "said" | "warned" | "stopped" | "stoppedAt"> | null;
  /** The checkout's HEAD as the second start began, and once it had finished. */
  second: { loaded: string; after: string } | null;
};

function w957(world: object): World957 {
  const w = world as { pbi957?: World957 };
  w.pbi957 ??= { paths: new Map(), first: null, second: null };
  return w.pbi957;
}

/** Whether this scenario runs against PBI 205's fakes, rather than the owner's real `aspire run`. */
const faked = (world: object) => (world as { pbi205?: Ctx }).pbi205 !== undefined;

/** Everything the start showed on the AppHost's console: its lines, its warnings and the message it stopped with. */
const console_ = (c: Ctx) => [...c.said, ...c.warned, ...(c.stopped ? [c.stopped.message] : [])].join("\n");

/**
 * Replays the remote's commits past the checkout's HEAD, each changing the files the scenario gave it, and force-pushes
 * them to `origin`'s `main`. Each replayed commit keeps its name, with its new sha.
 */
function rewriteRemote(world: object): void {
  const c = appHostCtx(world);
  const w = w957(world);
  const base = head(c);
  git(c.seed, "fetch", "-q", "origin");
  const names = new Map([...c.shas].map(([name, s]) => [s, name]));
  const chain = git(c.seed, "rev-list", "--reverse", `${base}..origin/main`).split("\n").filter(Boolean).map((s) => {
    const name = names.get(s);
    assert.ok(name, `the remote has a commit ${s} no step named`);
    return name;
  });
  assert.ok(chain.length > 0, "the remote has no commit past the checkout to change");
  git(c.seed, "reset", "-q", "--hard", base);
  for (const name of chain) commit(c, c.seed, name, [`notes/${name}.txt`, ...(w.paths.get(name) ?? [])]);
  git(c.seed, "push", "-q", "-f", "origin", "HEAD:main");
}

function changes(world: object, name: string, paths: string[]): void {
  const w = w957(world);
  w.paths.set(name, [...(w.paths.get(name) ?? []), ...paths]);
  rewriteRemote(world);
}

// ---- Givens ----

Given("the remote's {string} is at commit {string}, which fast-forwards from {string} through commit {string}", function (branch: string, name: string, from: string, through: string) {
  const c = appHostCtx(this);
  assert.equal(branch, "main");
  assert.equal(head(c), sha(c, from), `the checkout isn't at ${from}`);
  pushToRemote(c, through);
  pushToRemote(c, name);
  assert.equal(git(c.seed, "rev-parse", "HEAD~2"), sha(c, from), `${name} doesn't fast-forward from ${from} through ${through}`);
});

// PBI 1280's restart scenarios share this step, in a scratch repo of their own.
Given("commit {string} changes {string}", function (name: string, path: string) {
  if (isPbi1280(this)) return pbi1280Changes(this, name, path);
  changes(this, name, [path]);
});

Given("commit {string} changes {string} and {string}", function (name: string, a: string, b: string) {
  changes(this, name, [a, b]);
});

Given("the AppHost is started with FACTORY_FLOAT_PORTS set to {string}", function (value: string) {
  appHostCtx(this).env = { FACTORY_FLOAT_PORTS: value };
});

// ---- When ----

When("the owner starts the AppHost again", async function () {
  const c = appHostCtx(this);
  const w = w957(this);
  w.first = { events: c.events, said: c.said, warned: c.warned, stopped: c.stopped, stoppedAt: c.stoppedAt };
  c.events = [];
  c.said = [];
  c.warned = [];
  c.stopped = null;
  c.stoppedAt = null;
  c.ran = false;
  const loaded = head(c);
  await runStart(c);
  w.second = { loaded, after: head(c) };
});

// ---- Thens ----

Then("the AppHost's console names {string}", function (path: string) {
  const text = faked(this) ? console_(appHostCtx(this)) : lctx(this).output;
  assert.ok(text.includes(path), `the AppHost's console didn't name ${path}. It showed: ${JSON.stringify(text)}`);
});

Then("the AppHost's console says to run {string} again", function (cmd: string) {
  const text = faked(this) ? console_(appHostCtx(this)) : lctx(this).output;
  const escaped = cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(text, new RegExp(`\\brun\\s+\`?${escaped}\`?\\s+again\\b`, "i"), `the AppHost's console didn't say to run ${cmd} again. It showed: ${JSON.stringify(text)}`);
});

Then("the start ran no git", function () {
  const c = appHostCtx(this);
  assert.ok(c.ran, "the AppHost didn't start");
  // The start is what runs before any resource. The cell-image resource reads the checkout's commit for its image's
  // labels (PBI 206), as it does today, and that is the resource's git, not the start's.
  const first = c.events.findIndex((e) => e.kind === "start");
  const before = first < 0 ? c.events : c.events.slice(0, first);
  const ran = before.filter((e) => e.kind === "git").map((e) => (e as Extract<Event, { kind: "git" }>).args.join(" "));
  assert.deepEqual(ran, [], "the start ran git before any resource started");
});

Then("the second start's pull found nothing new", function () {
  const c = appHostCtx(this);
  const w = w957(this);
  assert.ok(w.second, "the AppHost didn't start a second time");
  const pull = c.events.find((e): e is Extract<Event, { kind: "git" }> => e.kind === "git" && e.args[0] === "pull");
  assert.ok(pull, "the second start ran no pull");
  assert.equal(pull.status, 0, `the second start's pull failed: ${pull.stderr}`);
  assert.equal(w.second.after, w.second.loaded, "the second start's pull moved the checkout");
});

Then("the second start did not stop", function () {
  const c = appHostCtx(this);
  assert.ok(w957(this).second, "the AppHost didn't start a second time");
  assert.equal(c.stopped, null, `the second start stopped: ${c.stopped?.message}`);
});

Then("the second start ran the AppHost code from commit {string}", function (name: string) {
  const c = appHostCtx(this);
  const w = w957(this);
  assert.ok(w.second, "the AppHost didn't start a second time");
  assert.equal(w.second.loaded, sha(c, name), `the second start ran the AppHost code from another commit than ${name}`);
});

// ---- @local: the owner runs this on their machine, and the PR records the run ----
// Steps record what they see and assert only in Then, as PBI 205's do. "Given the owner's checkout is on branch ...,
// one merged commit behind the remote's ..." and "When the owner starts {string}" are PBI 205's, in pbi-205.steps.ts,
// which also stops the run afterwards and keeps its console output.

const repo = process.cwd();
const APPHOST = "--apphost . --non-interactive --nologo";
const local = { timeout: 600_000 };
const sh = (cmd: string) => spawnSync(cmd, { cwd: repo, shell: true, encoding: "utf8" });

/** The resources `aspire describe` shows, by name, with their state. Names and states only: describe shows secrets. */
function resources(): Map<string, string> {
  const out = sh(`aspire describe --format Json ${APPHOST}`).stdout ?? "";
  try {
    const doc = JSON.parse(out.slice(out.indexOf("{"))) as { resources?: Record<string, unknown>[] };
    return new Map((doc.resources ?? []).map((r) => [String(r.displayName ?? r.name), String(r.state ?? "")]));
  } catch {
    return new Map();
  }
}

const mergedChanges = new WeakMap<object, string[]>();

Given("that merged commit changes {string}", function (path: string) {
  const changed = (sh("git diff --name-only HEAD origin/main").stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  mergedChanges.set(this, changed);
  (this as { pbi957local?: string }).pbi957local = path;
});

Then("no resource shows as starting in the Aspire dashboard", local, async function () {
  const l = lctx(this);
  const path = (this as { pbi957local?: string }).pbi957local ?? "";
  const changed = mergedChanges.get(this) ?? [];
  assert.equal(l.behind, 1, `the owner's checkout was ${l.behind} commits behind the remote's main, not 1`);
  assert.ok(changed.includes(path), `the merged commit doesn't change ${path}: ${JSON.stringify(changed)}`);
  assert.ok(l.run, "the owner didn't start aspire run");
  // Watches the dashboard until `aspire run` has had 3 minutes, or has said to run it again.
  const seen = new Map<string, string>();
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline && !/run\s+`?aspire run`?\s+again/i.test(l.output)) {
    for (const [name, state] of resources()) if (/^(Starting|Running|Finished)$/.test(state)) seen.set(name, state);
    await new Promise((r) => setTimeout(r, 2_000));
  }
  for (const [name, state] of resources()) if (/^(Starting|Running|Finished)$/.test(state)) seen.set(name, state);
  assert.deepEqual([...seen], [], "a resource showed as starting in the Aspire dashboard");
});
