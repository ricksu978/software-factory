// PBI 452: a Retro files a retro PBI for each mistake or inefficiency, or comments on an open one.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { AgentArgs, AgentResult } from "../agent/run.ts";
import { RULES_HEADING, SPEC_PATH } from "../gate/rule-changes.ts";
import type { Policy } from "../policy/policy.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import type { RetroImprovement } from "./retro.ts";
import { MAX_TRIES, RETRY_BASE_MS } from "./retro.ts";
import {
  agentCovering, coveringPrompt, fileDueRetros, holdsPlaceholder, PLACEHOLDER, readFactoryRules, specForWriter, fileRetro, filingMarker, parseCovering, parseWrittenPbi, repoFor, retroComment, retroPbiBody, retroView,
  sourceBoards, sourceLink, writerPrompt, RETRO_LABEL, type RepoLabel, type RetroBoard, type RetroFilingDeps, type RetroIssue, type RetroTracker,
} from "./retro-filing.ts";

const imp: RetroImprovement = { text: "Green broke a lint rule", kind: "inefficiency", stage: "Green", record: "Green attempt 1 transcript", about: "code" };
const source = { title: "Checkout", repo: "acme/shop", externalId: "120" };
const specHtml = (rule: string) =>
  `<html><body><section id="s6">\n<h2><span class="n">06</span> Leases</h2>\n<p>${rule}</p>\n</section></body></html>`;
const issue = (number: number, open = true, body = "b"): RetroIssue => ({ repo: "acme/shop", number, title: `#${number}`, body, open, labels: [RETRO_LABEL] });

