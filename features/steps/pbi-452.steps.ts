// Step definitions for features/pbi-452-retro-files-or-comments.feature.
//
// The contract these steps read (src/control/retro-filing.ts):
// - The factory here is PBI 451's: its close path, its fake board and its scripted Retro agent, with PBI 451's steps
//   for closing a PBI, putting it at Human Review, its final stage and a Retro waiting to be tried again. A PBI "issue
//   120 in acme/shop" is a board item and an item row with the external id "120" and the repo "acme/shop".
// - After each of PBI 451's Retro sweeps has finished, the factory's filing sweep, fileDueRetros(deps), runs. "The time
//   comes to try the Retro's filing again" moves the clock on a day and runs both sweeps. "The factory handles the
//   Retro of X a second time" is fileRetro(deps, X's item id).
// - The Retro agent's reply is PBI 451's JSON object. Each row of a scenario's improvements table is an entry under
//   "What can be improved", its `about` cell included and an empty cell left out, and "What went well" holds one entry.
// - deps.factoryRepo is the factory's own repo, deps.optInLabel its opt-in label, and deps.tracker a fake issue host:
//   - Each repo holds issues by number, each with its title, body, labels, whether it is open, and its comments in
//     order. A retro PBI filed is an issue fileIssue made; a comment is one comment made. issuesWithLabel answers the
//     issues carrying the label, open and closed, and openIssues (PBI 547) every open issue, whatever its labels.
//   - Each repo holds its labels. createLabel adds one, and is counted. A repo "refuses" an issue by throwing from
//     fileIssue, once.
//   - readFile answers the repo's ".factory/dor.md" as one "- [ ] " line per criterion a scenario gives it, and null
//     when the scenario gives none, so the factory's default policy/dor.md applies. Since PBI 752 it answers the
//     factory's repo's spec as the spec in this checkout reads, unless a scenario sets a file's text on main (or its
//     absence) itself, which then wins for that path.
// - deps.covering answers, of the candidates it's given, the issues a scenario says cover the improvement's text,
//   whatever their labels or state. deps.writer replies with one JSON object, {"title", "body", "acceptanceCriteria"},
//   whatever it is asked, and records each request with the repo it is for.
// - A retro PBI or a comment "describes" an improvement when its body holds the improvement's text, says its kind and
//   stage when asked, and names its record. It "links back" or "links to" issue N in a repo when its body holds that
//   issue's address, https://github.com/<repo>/issues/<N> (src/core/links.ts's issueUrl), or "<repo>#<N>". A retro
//   PBI "has acceptance criteria" when its body has an "Acceptance criteria" heading with at least one list item after.
import { Before, Given, Then, When, type DataTable } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SPEC_PATH } from "../../src/gate/rule-changes.ts";
import type { AgentArgs, AgentResult } from "../../src/agent/run.ts";
import { issueUrl } from "../../src/core/links.ts";
import { loadPolicy } from "../../src/policy/policy.ts";
import type { RetroImprovement } from "../../src/control/retro.ts";
import {
  fileDueRetros, fileRetro, type RepoLabel, type RetroFilingDeps, type RetroIssue, type RetroTracker,
} from "../../src/control/retro-filing.ts";
import { ctx as retroCtx, item, now, onSweep, ranStages, setNow, sweep } from "./pbi-451.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const DAY_MS = 24 * 3600 * 1000;
const DEFAULT_LABEL: RepoLabel = { name: "retro", color: "ededed", description: "" };

type Issue = RetroIssue & { comments: string[]; filed: boolean; seq: number };
type Repo = {
  issues: Map<number, Issue>; labels: Map<string, RepoLabel>; created: RepoLabel[]; dor: string[] | null; refuse: number;
  /** PBI 752: a file's text on main as a scenario sets it, or null when the scenario says main holds none. */
  files: Map<string, string | null>;
};
type WriteRequest = { repo: string; prompt: string };

