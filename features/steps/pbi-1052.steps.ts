// Step definitions for features/pbi-1052-retro-reads-transcripts-and-base-merges.feature.
//
// The contract these steps read:
// - The Retro's records are the worker's: stageRecords(pool, itemId, sources) (src/control/retro.ts), read from the
//   shared test database, with `sources` the scenario's fakes. `sources.transcript(ref)` reads a fake blob store, a map
//   from a stage attempt's transcript_ref to its stored JSON Lines, null when nothing is stored there.
//   `sources.branchCommits(itemId, branch)` is gitBranchCommits(dir, branch, "main") (src/control/retro-commits.ts) on
//   the scenario's scratch repo.
// - A record "named" X is one whose name matches X without regard to case, or to hyphens and spaces, so the record
//   "green attempt 1 transcript" is "Green attempt 1 transcript" and the stage `self-review` is "Self Review".
// - Each stage attempt is a stage_run row in the item's run, whose branch is the Background's. An attempt whose
//   transcript is stored has a transcript_ref, `transcripts/<run>/<stage>-<attempt>.jsonl`, and the fake store holds
//   its transcript there. "No transcript is stored for that attempt" leaves its transcript_ref set and the store empty
//   at it, and "with no stored transcript" leaves its transcript_ref null: either way none is stored.
// - A stored transcript is runAgent's JSON Lines: each entry is one SDK assistant message with its own message id and
//   its `timestamp`, the entry's time. An agent message is a text block, and a tool call a Bash tool_use whose input's
//   `command` is the call's command.
// - A record "holds a digest" of its `digest` entries (RetroRecord's `digest`). An entry is "the agent message T at A"
//   when its kind is "agent message", its text is T and its `at` is the same time as A; the tool call likewise. The
//   digest "is no longer than the digest's limit" when its entries' texts hold no more than TRANSCRIPT_DIGEST_LIMIT
//   characters between them. A record "holds no digest entries" when its digest is missing or empty.
// - A record "says no transcript was stored" when its detail says so in those words, or as "no stored transcript" or
//   "transcript wasn't stored". It "says it ended" S when its detail holds S, "gives the start and the end" when its
//   detail holds both times as ISO strings, and "gives the last message" M when its detail holds M.
// - A record "lists the commit" C with subject S when its `commits` hold C's sha with subject S and its detail names
//   S. It "says the commit merged the base" when that commit's `mergedBase` is true. A scenario's commit labels, such
//   as "e4f5a6b", name the scratch repo's real commits, whose shas git chooses.
// - The scratch repo's commit times place each commit among the attempts: an attempt's end and the next one's start
//   are times, and the branch "was at" a commit when an attempt ended when that commit was its newest then. Attempt 1
//   runs 09:00 to 09:30 on 2026-12-20, the branch's commit before it at 09:20, the gained commit at 10:00, and attempt
//   2 starts at 10:30. A base merge merges a commit made on "main" at 09:40.
// - The Retro's prompt "says" a thing when one of its sentences (ended by a full stop, or by a line's end) holds the
//   words: "finding", "attempt", "agree" and "transcript digest".
// - The worker's output since it started is every line it printed with console.log from "When the worker starts" on.
//   A line "saying the Retro reads each stage attempt's stored transcript and the branch's base merges" names the
//   Retro, a transcript and a base merge.
import { After, AfterStep, Before, BeforeStep, DataTable, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitBranchCommits } from "../../src/control/retro-commits.ts";
import { retroPrompt, stageRecords, TRANSCRIPT_DIGEST_LIMIT, type DigestEntry, type RetroRecord } from "../../src/control/retro.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

type Entry = { at: string; kind: "agent message" | "tool call"; text: string };

type Ctx = {
  itemId?: string;
  title?: string;
  runId?: string;
  branch?: string;
  /** The fake blob store: transcript_ref to stored JSON Lines. */
  blobs: Map<string, string>;
  /** Each attempt's entries as last stored, by "<stage>#<attempt>". */
  entries: Map<string, Entry[]>;
  /** The attempt a step naming "that attempt" means. */
  lastAttempt?: { stage: string; attempt: number };
  /** The scratch repo, and each commit label to its real sha. */
  repo?: string;
  shas: Map<string, string>;
  records?: RetroRecord[];
  prompt?: string;
  /** The record a "that record" step means. */
  that?: RetroRecord;
  /** The digest a "that digest" step means. */
  digest?: DigestEntry[];
  output: string[] | null;
  log: typeof console.log | null;
};