describe("where a retro PBI goes and what it says", () => {
  test("a process problem goes to the factory's repo, and a code problem to the item's", () => {
    assert.equal(repoFor("process", "acme/factory", "acme/shop"), "acme/factory");
    assert.equal(repoFor("code", "acme/factory", "acme/shop"), "acme/shop");
    assert.equal(repoFor("code", "acme/factory", null), null);
  });

  test("links back to the item's issue, or names it when there's no issue address", () => {
    assert.equal(sourceLink(source), "https://github.com/acme/shop/issues/120");
    assert.equal(sourceLink({ ...source, externalId: "PVTI_x" }), "acme/shop#PVTI_x");
    assert.equal(sourceLink({ ...source, repo: null }), '"Checkout"');
  });

  test("the writer is asked for the problem against every criterion of the repo's Definition of Ready", () => {
    const dor: Policy = { name: "dor", source: "repo", sha: "s", text: "# DoR\n\n- [ ] Names the screen it changes\n", criteria: [] };
    const p = writerPrompt({ source, imp, repo: "acme/shop", dor, closed: [issue(250, false)] });
    for (const s of ["acme/shop", "Names the screen it changes", imp.text, "inefficiency", "Green attempt 1 transcript", "acme/shop#250", '"acceptanceCriteria"']) {
      assert.ok(p.includes(s), s);
    }
  });

  test("the writer for the factory's repo is given each rules file in its own block, the spec read as the check reads it (PBI 752)", () => {
    const dor: Policy = { name: "dor", source: "repo", sha: "s", text: "- [ ] x", criteria: [] };
    const rules = [
      { path: SPEC_PATH, text: specForWriter(specHtml("A lease lasts <em>ten</em> minutes &amp; renews.")) },
      { path: ".factory/dor.md", text: "- [ ] Testable.\n" },
    ];
    const p = writerPrompt({ source, imp, repo: "acme/factory", dor, closed: [], rules });
    assert.ok(p.includes(`<factory-rules path="${SPEC_PATH}">\n§6 Leases\nA lease lasts ten minutes & renews.\n</factory-rules>`), p);
    assert.ok(p.includes('<factory-rules path=".factory/dor.md">\n- [ ] Testable.\n</factory-rules>'), p);
    assert.ok(p.includes("## Changes the factory's rules") && p.includes(PLACEHOLDER));
    assert.ok(p.includes("couldn't be quoted"), p);
    assert.ok(!writerPrompt({ source, imp, repo: "acme/shop", dor, closed: [] }).includes("<factory-rules"));
  });

  test("the factory's rules are read from main, and a spec that can't be read throws naming its path (PBI 752)", async () => {
    const files: Record<string, string> = { [SPEC_PATH]: specHtml("Rule."), "policy/risk.md": "- [ ] Risky." };
    const tracker = { readFile: async (_r: string, path: string) => files[path] ?? null } as RetroTracker;
    assert.deepEqual((await readFactoryRules(tracker, "acme/factory")).map((f) => f.path), [SPEC_PATH, "policy/risk.md"]);
    delete files[SPEC_PATH];
    await assert.rejects(readFactoryRules(tracker, "acme/factory"), (e: Error) => e.message.includes(SPEC_PATH));
  });

  test("a placeholder Before or After of a rule change is caught, and the words elsewhere aren't (PBI 752)", () => {
    const w = { title: "t", body: "b", acceptanceCriteria: ["c"] };
    const change = (before: string, after: string) =>
      `Why.\n\n${RULES_HEADING}\n\n### Spec §6\n\n**Before**\n\n> ${before}\n\n**After**\n\n> ${after}`;
    assert.equal(holdsPlaceholder(w), false);
    assert.equal(holdsPlaceholder({ ...w, body: change("To be filled in", "New rule.") }), true);
    assert.equal(holdsPlaceholder({ ...w, body: change("Old rule.", "to be filled in.") }), true);
    assert.equal(holdsPlaceholder({ ...w, body: change("Old rule.", "New rule.") }), false);
    // The form #749 was filed with: marks before the phrase, and sentences after it.
    const filed749 = "*(To be filled in before approval: the CI row of the spec §6 stage table, quoted word for word from `main`. The author of this item could not read `main` when writing it, so the current text is not reproduced here rather than paraphrased.)*";
    assert.equal(holdsPlaceholder({ ...w, body: change(filed749, "New CI row.") }), true);
    // A rule that only mentions the phrase isn't one.
    assert.equal(holdsPlaceholder({ ...w, body: change('A PBI that still holds a "To be filled in" placeholder isn\'t filed.', "New rule.") }), false);
    // Outside the rules heading, as in a code PBI for an item's repo, the words are the PBI's own.
    assert.equal(holdsPlaceholder({ ...w, body: "**Before**\n\n> To be filled in" }), false);
    assert.equal(holdsPlaceholder({ title: "The address field is to be filled in before checkout", body: "The address is to be filled in.", acceptanceCriteria: ["to be filled in"] }), false);
  });

  test("reads the writer's PBI, and turns down one without a title or a criterion", () => {
    const ok = { title: "Stop it", body: "Why", acceptanceCriteria: ["It stops"] };
    assert.deepEqual(parseWrittenPbi("Here:\n" + JSON.stringify(ok)), { title: "Stop it", body: "Why", acceptanceCriteria: ["It stops"] });
    for (const broken of [{ title: "" }, { acceptanceCriteria: [] }, { acceptanceCriteria: [""] }, { body: 3 }]) {
      assert.equal(parseWrittenPbi(JSON.stringify({ ...ok, ...broken })), null, JSON.stringify(broken));
    }
    assert.equal(parseWrittenPbi("no"), null);
  });

  test("a retro PBI's body holds its criteria, the problem, the link back, the closed ones and its marker", () => {
    const body = retroPbiBody({
      written: { title: "t", body: "Why", acceptanceCriteria: ["It stops"] }, imp, source, closed: [issue(250, false)], marker: filingMarker("r", 0),
    });
    assert.match(body, /^## Acceptance criteria\n\n- It stops$/m);
    for (const s of [imp.text, "an inefficiency in the Green stage", imp.record, "https://github.com/acme/shop/issues/120", "https://github.com/acme/shop/issues/250", "<!-- factory-retro r#0 -->"]) {
      assert.ok(body.includes(s), s);
    }
  });

  test("a comment holds the new occurrence and the link back", () => {
    const body = retroComment({ imp, source, marker: filingMarker("r", 1) });
    for (const s of [imp.text, "Green stage", "https://github.com/acme/shop/issues/120"]) assert.ok(body.includes(s), s);
  });

  test("the coverage check names each candidate, and keeps its answer to them", () => {
    const p = coveringPrompt(imp, [issue(300), issue(250, false)]);
    assert.ok(p.includes("#300 (open)") && p.includes("#250 (closed)"));
    assert.deepEqual(parseCovering('{"covering": [300, 7]}', [issue(300)]), [300]);
    assert.equal(parseCovering("none", [issue(300)]), null);
  });

  test("an ordinary open issue gets a shorter clip in the coverage check than a retro PBI (PBI 547)", () => {
    const body = "x".repeat(2000);
    const p = coveringPrompt(imp, [{ ...issue(300), body }, { ...issue(301), body, labels: ["bug"] }]);
    const line = (n: number) => p.split("\n").find((l) => l.startsWith(`- #${n} `))!;
    assert.ok(line(300).includes(`${"x".repeat(800)}…`));
    assert.ok(line(301).includes(`${"x".repeat(200)}…`) && !line(301).includes("x".repeat(201)));
  });
});

describe("filing a Retro", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let sourceId: string;
  const at = new Date("2026-12-05T12:00:00Z");

  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.pool.query("truncate item, backlog_source cascade");
    sourceId = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
  });

  async function recorded(improvements: RetroImprovement[]): Promise<string> {
    const id = (await db.pool.query<{ id: string }>(
      "insert into item (source_id, external_id, title, state, repo) values ($1, '120', 'Checkout', 'Done', 'acme/shop') returning id", [sourceId],
    )).rows[0].id;
    await db.pool.query(
      "insert into retro (item_id, queued_at, due_at, body, recorded_at) values ($1, $2, $2, $3, $2)",
      [id, at, JSON.stringify({ wentWell: [], canBeImproved: improvements })],
    );
    return id;
  }

  type Fake = RetroTracker & {
    issues: (RetroIssue & { comments: string[] })[]; labels: Map<string, RepoLabel>; refuse: number; files: Map<string, string>;
  };
  function fake(): Fake {
    const t: Fake = {
      issues: [], labels: new Map(), refuse: 0, files: new Map([[`acme/factory:${SPEC_PATH}`, specHtml("A lease lasts ten minutes.")]]),
      async issuesWithLabel(repo, label) {
        return t.issues.filter((i) => i.repo === repo && i.labels.includes(label));
      },
      async openIssues(repo) {
        return t.issues.filter((i) => i.repo === repo && i.open);
      },
      async fileIssue(repo, p) {
        if (t.refuse > 0 && t.refuse--) throw new Error("502");
        const number = 1000 + t.issues.length;
        t.issues.push({ repo, number, title: p.title, body: p.body, open: true, labels: p.labels, comments: [] });
        return number;
      },
      async comment(repo, number, body) {
        t.issues.find((i) => i.repo === repo && i.number === number)!.comments.push(body);
      },
      async label(repo, name) {
        return t.labels.get(`${repo}:${name}`) ?? null;
      },
      async createLabel(repo, l) {
        t.labels.set(`${repo}:${l.name}`, l);
      },
      async readFile(repo, path) {
        return t.files.get(`${repo}:${path}`) ?? null;
      },
    };
    return t;
  }

  function deps(
    tracker: Fake, covers: number[] = [], now = at, boards: Record<string, RetroBoard> = {}, body = "Why",
  ): RetroFilingDeps & { writes: AgentArgs[] } {
    const writes: AgentArgs[] = [];
    return {
      pool: db.pool, now: () => now, factoryRepo: "acme/factory", optInLabel: "factory", tracker, model: "m", writes,
      boardFor: async (repo) => boards[repo] ?? null,
      covering: async (_i, candidates) => candidates.map((c) => c.number).filter((n) => covers.includes(n)),
      writer: async (a): Promise<AgentResult> => {
        writes.push(a);
        const text = JSON.stringify({ title: "Stop it", body, acceptanceCriteria: ["It stops"] });
        return { ok: true, text, model: "m", tokensIn: 1, tokensOut: 1, costUsd: 0, usage: null, transcript: "", limit: null };
      },
    };
  }

  test("files each improvement in its repo with both labels, creating the retro label once, and only once", async () => {
    const id = await recorded([imp, { ...imp, text: "Other" }, { ...imp, about: "process" }]);
    const t = fake();
    const d = deps(t);
    await fileDueRetros(d);
    assert.deepEqual(t.issues.map((i) => [i.repo, i.labels]), [
      ["acme/shop", ["factory", "retro"]], ["acme/shop", ["factory", "retro"]], ["acme/factory", ["factory", "retro"]],
    ]);
    assert.deepEqual([...t.labels.keys()], ["acme/shop:retro", "acme/factory:retro"]);
    await fileRetro(d, id);
    await fileDueRetros(d);
    assert.equal(t.issues.length, 3);
    assert.equal(d.writes.length, 3);
  });

  test("the item page's Retro: pending while open or waiting, then both sections with the PBI each improvement went to (PBI 453)", async () => {
    const open = (await db.pool.query<{ id: string }>(
      "insert into item (source_id, external_id, title, state) values ($1, '121', 'Open', 'InProgress') returning id", [sourceId],
    )).rows[0].id;
    assert.deepEqual(await retroView(db.pool, open), { state: "pending" });
    // It ran a stage, so its Retro waits as pending (PBI 710).
    const run = (await db.pool.query<{ id: string }>(
      "insert into run (item_id, run_number, config_sha, sop_version, scenarios_sha) values ($1, 1, 'c', 'default@1', 's') returning id", [open],
    )).rows[0].id;
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'green', 1, 'passed')", [run]);
    await db.pool.query("update item set state = 'Done', final_stage = 'Done' where id = $1", [open]);
    assert.deepEqual(await retroView(db.pool, open), { state: "none" });
    await db.pool.query("insert into retro (item_id, queued_at, due_at) values ($1, $2, $2)", [open, at]);
    assert.deepEqual(await retroView(db.pool, open), { state: "pending" });
    await db.pool.query("update retro set given_up_at = $2, tries = 8 where item_id = $1", [open, at]);
    assert.deepEqual(await retroView(db.pool, open), { state: "given up", tries: 8 });

    const id = await recorded([imp, { ...imp, text: "Other", about: "process" }]);
    await db.pool.query("update item set final_stage = 'Done' where id = $1", [id]);
    const t = fake();
    t.issues.push({ repo: "acme/factory", number: 300, title: "Other", body: "b", open: true, labels: [RETRO_LABEL], comments: [] });
    await fileDueRetros(deps(t, [300]));
    assert.deepEqual(await retroView(db.pool, id), {
      state: "recorded", filing: "done", wentWell: [],
      canBeImproved: [
        { ...imp, pbi: { repo: "acme/shop", number: 1001, action: "filed", url: "https://github.com/acme/shop/issues/1001" } },
        { ...imp, text: "Other", about: "process", pbi: { repo: "acme/factory", number: 300, action: "commented", url: "https://github.com/acme/factory/issues/300" } },
      ],
    });
  });

  test("the item page's Retro shows an improvement not filed yet with no PBI (PBI 453)", async () => {
    const id = await recorded([imp]);
    await db.pool.query("update item set final_stage = 'Done' where id = $1", [id]);
    const view = await retroView(db.pool, id);
    assert.equal(view.state, "recorded");
    assert.deepEqual(view.state === "recorded" && view.canBeImproved.map((i) => i.pbi), [null]);
    assert.equal(view.state === "recorded" && view.filing, "due");
    // No later try files it once the filing is done without it, as for a code problem of an item with no repo, or given up.
    await db.pool.query("update retro set filing_given_up_at = $2, filing_tries = 8 where item_id = $1", [id, at]);
    const givenUp = await retroView(db.pool, id);
    assert.equal(givenUp.state === "recorded" && givenUp.filing, "given up");
    await db.pool.query("update retro set filing_given_up_at = null, filed_at = $2 where item_id = $1", [id, at]);
    const done = await retroView(db.pool, id);
    assert.equal(done.state === "recorded" && done.filing, "done");
  });

  test("the item page's Retro: a split parent and an item abandoned before it was queued have none (PBI 453)", async () => {
    for (const state of ["Split", "Abandoned"]) {
      const id = (await db.pool.query<{ id: string }>(
        "insert into item (source_id, external_id, title, state) values ($1, $2, 't', $3) returning id", [sourceId, `none-${state}`, state],
      )).rows[0].id;
      assert.deepEqual(await retroView(db.pool, id), { state: "none" }, state);
    }
  });

  test("the item page's Retro: an item closed before any stage ran has none, queued or settled (PBI 710)", async () => {
    const id = (await db.pool.query<{ id: string }>(
      "insert into item (source_id, external_id, title, state, final_stage) values ($1, '130', 'Dark mode', 'Abandoned', 'Not Done') returning id", [sourceId],
    )).rows[0].id;
    await db.pool.query("insert into run (item_id, run_number, config_sha, sop_version, scenarios_sha) values ($1, 1, 'c', 'default@1', 's')", [id]);
    assert.deepEqual(await retroView(db.pool, id), { state: "none" });
    await db.pool.query("insert into retro (item_id, queued_at, due_at) values ($1, $2, $2)", [id, at]);
    assert.deepEqual(await retroView(db.pool, id), { state: "none" });
    await db.pool.query("update retro set recorded_at = $2, filed_at = $2 where item_id = $1", [id, at]);
    assert.deepEqual(await retroView(db.pool, id), { state: "none" });
  });

  /** A board that maps a repo, recording each issue put on it, and refusing the first `refuse` adds. */
  function boardOf(optInLabel: string, refuse = 0): RetroBoard & { added: string[] } {
    const b = {
      optInLabel, added: [] as string[],
      async add(repo: string, number: number) {
        if (refuse > 0 && refuse--) throw new Error("502");
        b.added.push(`${repo}#${number}`);
      },
    };
    return b;
  }

  test("each retro PBI goes on the board that maps the repo it's filed in, carrying that board's opt-in label", async () => {
    await recorded([imp, { ...imp, about: "process" }]);
    const t = fake();
    const shop = boardOf("ready-for-factory");
    const factory = boardOf("factory-work");
    await fileDueRetros(deps(t, [], at, { "acme/shop": shop, "acme/factory": factory }));
    assert.deepEqual(t.issues.map((i) => [i.repo, i.labels]), [["acme/shop", ["ready-for-factory", "retro"]], ["acme/factory", ["factory-work", "retro"]]]);
    assert.deepEqual(shop.added, ["acme/shop#1000"]);
    assert.deepEqual(factory.added, ["acme/factory#1001"]);
  });

  test("a retro PBI filed in a repo no board maps carries the default opt-in label, and is still recorded", async () => {
    const id = await recorded([imp]);
    const t = fake();
    await fileDueRetros(deps(t));
    assert.deepEqual(t.issues.map((i) => i.labels), [["factory", "retro"]]);
    const { rows } = await db.pool.query<{ filed_at: Date | null }>("select filed_at from retro where item_id = $1", [id]);
    assert.ok(rows[0].filed_at);
  });

  test("a retro PBI filed but refused by the board is put on it on the next try, and not filed again", async () => {
    await recorded([imp]);
    const t = fake();
    const shop = boardOf("factory", 1);
    await fileDueRetros(deps(t, [], at, { "acme/shop": shop }));
    assert.equal(t.issues.length, 1);
    assert.deepEqual(shop.added, []);
    await fileDueRetros(deps(t, [], new Date(at.getTime() + RETRY_BASE_MS), { "acme/shop": shop }));
    assert.equal(t.issues.length, 1);
    assert.deepEqual(shop.added, ["acme/shop#1000"]);
  });

  test("a covered problem only gets a comment, and puts nothing on the board", async () => {
    await recorded([imp]);
    const t = fake();
    t.issues.push({ ...issue(300), comments: [] });
    const shop = boardOf("factory");
    await fileDueRetros(deps(t, [300], at, { "acme/shop": shop }));
    assert.deepEqual(shop.added, []);
  });

  test("the board for a repo is the first source by URL whose repo_map names it and that can take issues", async () => {
    const added: string[] = [];
    const board = (tag: string) => ({ addRepoIssue: async (r: string, n: number, st: string) => { added.push(`${tag} ${r}#${n} ${st}`); } });
    const ids = (await db.pool.query<{ id: string }>(
      `insert into backlog_source (adapter, url, repo_map) values
         ('github', 'https://github.com/orgs/acme/projects/2', '{"acme/shop": "x"}'),
         ('github', 'https://github.com/orgs/acme/projects/1', '{"acme/shop": "y", "acme/factory": "z"}')
       returning id`,
    )).rows.map((r) => r.id);
    const file = (tag: string, optInLabel: string) => ({ board: board(tag) as never, optInLabel, backlogStatus: "Backlog", criteriaHeading: "AC" });
    const boardFor = sourceBoards(db.pool, [{ id: ids[0], file: file("p2", "two") }, { id: ids[1], file: file("p1", "one") }]);
    const shop = await boardFor("acme/shop");
    assert.equal(shop?.optInLabel, "one");
    await shop!.add("acme/shop", 5);
    assert.deepEqual(added, ["p1 acme/shop#5 Backlog"]);
    assert.equal(await boardFor("acme/other"), null);
    assert.equal(await sourceBoards(db.pool, [{ id: ids[1] }])("acme/factory"), null, "a source that can't file has no board");
  });

  test("comments on an open covering retro PBI, and links a new one to a closed one", async () => {
    await recorded([imp]);
    const t = fake();
    t.issues.push({ ...issue(300), comments: [] }, { ...issue(250, false), comments: [] });
    await fileDueRetros(deps(t, [300, 250]));
    assert.equal(t.issues.find((i) => i.number === 300)!.comments.length, 1);
    assert.equal(t.issues.length, 2);

    await db.pool.query("truncate item cascade");
    await recorded([imp]);
    const u = fake();
    u.issues.push({ ...issue(250, false), comments: [] });
    await fileDueRetros(deps(u, [250]));
    assert.equal(u.issues.length, 2);
    assert.ok(u.issues[1].body.includes("https://github.com/acme/shop/issues/250"));
    assert.equal(u.issues[0].comments.length, 0);
  });

  test("comments on an open ordinary PBI that covers the problem, never counts a closed one, and makes no label (PBI 547)", async () => {
    await recorded([imp]);
    const t = fake();
    const ordinary = (number: number, open: boolean) => ({ ...issue(number, open), labels: ["bug"], comments: [] });
    t.issues.push(ordinary(301, true), ordinary(280, false));
    const seen: number[][] = [];
    const d = deps(t, [301, 280]);
    await fileDueRetros({ ...d, covering: async (i, c) => (seen.push(c.map((x) => x.number)), d.covering(i, c)) });
    assert.deepEqual(seen, [[301]], "the closed ordinary issue isn't a candidate");
    assert.equal(t.issues[0].comments.length, 1);
    assert.ok(t.issues[0].comments[0].includes("https://github.com/acme/shop/issues/120"));
    assert.equal(t.issues.length, 2, "nothing filed");
    assert.equal(t.labels.size, 0, "no retro label");

    await db.pool.query("truncate item cascade");
    await recorded([imp]);
    const u = fake();
    u.issues.push(ordinary(280, false), { ...issue(250, false), comments: [] });
    await fileDueRetros(deps(u, [280, 250]));
    assert.equal(u.issues.length, 3);
    assert.ok(u.issues[2].body.includes("https://github.com/acme/shop/issues/250"));
    assert.ok(!u.issues[2].body.includes("https://github.com/acme/shop/issues/280"));
  });

  test("an open retro PBI is a candidate once, though both lists name it (PBI 547)", async () => {
    await recorded([imp]);
    const t = fake();
    t.issues.push({ ...issue(300), comments: [] });
    const seen: number[][] = [];
    const d = deps(t, [300]);
    await fileDueRetros({ ...d, covering: async (i, c) => (seen.push(c.map((x) => x.number)), d.covering(i, c)) });
    assert.deepEqual(seen, [[300]]);
    assert.equal(t.issues[0].comments.length, 1);
  });

  test("the issue of the item the Retro is on is never a candidate, though it is open (PBI 547)", async () => {
    await recorded([imp]);
    const t = fake();
    t.issues.push({ repo: "acme/shop", number: 120, title: "Checkout", body: "Checkout redesign", open: true, labels: ["factory"], comments: [] });
    const seen: number[][] = [];
    const d = deps(t, [120]);
    await fileDueRetros({ ...d, covering: async (i, c) => (seen.push(c.map((x) => x.number)), d.covering(i, c)) });
    assert.deepEqual(seen, [], "no candidate is left to check");
    assert.equal(t.issues[0].comments.length, 0);
    assert.equal(t.issues.length, 2, "a retro PBI is filed");
  });

  test("the coverage check asks about every candidate in one call, however many there are (PBI 547)", async () => {
    const candidates = Array.from({ length: 201 }, (_, n) => ({ ...issue(n + 1), labels: [] }));
    const calls: AgentArgs[] = [];
    const covering = agentCovering(async (a) => {
      calls.push(a);
      const text = JSON.stringify({ covering: [1, 101, 201] });
      return { ok: true, text, model: "m", tokensIn: 1, tokensOut: 1, costUsd: 0, usage: null, transcript: "", limit: null };
    }, "m", db.pool);
    assert.deepEqual(await covering(imp, candidates), [1, 101, 201]);
    assert.equal(calls.length, 1);
  });

  test("a refused filing is tried again after the backoff, and files nothing twice", async () => {
    const id = await recorded([imp, { ...imp, text: "Other" }]);
    const t = fake();
    t.refuse = 1;
    await fileDueRetros(deps(t));
    assert.equal(t.issues.length, 1);
    const { rows } = await db.pool.query<{ filing_due_at: Date; filed_at: Date | null }>("select filing_due_at, filed_at from retro where item_id = $1", [id]);
    assert.deepEqual(rows[0], { filing_due_at: new Date(at.getTime() + RETRY_BASE_MS), filed_at: null });
    await fileDueRetros(deps(t));
    assert.equal(t.issues.length, 1, "not due yet");
    await fileDueRetros(deps(t, [], new Date(at.getTime() + RETRY_BASE_MS)));
    assert.equal(t.issues.length, 2);
  });

  test("a filing the repo always refuses is given up after MAX_TRIES sweeps, and the writer isn't called again", async () => {
    const id = await recorded([imp]);
    const t = fake();
    t.refuse = Infinity;
    let now = at;
    const d = { ...deps(t), now: () => now };
    for (let i = 0; i < MAX_TRIES + 5; i++) {
      await fileDueRetros(d);
      now = new Date(now.getTime() + 30 * 24 * 3600_000);
    }
    assert.equal(d.writes.length, MAX_TRIES);
    const { rows } = await db.pool.query<{ filing_tries: number; filed_at: Date | null; filing_given_up_at: Date | null }>(
      "select filing_tries, filed_at, filing_given_up_at from retro where item_id = $1", [id],
    );
    assert.equal(rows[0].filing_tries, MAX_TRIES);
    assert.equal(rows[0].filed_at, null);
    assert.ok(rows[0].filing_given_up_at);
    await fileRetro(d, id);
    assert.equal(d.writes.length, MAX_TRIES, "handling it again doesn't try it again");
  });

  test("the writer of a retro PBI for the factory's repo is given its spec and policy files as main holds them now (PBI 752)", async () => {
    await recorded([{ ...imp, about: "process" }]);
    const t = fake();
    t.files.set("acme/factory:.factory/dor.md", "- [ ] Every acceptance criterion can be tested.\n");
    const d = deps(t);
    await fileDueRetros(d);
    assert.equal(t.issues.length, 1);
    assert.ok(d.writes[0].prompt.includes("§6 Leases\nA lease lasts ten minutes."));
    assert.ok(d.writes[0].prompt.includes('<factory-rules path=".factory/dor.md">\n- [ ] Every acceptance criterion can be tested.'));
  });

  test("a spec main doesn't hold fails the filing naming its path, files nothing, and is tried again (PBI 752)", async () => {
    const id = await recorded([{ ...imp, about: "process" }]);
    const t = fake();
    t.files.clear();
    const logged: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void logged.push(a.join(" "));
    try {
      await fileDueRetros(deps(t));
    } finally {
      console.log = log;
    }
    assert.equal(t.issues.length, 0);
    assert.ok(logged.some((l) => l.includes(SPEC_PATH)), logged.join("\n"));
    const { rows } = await db.pool.query<{ filing_tries: number; filed_at: Date | null }>("select filing_tries, filed_at from retro where item_id = $1", [id]);
    assert.deepEqual(rows[0], { filing_tries: 1, filed_at: null });
  });

  test("a writer's PBI that holds the placeholder isn't filed, and the filing is tried again (PBI 752)", async () => {
    const id = await recorded([{ ...imp, about: "process" }]);
    const t = fake();
    await fileDueRetros(deps(t, [], at, {}, `${RULES_HEADING}\n\n### Spec §6\n\n**Before**\n\n> ${PLACEHOLDER}`));
    assert.equal(t.issues.length, 0);
    const { rows } = await db.pool.query<{ filing_tries: number }>("select filing_tries from retro where item_id = $1", [id]);
    assert.equal(rows[0].filing_tries, 1);
  });

  test("an issue filed but not recorded is found by its marker, not filed again", async () => {
    const id = await recorded([imp]);
    const retroId = (await db.pool.query<{ id: string }>("select id from retro where item_id = $1", [id])).rows[0].id;
    const t = fake();
    t.issues.push({ ...issue(1500, true, `x\n${filingMarker(retroId, 0)}`), comments: [] });
    await fileDueRetros(deps(t, [1500]));
    assert.equal(t.issues.length, 1);
    assert.equal(t.issues[0].comments.length, 0);
  });
});