type Ctx = {
  factoryRepo: string;
  optInLabel: string;
  repos: Map<string, Repo>;
  /** "repo#number" to the improvement texts that issue covers. */
  covers: Map<string, Set<string>>;
  writes: WriteRequest[];
  /** The issue a scenario named last, so "issue N covers" finds its repo. */
  lastIssue?: { repo: string; number: number };
  /** The retro PBI or comment a "that ..." step reads. */
  thatPbi?: Issue;
  thatComment?: string;
  thatRepo?: string;
  seq: number;
  /** PBI 752: the writer's reply to a request, when a scenario scripts one in place of the fixed reply. */
  write?: (prompt: string, repo: string) => string;
};

export function ctx(world: object): Ctx {
  const w = world as { pbi452?: Ctx };
  w.pbi452 ??= { factoryRepo: "", optInLabel: "", repos: new Map(), covers: new Map(), writes: [], seq: 0 };
  return w.pbi452;
}

export function repo(world: object, name: string): Repo {
  const c = ctx(world);
  let r = c.repos.get(name);
  if (!r) {
    r = { issues: new Map(), labels: new Map(), created: [], dor: null, refuse: 0, files: new Map() };
    c.repos.set(name, r);
  }
  return r;
}

export function tracker(world: object): RetroTracker {
  const c = ctx(world);
  return {
    async issuesWithLabel(name, label) {
      return [...repo(world, name).issues.values()]
        .filter((i) => i.labels.includes(label))
        .map(({ repo: r, number, title, body, open, labels }) => ({ repo: r, number, title, body, open, labels: [...labels] }));
    },
    async openIssues(name) {
      return [...repo(world, name).issues.values()]
        .filter((i) => i.open)
        .map(({ repo: r, number, title, body, open, labels }) => ({ repo: r, number, title, body, open, labels: [...labels] }));
    },
    async fileIssue(name, { title, body, labels }) {
      const r = repo(world, name);
      if (r.refuse > 0) {
        r.refuse--;
        throw new Error(`${name} refused the issue: 502 Bad Gateway`);
      }
      const number = 1000 + r.issues.size;
      r.issues.set(number, { repo: name, number, title, body, open: true, labels: [...labels], comments: [], filed: true, seq: ++c.seq });
      return number;
    },
    async comment(name, number, body) {
      const i = repo(world, name).issues.get(number);
      if (!i) throw new Error(`no issue ${number} in ${name}`);
      i.comments.push(body);
    },
    async label(name, label) {
      const l = repo(world, name).labels.get(label);
      return l ? { ...l } : null;
    },
    async createLabel(name, label) {
      const r = repo(world, name);
      if (r.labels.has(label.name)) throw new Error(`${name} already has the label ${label.name}`);
      r.labels.set(label.name, { ...label });
      r.created.push({ ...label });
    },
    async readFile(name, path) {
      const r = repo(world, name);
      if (r.files.has(path)) return r.files.get(path) ?? null;
      if (path === SPEC_PATH && name === c.factoryRepo) return readFileSync(new URL(`../../${SPEC_PATH}`, import.meta.url), "utf8");
      if (path !== ".factory/dor.md" || r.dor === null) return null;
      return ["# Definition of Ready", "", ...r.dor.map((t) => `- [ ] ${t}`), ""].join("\n");
    },
  };
}

function writer(world: object): RetroFilingDeps["writer"] {
  const c = ctx(world);
  return async (a: AgentArgs, name: string): Promise<AgentResult> => {
    c.writes.push({ repo: name, prompt: a.prompt });
    const text = c.write ? c.write(a.prompt, name) : JSON.stringify({
      title: "Stop the problem the Retro found from happening again",
      body: "The factory keeps making the mistake the Retro found. Change the stage so it doesn't.",
      acceptanceCriteria: ["Given the stage runs again on a like PBI, the problem doesn't happen."],
    });
    return { ok: true, text, model: a.model, tokensIn: 800, tokensOut: 120, costUsd: 0.01, usage: null, transcript: "", limit: null };
  };
}

