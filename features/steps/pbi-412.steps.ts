// Step definitions for features/pbi-412-approved-feature-change-commits-once.feature.
//
// The scenarios of @ac-1 and @ac-2 run on PBI 365's steps, which set up item 482 as it waits in FeatureChangeRequest,
// with PBI 18's harness as the repo: a bare origin with a working clone. The comment, the item page, the decision
// records and the Thens about the branch and the lock are PBI 365's. On top of them:
// - The repo is a fake. Its commitFiles is the fake adapter's, fakeRepoHost's in src/adapters/fake.ts, given the
//   origin's branch as its head holds the files it's asked to commit. When the fake answers with the head, it added no
//   commit, and neither does the origin. When it answers with a new commit, these steps make that commit on the origin
//   the way PBI 365's steps do, and answer its sha.
// - "The head already holds the file as the green stage proposed it" commits the proposed version to the branch before
//   the stage asks, so it is part of the branch the stage asked from, and "the item's branch has no new commit" counts
//   from there.
// - "The factory's record of the next decision fails after the approval commit is made" puts a trigger on the event
//   table that fails the first decision recorded on item 482, once, so the transaction that made the commit rolls back.
//   A comment or a press that meets that failure doesn't fail its step: the worker would run the comment's row again.
//
// The scenarios of @ac-3 drive fakeRepoHost alone, on the branch "factory/pbi-482-r1" of "acme/app". A feature file
// "reading" a step holds a small feature whose one scenario ends in that step.
import { After, Before, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fakeRepoHost } from "../../src/adapters/fake.ts";
import { commit, ensure } from "./pbi-152.steps.ts";
import { begin, built, CODE, end, head, lock, pressInRequest, proposed, recorded } from "./pbi-365.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

const REPO = "acme/app";
const TRIGGER = "pbi412_fail_decision";
const FAILURE = "pbi412: the record of the decision failed";

type Fake = {
  host: ReturnType<typeof fakeRepoHost>;
  branch: string;
  /** The branch's line before the factory committed, oldest first. */
  before: string[];
  returned: string[];
  last: { path: string; text: string }[];
};

type Ctx = { trigger: boolean; fake?: Fake };

function mine(world: object): Ctx {
  const x = (world as { pbi412?: Ctx }).pbi412;
  assert.ok(x, "the PBI 412 scenario wasn't set up");
  return x;
}

const pool = () => need().pool;

function x365(world: object) {
  const x = (world as { pbi365?: Parameters<typeof lock>[0] }).pbi365;
  assert.ok(x, "PBI 365's steps weren't set up");
  return x;
}

Before({ tags: "@pbi-412", ...long }, async function () {
  (this as { pbi412?: Ctx }).pbi412 = { trigger: false };
});

Before({ tags: "@pbi-412 and not @ac-3", ...long }, async function () {
  await begin(this);
  const x = x365(this);
  x.commitFiles = (p, plain) => throughTheFake(this, p, plain);
});

After({ tags: "@pbi-412", ...long }, async function () {
  const x = (this as { pbi412?: Ctx }).pbi412;
  if (x?.trigger) {
    await pool().query(`drop trigger if exists ${TRIGGER} on event; drop function if exists ${TRIGGER}(); drop sequence if exists ${TRIGGER}`);
  }
});

After({ tags: "@pbi-412 and not @ac-3", ...long }, async function () {
  await end(this);
});

// ---- the repo, through the fake adapter's commitFiles ----