function ctx(world: object): Ctx {
  const w = world as { pbi1052?: Ctx };
  w.pbi1052 ??= { blobs: new Map(), entries: new Map(), shas: new Map(), output: null, log: null };
  return w.pbi1052;
}

const pool = () => need().pool;
const norm = (s: string) => s.toLowerCase().replace(/[-\s]+/g, " ").trim();
const stageId = (stage: string) => stage.trim().toLowerCase().replace(/\s+/g, "-");
const DAY = "2026-12-20";
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00Z`);

Before({ tags: "@pbi-1052", ...long }, async function () {
  ctx(this);
});

After({ tags: "@pbi-1052" }, function () {
  const c = ctx(this);
  if (c.log) console.log = c.log;
  if (c.repo) rmSync(c.repo, { recursive: true, force: true });
});

// The worker's output since it started, read from console.log as 1065's steps read it.
BeforeStep({ tags: "@pbi-1052" }, function ({ pickleStep }) {
  if (pickleStep.text !== "the worker starts") return;
  const c = ctx(this);
  c.output = [];
  c.log = console.log;
  const log = c.log;
  const out = c.output;
  console.log = (...a: unknown[]) => {
    for (const line of a.map(String).join(" ").split("\n")) out.push(line);
    log(...a);
  };
});

AfterStep({ tags: "@pbi-1052" }, function ({ pickleStep }) {
  if (pickleStep.text !== "the worker starts") return;
  const c = ctx(this);
  if (c.log) console.log = c.log;
  c.log = null;
});

// ---- Background ----

Given("a PBI {string}, issue {int} in {string}, whose item branch is {string}", long, async function (title: string, issue: number, repo: string, branch: string) {
  const db = await testDb();
  assert.ok(db, "src/store/test-db.ts doesn't exist");
  const c = ctx(this);
  const source = (await pool().query<{ id: string }>(
    "insert into backlog_source (adapter, url) values ('fake', 'test:pbi-1052:' || $1 || ':' || gen_random_uuid()) returning id", [repo],
  )).rows[0].id;
  c.itemId = (await pool().query<{ id: string }>(
    "insert into item (source_id, external_id, title, state) values ($1, $2, $3, 'Done') returning id", [source, String(issue), title],
  )).rows[0].id;
  c.runId = (await pool().query<{ id: string }>(
    "insert into run (item_id, run_number, config_sha, sop_version, scenarios_sha, branch) values ($1, 1, 'pinned', 'default@1', 'scen', $2) returning id",
    [c.itemId, branch],
  )).rows[0].id;
  c.title = title;
  c.branch = branch;
});

function itemOf(world: object, title: string): { id: string; runId: string } {
  const c = ctx(world);
  assert.equal(title, c.title, `no PBI "${title}" in this scenario`);
  assert.ok(c.itemId && c.runId, "the PBI has no run");
  return { id: c.itemId, runId: c.runId };
}

// ---- Givens: stage attempts and their stored transcripts ----

const refOf = (runId: string, stage: string, attempt: number) => `transcripts/${runId}/${stageId(stage)}-${attempt}.jsonl`;

/** The stored JSON Lines of `entries`: one SDK assistant message each, with its own message id and its time. */
function jsonl(entries: Entry[]): string {
  return entries.map((e, i) => JSON.stringify({
    type: "assistant",
    timestamp: new Date(e.at).toISOString(),
    parent_tool_use_id: null,
    session_id: "pbi-1052-session",
    uuid: `pbi-1052-${i + 1}`,
    message: {
      id: `msg_${i + 1}`, type: "message", role: "assistant", model: "claude-test",
      content: e.kind === "agent message"
        ? [{ type: "text", text: e.text }]
        : [{ type: "tool_use", id: `toolu_${i + 1}`, name: "Bash", input: { command: e.text, description: "Run it" } }],
    },
  })).join("\n") + "\n";
}

/** Adds the stage attempt, or updates it, with the times given. */
async function attempt(
  world: object, title: string, stage: string, n: number,
  o: { started: Date; ended: Date; status?: string; message?: string | null; ref: string | null },
): Promise<void> {
  const { runId } = itemOf(world, title);
  const id = stageId(stage);
  const had = await pool().query("select 1 from stage_run where run_id = $1 and stage_id = $2 and attempt = $3", [runId, id, n]);
  if (had.rowCount) {
    await pool().query(
      "update stage_run set status = $4, started_at = $5, ended_at = $6, message = $7, transcript_ref = $8 where run_id = $1 and stage_id = $2 and attempt = $3",
      [runId, id, n, o.status ?? "passed", o.started, o.ended, o.message ?? null, o.ref],
    );
  } else {
    await pool().query(
      "insert into stage_run (run_id, stage_id, attempt, status, started_at, ended_at, message, transcript_ref) values ($1, $2, $3, $4, $5, $6, $7, $8)",
      [runId, id, n, o.status ?? "passed", o.started, o.ended, o.message ?? null, o.ref],
    );
  }
  ctx(world).lastAttempt = { stage, attempt: n };
}

/** The attempt with `entries` stored as its transcript, starting a minute before its first and ending a minute after its last. */
async function withTranscript(world: object, title: string, stage: string, n: number, entries: Entry[]): Promise<void> {
  const c = ctx(world);
  const { runId } = itemOf(world, title);
  const times = entries.map((e) => new Date(e.at).getTime());
  const started = new Date(Math.min(...times) - 60_000);
  const ended = new Date(Math.max(...times) + 60_000);
  const ref = refOf(runId, stage, n);
  await attempt(world, title, stage, n, { started, ended, message: "Done.", ref });
  c.entries.set(`${stageId(stage)}#${n}`, entries);
  c.blobs.set(ref, jsonl(entries));
}