function deps(world: object): RetroFilingDeps {
  const c = ctx(world);
  return {
    pool: need().pool, now: () => now(world), factoryRepo: c.factoryRepo, optInLabel: c.optInLabel,
    // One board maps both repos and picks work up by the factory's opt-in label, as the factory's own board does.
    boardFor: async () => ({ optInLabel: c.optInLabel, add: async () => {} }),
    tracker: tracker(world), writer: writer(world), model: "claude-opus-5-5",
    covering: async (imp: RetroImprovement, candidates: RetroIssue[]) =>
      candidates.filter((i) => c.covers.get(`${i.repo}#${i.number}`)?.has(imp.text)).map((i) => i.number),
  };
}

// The filing sweep, after each of PBI 451's Retro sweeps in a PBI 452 scenario.
onSweep.push(async (world) => {
  if ((world as { pbi452?: Ctx }).pbi452) await fileDueRetros(deps(world));
});

Before({ tags: "@pbi-452 or @pbi-547 or @pbi-710 or @pbi-752" }, function () {
  ctx(this);
});

// ---- the repos, the PBI and the agent ----

Given("the factory's own repo is {string}", function (name: string) {
  ctx(this).factoryRepo = name;
  repo(this, name);
});

Given("the factory's opt-in label is {string}", function (label: string) {
  ctx(this).optInLabel = label;
});

/**
 * Adds the PBI, issue `number` in the repo `name`, in `state`, whose run has `records`: a stage attempt for each
 * record of a stage (PBI 451's ranStages). PBI 710 adds one whose run holds no stage attempt.
 */
export async function addPbi(
  world: object, title: string, number: number, name: string, records: { stage: string; record: string }[], state = "Accepted",
): Promise<string> {
  const c = retroCtx(world);
  repo(world, name);
  // The filing sweep files every recorded Retro in the database, so the Retros earlier scenarios recorded count as filed.
  await need().pool.query("update retro set filed_at = now() where recorded_at is not null and filed_at is null");
  const ext = await c.board.seed({ externalId: String(number), title, labels: [ctx(world).optInLabel || "factory"], status: "In Progress", repo: name });
  const id = (await need().pool.query<{ id: string }>(
    "insert into item (source_id, external_id, title, state, repo) values ($1, $2, $3, $5, $4) returning id", [c.sourceId, ext, title, name, state],
  )).rows[0].id;
  c.items.set(title, { id, ext });
  c.records.set(title, records);
  await ranStages(id, records);
  return id;
}

Given("a PBI {string}, issue {int} in {string}, whose run has these records:", long,
  async function (title: string, number: number, name: string, table: DataTable) {
    await addPbi(this, title, number, name, table.hashes().map((r) => ({ stage: r.stage, record: r.record })));
  });

Given("a PBI {string}, issue {int} in {string}, whose run has the record {string}", long,
  async function (title: string, number: number, name: string, record: string) {
    const stage = record.replace(/ attempt \d+.*$/, "");
    await addPbi(this, title, number, name, [{ stage, record }]);
  });

Given("{string} and {string} each already have a `retro` label", function (a: string, b: string) {
  for (const name of [a, b]) repo(this, name).labels.set("retro", { ...DEFAULT_LABEL });
});

// PBI 547 reads this as an outcome too, after the factory acted: then it checks the repo has none, and changes nothing.
Given("{string} has no `retro` label", function (name: string) {
  if ((this as { stepType?: string }).stepType === "Outcome") {
    assert.ok(!repo(this, name).labels.has("retro"), `${name} has a retro label`);
    return;
  }
  repo(this, name).labels.delete("retro");
});

Given("{string} has a `retro` label with the colour {string} and the description {string}", function (name: string, color: string, description: string) {
  repo(this, name).labels.set("retro", { name: "retro", color, description });
});

Given("{string} has a {string} with the criterion {string}", function (name: string, path: string, criterion: string) {
  assert.equal(path, ".factory/dor.md");
  repo(this, name).dor = [criterion];
});

Given("{string} has no {string}", function (name: string, path: string) {
  assert.equal(path, ".factory/dor.md");
  repo(this, name).dor = null;
});