function originText(world: object, rev: string, path: string): string | null {
  const c = (world as { pbi18?: { root: string; origin: string } }).pbi18!;
  try {
    return execFileSync("git", ["--git-dir", c.origin, "show", `${rev}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

type CommitFiles = { repo: string; branch: string; message: string; files: { path: string; text: string }[] };

/** The fake adapter decides whether the files make a commit, given the branch's head as the origin holds it. */
async function throughTheFake(world: object, p: CommitFiles, plain: (p: CommitFiles) => Promise<string>): Promise<string> {
  const top = head(world);
  const fake = fakeRepoHost();
  fake.branches.set(`${p.repo}@${p.branch}`, [top]);
  for (const f of p.files) {
    const text = originText(world, top, f.path);
    if (text !== null) fake.files.set(`${p.repo}@${top}:${f.path}`, text);
  }
  const sha = await fake.commitFiles(p);
  return sha === top ? top : plain(p);
}

// ---- the branch before the stage asks ----

/** Adds a commit to the checkout holding each file as the green stage proposed it. */
function holdProposed(world: object, paths: () => string[]) {
  x365(world).beforeAsk.push((dir) => {
    for (const p of paths()) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), proposed(p));
    }
    commit(dir, "green: the feature change it proposes");
  });
}

Given("the head of item {int}'s branch already holds {string} as the green stage proposed it", function (_item: number, path: string) {
  holdProposed(this, () => [path]);
});

Given("an earlier commit on item {int}'s branch holds {string} as the green stage proposed it", function (_item: number, path: string) {
  holdProposed(this, () => [path]);
});

Given("the green stage then pushed its change to {string} on top of that commit", function (path: string) {
  x365(this).beforeAsk.push((dir) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), CODE);
    commit(dir, "green: hold empty orders");
  });
});

Given("the head of item {int}'s branch already holds both files as the green stage proposed them", function (_item: number) {
  holdProposed(this, () => {
    const { m } = ensure(this);
    assert.equal(m.lockedFiles.length, 2, "two feature files weren't locked at sign-off");
    return m.lockedFiles;
  });
});

// ---- the decision ----

Given("the factory's record of the next decision on item {int} fails after the approval commit is made", long, async function (_item: number) {
  const x = await built(this);
  x.failing = FAILURE;
  mine(this).trigger = true;
  await pool().query(`drop trigger if exists ${TRIGGER} on event; drop sequence if exists ${TRIGGER}; create sequence ${TRIGGER}`);
  await pool().query(`
    create or replace function ${TRIGGER}() returns trigger language plpgsql as $$
    begin
      if new.kind = 'decision' and new.item_id = '${x.itemId}' and nextval('${TRIGGER}') = 1 then
        raise exception '${FAILURE}';
      end if;
      return new;
    end $$`);
  await pool().query(`create trigger ${TRIGGER} before insert on event for each row execute function ${TRIGGER}()`);
});

When("{string} presses {string} next to the feature change request on item {int}'s page", long, async function (login: string, label: string, _item: number) {
  await pressInRequest(this, login, label);
});

Given("{string} has pressed {string} next to the feature change request on item {int}'s page", long, async function (login: string, label: string, _item: number) {
  await pressInRequest(this, login, label);
});

When("{string} presses {string} next to the feature change request on item {int}'s page again", long, async function (login: string, label: string, _item: number) {
  await pressInRequest(this, login, label);
});

// ---- the branch and the lock ----

Then("the lock of item {int} is the head of the item's branch", long, async function (_item: number) {
  const x = await built(this);
  const l = await lock(x);
  assert.equal(l, head(this), "the lock isn't the head of the item's branch");
});

Then("the feature change request on item {int} is recorded as approved by {string} once", long, async function (_item: number, login: string) {
  await recorded(this, "approve", login);
});

// ---- the fake repo on its own (@ac-3) ----

/** A feature file whose one scenario ends in `step`. */
const reading = (path: string, step: string) =>
  `Feature: ${path}\n\n  Scenario: ${path}\n    Given an order\n    ${step}\n`;

function fake(world: object): Fake {
  const f = mine(world).fake;
  assert.ok(f, "no fake repo was set up");
  return f;
}

function fakeRepo(world: object, branch: string, commits: Record<string, string>[]) {
  const host = fakeRepoHost();
  const line: string[] = [];
  commits.forEach((files, i) => {
    const sha = `seed-${i + 1}`;
    if (line.length) host.parents.set(`${REPO}@${sha}`, line.at(-1)!);
    for (const [path, text] of Object.entries(files)) host.files.set(`${REPO}@${sha}:${path}`, text);
    line.push(sha);
  });
  host.branches.set(`${REPO}@${branch}`, line);
  mine(world).fake = { host, branch, before: [...line], returned: [], last: [] };
}

function line(f: Fake): string[] {
  return f.host.branches.get(`${REPO}@${f.branch}`) ?? [];
}

Given("a fake repo whose branch {string} has {string} at its head reading {string}", function (branch: string, path: string, step: string) {
  fakeRepo(this, branch, [{ "README.md": "acme/app\n" }, { [path]: reading(path, step) }]);
});

Given("a fake repo whose branch {string} has {string} reading {string} in a commit below its head", function (branch: string, path: string, step: string) {
  fakeRepo(this, branch, [{ "README.md": "acme/app\n" }, { [path]: reading(path, step) }]);
});

Given("the head of {string} changes only {string}", function (branch: string, path: string) {
  const f = fake(this);
  assert.equal(f.branch, branch, `the fake repo's branch is ${f.branch}`);
  const l = line(f);
  const sha = `seed-${l.length + 1}`;
  f.host.parents.set(`${REPO}@${sha}`, l.at(-1)!);
  f.host.files.set(`${REPO}@${sha}:${path}`, CODE);
  l.push(sha);
  f.before = [...l];
});

Given("a fake repo whose branch {string} has at its head {string} reading {string} and {string} reading {string}",
  function (branch: string, a: string, stepA: string, b: string, stepB: string) {
    fakeRepo(this, branch, [{ "README.md": "acme/app\n" }, { [a]: reading(a, stepA), [b]: reading(b, stepB) }]);
  });

async function commitToFake(world: object, branch: string, files: { path: string; text: string }[]) {
  const f = fake(world);
  f.last = files;
  f.returned.push(await f.host.commitFiles({ repo: REPO, branch, message: "Feature change approved", files }));
}

When("the factory commits {string} reading {string} to {string}", async function (path: string, step: string, branch: string) {
  await commitToFake(this, branch, [{ path, text: reading(path, step) }]);
});

When("the factory commits {string} reading {string} to {string} again", async function (path: string, step: string, branch: string) {
  await commitToFake(this, branch, [{ path, text: reading(path, step) }]);
});

When("the factory commits {string} reading {string} and {string} reading {string} to {string}",
  async function (a: string, stepA: string, b: string, stepB: string, branch: string) {
    await commitToFake(this, branch, [{ path: a, text: reading(a, stepA) }, { path: b, text: reading(b, stepB) }]);
  });

When("the factory commits the same two files to {string} again", async function (branch: string) {
  const f = fake(this);
  assert.equal(f.last.length, 2, "no two files were committed before");
  await commitToFake(this, branch, f.last);
});

function added(f: Fake): string[] {
  const l = line(f);
  assert.deepEqual(l.slice(0, f.before.length), f.before, "the branch's commits before the factory's changed");
  return l.slice(f.before.length);
}

Then("{string} has no new commit", function (branch: string) {
  const f = fake(this);
  assert.equal(f.branch, branch);
  assert.deepEqual(added(f), [], `${branch} has a new commit`);
});

Then("{string} has exactly one new commit", function (branch: string) {
  const f = fake(this);
  assert.equal(f.branch, branch);
  const a = added(f);
  assert.equal(a.length, 1, `${branch} has ${a.length} new commits`);
});

Then("the commit returned is the head of {string}", function (branch: string) {
  const f = fake(this);
  assert.equal(f.branch, branch);
  assert.equal(f.returned.length, 1, "the factory didn't commit once");
  assert.equal(f.returned[0], line(f).at(-1), `the commit returned isn't the head of ${branch}`);
});

Then("both commits returned are that new commit", function () {
  const f = fake(this);
  const a = added(f);
  assert.equal(a.length, 1, `the branch has ${a.length} new commits`);
  assert.deepEqual(f.returned, [a[0], a[0]], "the commits returned aren't both the one new commit");
});

Then("at that commit {string} reads {string}", async function (path: string, step: string) {
  const f = fake(this);
  const a = added(f);
  assert.equal(a.length, 1, `the branch has ${a.length} new commits`);
  const text = await f.host.readFile(REPO, a[0], path);
  assert.equal(text, reading(path, step), `${path} at the new commit doesn't read "${step}"`);
});