Given(/^"([^"]*)" ran a ([A-Za-z][A-Za-z ]*?) attempt (\d+) whose stored transcript holds these entries:$/, async function (title: string, stage: string, n: string, table: DataTable) {
  const entries = table.hashes().map((r): Entry => {
    assert.ok(r.kind === "agent message" || r.kind === "tool call", `unknown entry kind "${r.kind}"`);
    return { at: r.at, kind: r.kind, text: r.text };
  });
  await withTranscript(this, title, stage, Number(n), entries);
});

Given(/^"([^"]*)" ran a ([A-Za-z][A-Za-z ]*?) attempt (\d+) whose stored transcript holds the tool call "([^"]*)" at "([^"]*)"$/, async function (title: string, stage: string, n: string, command: string, when: string) {
  await withTranscript(this, title, stage, Number(n), [{ at: when, kind: "tool call", text: command }]);
});

Given(/^"([^"]*)" ran a ([A-Za-z][A-Za-z ]*?) attempt (\d+) whose stored transcript holds ([\d,]+) agent messages, each (\d+) characters long$/, async function (title: string, stage: string, n: string, count: string, chars: string) {
  const many = Number(count.replace(/,/g, ""));
  const size = Number(chars);
  const start = at("10:00").getTime();
  const entries = Array.from({ length: many }, (_, i): Entry => {
    const head = `Message ${i + 1}. `;
    return { at: new Date(start + i * 1000).toISOString(), kind: "agent message", text: (head + "x".repeat(size)).slice(0, size) };
  });
  await withTranscript(this, title, stage, Number(n), entries);
});

Given("the first of those messages begins {string} and the last begins {string}", function (first: string, last: string) {
  const c = ctx(this);
  assert.ok(c.lastAttempt, "no attempt was run before");
  const key = `${stageId(c.lastAttempt.stage)}#${c.lastAttempt.attempt}`;
  const entries = c.entries.get(key);
  assert.ok(entries && entries.length > 1, "that attempt's transcript holds fewer than two messages");
  const begin = (e: Entry, word: string) => ({ ...e, text: (`${word} ` + e.text).slice(0, e.text.length) });
  const changed = entries.map((e, i) => (i === 0 ? begin(e, first) : i === entries.length - 1 ? begin(e, last) : e));
  c.entries.set(key, changed);
  const { runId } = itemOf(this, c.title!);
  c.blobs.set(refOf(runId, c.lastAttempt.stage, c.lastAttempt.attempt), jsonl(changed));
});

Given(/^"([^"]*)" ran a ([A-Za-z][A-Za-z ]*?) attempt (\d+) that ended "([^"]*)", started "([^"]*)" and ended "([^"]*)", with the last message "([^"]*)"$/, async function (title: string, stage: string, n: string, status: string, started: string, ended: string, message: string) {
  const { runId } = itemOf(this, title);
  const ref = refOf(runId, stage, Number(n));
  await attempt(this, title, stage, Number(n), { started: new Date(started), ended: new Date(ended), status, message, ref });
  ctx(this).blobs.set(ref, jsonl([{ at: started, kind: "agent message", text: message }]));
});