export function seedIssue(world: object, name: string, number: number, title: string, open: boolean, labels: string[]): void {
  const c = ctx(world);
  repo(world, name).issues.set(number, { repo: name, number, title, body: `${title}.`, open, labels, comments: [], filed: false, seq: ++c.seq });
  c.lastIssue = { repo: name, number };
}

Given("{string} has an open issue {int} {string} with the label {string}", function (name: string, n: number, title: string, label: string) {
  seedIssue(this, name, n, title, true, [label]);
});

Given("{string} has a closed issue {int} {string} with the label {string}", function (name: string, n: number, title: string, label: string) {
  seedIssue(this, name, n, title, false, [label]);
});

Given("{string} has an open issue {int} {string} without the label {string}", function (name: string, n: number, title: string, label: string) {
  seedIssue(this, name, n, title, true, ["bug"].filter((l) => l !== label));
});

function setCovers(world: object, name: string, n: number, problem: string, covers: boolean): void {
  const key = `${name}#${n}`;
  const c = ctx(world);
  const set = c.covers.get(key) ?? new Set<string>();
  if (covers) set.add(problem);
  else set.delete(problem);
  c.covers.set(key, set);
}

function namedIssue(world: object, n: number): string {
  const last = ctx(world).lastIssue;
  assert.ok(last && last.number === n, `no issue ${n} was named before`);
  return last.repo;
}

Given("issue {int} covers the problem {string}", function (n: number, problem: string) {
  setCovers(this, namedIssue(this, n), n, problem, true);
});

Given("issue {int} in {string} covers the problem {string}", function (n: number, name: string, problem: string) {
  setCovers(this, name, n, problem, true);
});

Given("issue {int} doesn't cover the problem {string}", function (n: number, problem: string) {
  setCovers(this, namedIssue(this, n), n, problem, false);
});

function improvementRows(table: DataTable): Record<string, string>[] {
  return [
    { section: "What went well", text: "Specify covered every criterion first time" },
    ...table.hashes().map((r) => ({ section: "What can be improved", ...r })),
  ];
}

Given("the Retro agent replies with a Retro whose improvements are:", function (table: DataTable) {
  retroCtx(this).replies = [{ kind: "retro", rows: improvementRows(table) }];
});

Given("the Retro agent's first call replies with a Retro whose improvements are:", function (table: DataTable) {
  retroCtx(this).replies[0] = { kind: "retro", rows: improvementRows(table) };
});

Given("{string} refuses the first retro PBI the factory tries to file there", function (name: string) {
  repo(this, name).refuse = 1;
});

// ---- the factory acts ----

When("the factory handles the Retro of {string} a second time", long, async function (title: string) {
  await fileRetro(deps(this), item(this, title).id);
});

When("the time comes to try the Retro's filing again", long, async function () {
  setNow(this, new Date(now(this).getTime() + DAY_MS));
  await sweep(this);
});

// ---- what was filed ----

export function filedIn(world: object, name: string): Issue[] {
  return [...repo(world, name).issues.values()].filter((i) => i.filed).sort((a, b) => a.seq - b.seq);
}

function allFiled(world: object): Issue[] {
  return [...ctx(world).repos.keys()].flatMap((n) => filedIn(world, n)).sort((a, b) => a.seq - b.seq);
}

function summary(world: object): string {
  const all = allFiled(world).map((i) => `${i.repo}#${i.number} ${JSON.stringify(i.title)}`);
  return all.length ? `filed: ${all.join(", ")}` : "nothing was filed";
}

function onlyOne(world: object, name: string): Issue {
  const filed = filedIn(world, name);
  assert.equal(filed.length, 1, `${filed.length} retro PBIs are filed in ${name}; ${summary(world)}`);
  const c = ctx(world);
  c.thatPbi = filed[0];
  c.thatRepo = name;
  return filed[0];
}

export function that(world: object): Issue {
  const i = ctx(world).thatPbi;
  assert.ok(i, "no retro PBI was named before");
  return i;
}

const linkTo = (name: string, n: number) => [issueUrl(name, String(n))!, `${name}#${n}`];

function assertLinks(body: string, name: string, n: number, what: string): void {
  const links = linkTo(name, n);
  assert.ok(links.some((l) => new RegExp(`${l.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?!\\d)`).test(body)),
    `${what} doesn't link to issue ${n} in ${name}:\n${body}`);
}

function assertLabels(i: Issue, labels: string[]): void {
  for (const l of labels) assert.ok(i.labels.includes(l), `${i.repo}#${i.number} carries ${JSON.stringify(i.labels)}, not "${l}"`);
}

Then("one retro PBI is filed in {string}", function (name: string) {
  onlyOne(this, name);
});

Then("{int} retro PBIs are filed in {string}", function (n: number, name: string) {
  const filed = filedIn(this, name);
  assert.equal(filed.length, n, `${filed.length} retro PBIs are filed in ${name}; ${summary(this)}`);
});

Then("{int} retro PBIs are filed in all", function (n: number) {
  assert.equal(allFiled(this).length, n, summary(this));
});

Then("no retro PBI is filed in {string}", function (name: string) {
  const filed = filedIn(this, name);
  assert.equal(filed.length, 0, `${filed.length} retro PBIs are filed in ${name}; ${summary(this)}`);
});

Then("that retro PBI carries the labels {string} and {string}", function (a: string, b: string) {
  assertLabels(that(this), [a, b]);
});

Then("each of them carries the labels {string} and {string}", function (a: string, b: string) {
  const all = allFiled(this);
  assert.ok(all.length > 0, summary(this));
  for (const i of all) assertLabels(i, [a, b]);
});

Then("each of them carries the label {string}", function (l: string) {
  const all = allFiled(this);
  assert.ok(all.length > 0, summary(this));
  for (const i of all) assertLabels(i, [l]);
});

Then("that retro PBI links back to issue {int} in {string}", function (n: number, name: string) {
  const i = that(this);
  assertLinks(i.body, name, n, `${i.repo}#${i.number}`);
});

Then("that retro PBI links to issue {int} in {string}", function (n: number, name: string) {
  const i = that(this);
  assertLinks(i.body, name, n, `${i.repo}#${i.number}`);
});

Then("each of them links back to issue {int} in {string}", function (n: number, name: string) {
  const all = allFiled(this);
  assert.ok(all.length > 0, summary(this));
  for (const i of all) assertLinks(i.body, name, n, `${i.repo}#${i.number}`);
});

Then("the retro PBI in {string} links back to issue {int} in {string}", function (where: string, n: number, name: string) {
  const i = onlyOne(this, where);
  assertLinks(i.body, name, n, `${i.repo}#${i.number}`);
});

Then("the retro PBI filed in {string} describes {string}", function (name: string, text: string) {
  const i = onlyOne(this, name);
  assert.ok(i.body.includes(text), `${i.repo}#${i.number} doesn't describe "${text}":\n${i.body}`);
});

Then("that retro PBI says it is an inefficiency in the Self Review stage", function () {
  const i = that(this);
  assert.match(i.body, /\binefficiency\b/i, `${i.repo}#${i.number} doesn't say it's an inefficiency:\n${i.body}`);
  assert.ok(i.body.includes("Self Review"), `${i.repo}#${i.number} doesn't name the Self Review stage:\n${i.body}`);
});

Then("that retro PBI names the record {string}", function (record: string) {
  const i = that(this);
  assert.ok(i.body.includes(record), `${i.repo}#${i.number} doesn't name the record "${record}":\n${i.body}`);
});

Then("the retro PBI filed in {string} has acceptance criteria", function (name: string) {
  const i = onlyOne(this, name);
  assert.match(i.body, /^#+\s*Acceptance criteria\s*\n(?:\s*\n)*\s*(?:[-*]|\d+\.)\s+\S/im,
    `${i.repo}#${i.number} has no acceptance criteria:\n${i.body}`);
});

Then("the retro PBI filed in {string} carries the label {string}", function (name: string, l: string) {
  assertLabels(onlyOne(this, name), [l]);
});