Given("no transcript is stored for that attempt", function () {
  const c = ctx(this);
  assert.ok(c.lastAttempt && c.runId, "no attempt was run before");
  // Its transcript_ref stays set, and the store holds nothing there.
  c.blobs.delete(refOf(c.runId, c.lastAttempt.stage, c.lastAttempt.attempt));
});

Given(/^"([^"]*)" ran a ([A-Za-z][A-Za-z ]*?) attempt (\d+) with no stored transcript$/, async function (title: string, stage: string, n: string) {
  await attempt(this, title, stage, Number(n), { started: at("09:00"), ended: at("09:30"), message: "Done.", ref: null });
});

// ---- Givens: the scratch repo ----

function git(dir: string, args: string[], when?: Date): string {
  const date = when?.toISOString();
  return execFileSync("git", args, {
    cwd: dir, encoding: "utf8",
    env: {
      ...process.env, GIT_AUTHOR_NAME: "Factory", GIT_AUTHOR_EMAIL: "factory@example.test",
      GIT_COMMITTER_NAME: "Factory", GIT_COMMITTER_EMAIL: "factory@example.test",
      ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
    },
  }).trim();
}

function commitFile(dir: string, file: string, text: string, subject: string, when: Date): string {
  writeFileSync(join(dir, file), text);
  git(dir, ["add", file]);
  git(dir, ["commit", "-q", "-m", subject], when);
  return git(dir, ["rev-parse", "HEAD"]);
}

Given(/^in a scratch repo, "([^"]*)" was at commit "([^"]*)" when ([A-Za-z][A-Za-z ]*?) attempt (\d+) ended$/, async function (branch: string, label: string, stage: string, n: string) {
  const c = ctx(this);
  assert.equal(branch, c.branch, "that isn't the item's branch");
  const dir = mkdtempSync(join(tmpdir(), "pbi-1052-repo-"));
  c.repo = dir;
  git(dir, ["init", "-q", "-b", "main"]);
  commitFile(dir, "README.md", "shop\n", "Start the shop", at("08:00"));
  git(dir, ["checkout", "-q", "-b", branch]);
  c.shas.set(label, commitFile(dir, "checkout.ts", "export const total = 1;\n", "Write the checkout total", at("09:20")));
  await attempt(this, c.title!, stage, Number(n), { started: at("09:00"), ended: at("09:30"), message: "Done.", ref: null });
});

Given(/^"([^"]*)" then gained only the commit "([^"]*)" with the subject "([^"]*)", merging "([^"]*)" into it$/, function (branch: string, label: string, subject: string, base: string) {
  const c = ctx(this);
  assert.ok(c.repo, "no scratch repo");
  git(c.repo, ["checkout", "-q", base]);
  commitFile(c.repo, "README.md", "shop\nnews\n", "Add the news", at("09:40"));
  git(c.repo, ["checkout", "-q", branch]);
  git(c.repo, ["merge", "-q", "--no-ff", "-m", subject, base], at("10:00"));
  c.shas.set(label, git(c.repo, ["rev-parse", "HEAD"]));
});

Given(/^"([^"]*)" then gained only the commit "([^"]*)" with the subject "([^"]*)", which merges nothing$/, function (branch: string, label: string, subject: string) {
  const c = ctx(this);
  assert.ok(c.repo, "no scratch repo");
  git(c.repo, ["checkout", "-q", branch]);
  c.shas.set(label, commitFile(c.repo, "checkout.ts", "export const total = 2;\n", subject, at("10:00")));
});