Then("the retro PBI for {string} is filed in {string}", function (text: string, name: string) {
  const matching = allFiled(this).filter((i) => i.body.includes(text));
  assert.equal(matching.length, 1, `${matching.length} retro PBIs describe "${text}"; ${summary(this)}`);
  assert.equal(matching[0].repo, name, `the retro PBI for "${text}" is filed in ${matching[0].repo}`);
});

function writesFor(world: object, name: string): WriteRequest[] {
  const w = ctx(world).writes.filter((r) => r.repo === name);
  assert.ok(w.length > 0, `no request was made to write a retro PBI for ${name}`);
  return w;
}

Then("the request to write the retro PBI for {string} lists the criterion {string} word for word", function (name: string, criterion: string) {
  for (const w of writesFor(this, name)) assert.ok(w.prompt.includes(criterion), `the request doesn't list "${criterion}":\n${w.prompt}`);
});

Then("the request to write the retro PBI for {string} lists every criterion of the factory's default Definition of Ready", async function (name: string) {
  const dor = await loadPolicy(async () => null, "dor");
  assert.ok(dor && dor.criteria.length > 0, "the factory's default dor.md has no criteria");
  for (const w of writesFor(this, name)) {
    for (const c of dor.criteria) assert.ok(w.prompt.includes(c.text), `the request doesn't list "${c.text}":\n${w.prompt}`);
  }
});

// ---- comments ----

/** Every issue in every fake repo of the scenario, the ones it seeded and the retro PBIs filed. */
export function allIssues(world: object): Issue[] {
  return [...ctx(world).repos.values()].flatMap((r) => [...r.issues.values()]);
}

export function issue(world: object, name: string, n: number): Issue {
  const i = repo(world, name).issues.get(n);
  assert.ok(i, `no issue ${n} in ${name}`);
  return i;
}

Then("issue {int} in {string} gets one comment", function (n: number, name: string) {
  const i = issue(this, name, n);
  assert.equal(i.comments.length, 1, `issue ${n} in ${name} got ${i.comments.length} comments; ${summary(this)}`);
  ctx(this).thatComment = i.comments[0];
});

Then("issue {int} in {string} gets no comment", function (n: number, name: string) {
  const i = issue(this, name, n);
  assert.equal(i.comments.length, 0, `issue ${n} in ${name} got comments:\n${i.comments.join("\n---\n")}`);
});

Then("issue {int} in {string} stays closed", function (n: number, name: string) {
  assert.equal(issue(this, name, n).open, false, `issue ${n} in ${name} was reopened`);
});

function theComment(world: object): string {
  const body = ctx(world).thatComment;
  assert.ok(body !== undefined, "no comment was named before");
  return body;
}

Then("that comment describes {string} in the Green stage", function (text: string) {
  const body = theComment(this);
  assert.ok(body.includes(text), `the comment doesn't describe "${text}":\n${body}`);
  assert.ok(body.includes("Green"), `the comment doesn't name the Green stage:\n${body}`);
});

Then("that comment links back to issue {int} in {string}", function (n: number, name: string) {
  assertLinks(theComment(this), name, n, "the comment");
});

Then("no comment is added to that retro PBI", function () {
  const i = that(this);
  assert.equal(i.comments.length, 0, `${i.repo}#${i.number} got comments:\n${i.comments.join("\n---\n")}`);
});

// ---- labels ----

Then("{string} has a `retro` label", function (name: string) {
  assert.ok(repo(this, name).labels.has("retro"), `${name} has no retro label`);
});

Then("the factory created the `retro` label in {string} once", function (name: string) {
  const made = repo(this, name).created.filter((l) => l.name === "retro").length;
  assert.equal(made, 1, `the factory created the retro label in ${name} ${made} times`);
});

Then("the factory created no label in {string}", function (name: string) {
  const made = repo(this, name).created;
  assert.equal(made.length, 0, `the factory created ${made.map((l) => l.name).join(", ")} in ${name}`);
});

Then("the `retro` label in {string} still has the colour {string} and the description {string}", function (name: string, color: string, description: string) {
  const l = repo(this, name).labels.get("retro");
  assert.ok(l, `${name} has no retro label`);
  assert.deepEqual({ color: l.color, description: l.description }, { color, description });
});