Given(/^([A-Za-z][A-Za-z ]*?) attempt (\d+) started with "([^"]*)" at commit "([^"]*)"$/, async function (stage: string, n: string, branch: string, label: string) {
  const c = ctx(this);
  assert.ok(c.repo, "no scratch repo");
  assert.equal(git(c.repo, ["rev-parse", branch]), c.shas.get(label), `"${branch}" isn't at "${label}"`);
  await attempt(this, c.title!, stage, Number(n), { started: at("10:30"), ended: at("11:00"), message: "Done.", ref: null });
});

// ---- Whens ----

async function build(world: object, title: string): Promise<RetroRecord[]> {
  const c = ctx(world);
  const { id } = itemOf(world, title);
  const repo = c.repo;
  c.records = await stageRecords(pool(), id, {
    transcript: async (ref) => c.blobs.get(ref) ?? null,
    branchCommits: async (_itemId, branch) => (repo ? gitBranchCommits(repo, branch, "main") : []),
  });
  return c.records;
}

When("the Retro's records are built for {string}", async function (title: string) {
  await build(this, title);
});

When("the factory builds the Retro's prompt for {string}", async function (title: string) {
  ctx(this).prompt = retroPrompt(title, await build(this, title));
});

// ---- Thens: digests ----

function recordNamed(world: object, name: string): RetroRecord {
  const records = ctx(world).records;
  assert.ok(records, "the Retro's records were never built");
  const r = records.find((x) => norm(x.record) === norm(name));
  assert.ok(r, `no record "${name}" among: ${records.map((x) => x.record).join(", ")}`);
  ctx(world).that = r;
  return r;
}

const sameTime = (a: string | null, b: string) => a !== null && new Date(a).getTime() === new Date(b).getTime();
const show = (d: DigestEntry[]) => d.slice(0, 5).map((e) => `${e.kind} at ${e.at}: ${e.text.slice(0, 60)}`).join("\n") + (d.length > 5 ? `\n… ${d.length - 5} more` : "");

Then("the record {string} holds a digest of {int} entries", function (name: string, n: number) {
  const r = recordNamed(this, name);
  ctx(this).digest = r.digest ?? [];
  assert.equal(r.digest?.length ?? 0, n, `the record "${name}" holds a digest of ${r.digest?.length ?? 0} entries:\n${show(r.digest ?? [])}`);
});

function entryIs(world: object, n: number, kind: DigestEntry["kind"], text: string, when: string): void {
  const d = ctx(world).digest;
  assert.ok(d, "no digest was read before");
  const e = d[n - 1];
  assert.ok(e, `the digest has no entry ${n}`);
  assert.equal(e.kind, kind, `entry ${n} is a ${e.kind}`);
  assert.equal(e.text, text);
  assert.ok(sameTime(e.at, when), `entry ${n} is at ${e.at}, not ${when}`);
}

Then("entry {int} of that digest is the agent message {string} at {string}", function (n: number, text: string, when: string) {
  entryIs(this, n, "agent message", text, when);
});

Then("entry {int} of that digest is the tool call {string} at {string}", function (n: number, text: string, when: string) {
  entryIs(this, n, "tool call", text, when);
});

Then("the record {string} holds the tool call {string} at {string}", function (name: string, command: string, when: string) {
  const d = recordNamed(this, name).digest ?? [];
  assert.ok(d.some((e) => e.kind === "tool call" && e.text === command && sameTime(e.at, when)),
    `the record "${name}" doesn't hold the tool call "${command}" at ${when}:\n${show(d)}`);
});

Then("the record {string} doesn't hold the tool call {string}", function (name: string, command: string) {
  const r = recordNamed(this, name);
  assert.ok(!(r.digest ?? []).some((e) => e.text.includes(command)), `the record "${name}" holds the tool call "${command}"`);
  assert.ok(!(r.detail ?? "").includes(command), `the record "${name}"'s detail names "${command}"`);
});

Then("the digest in the record {string} is no longer than the digest's limit", function (name: string) {
  const d = recordNamed(this, name).digest ?? [];
  ctx(this).digest = d;
  const chars = d.reduce((s, e) => s + e.text.length, 0);
  assert.ok(chars <= TRANSCRIPT_DIGEST_LIMIT, `the digest holds ${chars} characters, more than the limit of ${TRANSCRIPT_DIGEST_LIMIT}`);
});

function beginning(world: object, word: string): number {
  const d = ctx(world).digest;
  assert.ok(d, "no digest was read before");
  return d.findIndex((e) => e.kind === "agent message" && e.text.startsWith(word));
}

Then("that digest holds the agent message beginning {string}", function (word: string) {
  assert.ok(beginning(this, word) >= 0, `the digest holds no agent message beginning "${word}":\n${show(ctx(this).digest ?? [])}`);
});

Then("in that digest the message beginning {string} comes before the message beginning {string}", function (a: string, b: string) {
  const i = beginning(this, a);
  const j = beginning(this, b);
  assert.ok(i >= 0 && j >= 0, `the digest doesn't hold both "${a}" and "${b}"`);
  assert.ok(i < j, `"${a}" is entry ${i + 1} and "${b}" entry ${j + 1}`);
});

// ---- Thens: no stored transcript ----

const SAYS_NONE = /no transcript (was|is) stored|no stored transcript|transcript (wasn't|was not|isn't|is not) stored/i;

Then("the record {string} says no transcript was stored", function (name: string) {
  const r = recordNamed(this, name);
  assert.match(r.detail ?? "", SAYS_NONE, `the record "${name}" doesn't say no transcript was stored: ${r.detail}`);
});

Then("the record {string} doesn't say no transcript was stored", function (name: string) {
  const r = recordNamed(this, name);
  assert.doesNotMatch(r.detail ?? "", SAYS_NONE);
});

Then("the record {string} says it ended {string}", function (name: string, status: string) {
  const r = recordNamed(this, name);
  assert.ok((r.detail ?? "").includes(status), `the record "${name}" doesn't say it ended "${status}": ${r.detail}`);
});

Then("the record {string} gives the start {string} and the end {string}", function (name: string, start: string, end: string) {
  const d = recordNamed(this, name).detail ?? "";
  for (const t of [start, end]) assert.ok(d.includes(new Date(t).toISOString()), `the record "${name}" doesn't give ${t}: ${d}`);
});

Then("the record {string} gives the last message {string}", function (name: string, message: string) {
  const d = recordNamed(this, name).detail ?? "";
  assert.ok(d.includes(message), `the record "${name}" doesn't give the last message "${message}": ${d}`);
});

Then("the record {string} holds no digest entries", function (name: string) {
  const d = recordNamed(this, name).digest ?? [];
  assert.equal(d.length, 0, `the record "${name}" holds ${d.length} digest entries`);
});

// ---- Thens: commits ----

function shaOf(world: object, label: string): string {
  const sha = ctx(world).shas.get(label);
  assert.ok(sha, `no commit "${label}" was made`);
  return sha;
}

/** Whether a sha a record gives, full or cut to at least 7 characters, is `sha`. */
const isSha = (given: string, sha: string) => given.length >= 7 && sha.startsWith(given);

Then("a record lists the commit {string} with the subject {string}", function (label: string, subject: string) {
  const sha = shaOf(this, label);
  const records = ctx(this).records;
  assert.ok(records, "the Retro's records were never built");
  const r = records.find((x) => (x.commits ?? []).some((k) => isSha(k.sha, sha) && k.subject === subject));
  assert.ok(r, `no record lists the commit ${sha.slice(0, 7)} with the subject "${subject}":\n${records.map((x) => `${x.record}: ${x.detail ?? ""}`).join("\n")}`);
  assert.ok((r.detail ?? "").includes(subject), `the record "${r.record}" lists the commit, but its detail doesn't name "${subject}": ${r.detail}`);
  ctx(this).that = r;
});

Then("that record says the commit {string} merged the base", function (label: string) {
  const sha = shaOf(this, label);
  const r = ctx(this).that;
  assert.ok(r, "no record was found before");
  const k = (r.commits ?? []).find((x) => isSha(x.sha, sha));
  assert.ok(k, `the record "${r.record}" doesn't list ${sha.slice(0, 7)}`);
  assert.equal(k.mergedBase, true, `the record "${r.record}" doesn't say ${sha.slice(0, 7)} merged the base`);
});

Then("no record says the commit {string} merged the base", function (label: string) {
  const sha = shaOf(this, label);
  const records = ctx(this).records ?? [];
  const saying = records.filter((x) => (x.commits ?? []).some((k) => isSha(k.sha, sha) && k.mergedBase));
  assert.equal(saying.length, 0, `${saying.map((x) => x.record).join(", ")} say ${sha.slice(0, 7)} merged the base`);
});

// ---- Thens: the prompt and the worker ----

Then("the Retro's prompt says that a finding about what an attempt did must agree with that attempt's transcript digest", function () {
  const prompt = ctx(this).prompt;
  assert.ok(prompt, "the Retro's prompt was never built");
  const sentences = prompt.split(/\n|(?<=\.)\s+/);
  const words = ["finding", "attempt", "agree", "transcript digest"];
  assert.ok(sentences.some((s) => words.every((w) => s.toLowerCase().includes(w))),
    `no sentence of the Retro's prompt holds ${words.map((w) => `"${w}"`).join(", ")}:\n${prompt}`);
});

Then("the worker's output since it started has exactly one line saying the Retro reads each stage attempt's stored transcript and the branch's base merges", function () {
  const out = ctx(this).output;
  assert.ok(out, "the worker never started");
  const saying = out.filter((l) => /retro/i.test(l) && /transcript/i.test(l) && /base merge/i.test(l));
  assert.equal(saying.length, 1, `the worker printed ${saying.length} lines saying the Retro reads stored transcripts and base merges:\n${out.join("\n")}`);
});
