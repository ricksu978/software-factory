// Step definitions for features/pbi-339-newest-readiness-check-clears-flags.feature.
//
// Every scenario runs PBI 89's control plane, its real handlers on a free port, on PBI 4's test database, with a fake
// board and a fake repo host, signed in as PBI 265's operator. PBI 329's "the operator opens item N's item page"
// opens the item's Run detail, /items/{id}, which these Thens read through PBI 329's pageOf. The item the feature
// names by number is that issue on the board, item 51 is issue #51, and it's kept in PBI 265's items, so PBI 430's
// idOf finds it.
//
// The repo "acme/widgets" is known to the factory, and its default branch head holds a valid `.factory/config.yml`,
// a `.factory/dod.md` and the feature's `.factory/dor.md`, so the engine's own rules pass and only the judge decides.
//
// Each readiness check is the real poller, pollOnce, checking the item, with a fake judge that answers the result the
// step names: one JSON line per dor.md line, passed with no reason or failed with its reason, then the flags line with the flags it
// raised. Before each check the item is put back to Eligible, as a person's edit or a changed policy would, since the
// poller checks an Eligible item. The policy results the check records are stamped with the time the step names, so
// the checks run in the feature's order on the feature's clock.
//
// The contract these steps read:
// - The item page's "Policy results" section is the content after its "Policy results" heading up to the next one. Its
//   table has the columns "Criterion", "Result" and "Reason". A row is for a dor.md line when its Criterion is the
//   line word for word, and is a readiness flag's when its Criterion is "readiness flag".
// - A flag's reason is "The item text " followed by the flag, as the gate words it.
// - A section with no table lists no row. "Doesn't show X" means X is nowhere in the section's text.
import { After, Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import type { FactoryItem } from "../../src/adapters/types.ts";
import type { Policy } from "../../src/policy/policy.ts";
import { pollOnce } from "../../src/watcher/poller.ts";
import { ctx as p89 } from "./pbi-89.steps.ts";
import { ctx as p265 } from "./pbi-265.steps.ts";
import { all, section, text, type El } from "./pbi-279.steps.ts";
import { pageOf } from "./pbi-329.steps.ts";
import { long, need, testDb } from "./pbi-8.steps.ts";

const LINES = ["Every acceptance criterion can be tested", "The item fits one Sprint"];
const FLAG = "readiness flag";
const HEAD = "339a339a339a339a339a339a339a339a339a339a";
/** The repo's policy files at a head whose dor.md has `lines`. */
const filesOf = (lines: string[]): Record<string, string> => ({
  ".factory/config.yml": "bdd:\n  parse: npm run bdd -- --dry-run\n  run: npm run bdd\n  report: reports/bdd.ndjson\ncommands:\n  test: npm test\n  lint: npm run lint\n",
  ".factory/dod.md": "- [ ] Tests pass\n",
  ".factory/dor.md": `# Definition of Ready\n\n${lines.map((l) => `- [ ] ${l}`).join("\n")}\n`,
});

const pool = () => need().pool;
const re = (s: string) => new RegExp(`^${s}$`);

/** One scripted judge answer: the dor.md lines it failed, with their reasons, and the flags it raised. */
type Answer = { failed: Map<string, string>; flags: string[] };

/** The item's repo, and the lines its dor.md has at the head the repo host reports now (PBI 478 changes them). */
type Ctx = { repo?: string; lines?: string[]; heads?: number };

export function ctx(world: object): Ctx {
  const w = world as { pbi339?: Ctx };
  w.pbi339 ??= {};
  return w.pbi339;
}

Before({ tags: "@pbi-339 or @pbi-478", ...long }, async function () {
  const d = await testDb();
  if (!d) return;
  await d.pool.query(`truncate item, "user", backlog_source, repo, webhook_delivery, override cascade`);
  await d.pool.query("update wip_policy set mode = 'fixed', current_wip = 1, usage_paused_until = null");
});

After({ tags: "@pbi-339 or @pbi-478", ...long }, async function () {
  // PBI 89 and PBI 265 close their control plane only in their own scenarios.
  const c = p89(this);
  await c.close?.();
  if (c.server) {
    c.server.closeAllConnections();
    await new Promise<void>((resolve) => c.server!.close(() => resolve()));
  }
});

// ---- the item ----

Given(re(`item ([0-9]+) "([^"]+)" is on the board for the repo "([^"]+)"`), async function (n: string, title: string, repo: string) {
  const c = p89(this);
  assert.ok(c.fake && c.host && c.sourceId, "the control plane isn't running");
  await pool().query("insert into repo (host_adapter, url) values ('fake', $1) on conflict (url) do nothing", [`https://github.com/${repo}`]);
  for (const [path, t] of Object.entries(filesOf(LINES))) c.host.files.set(`${repo}@${HEAD}:${path}`, t);
  c.host.heads.set(repo, HEAD);
  await c.fake.seed({ externalId: n, title, repo, acceptanceCriteria: ["Searching by title finds the item", "An empty search shows every item"] });
  const m = p265(this);
  assert.ok(!m.items.has(n), `item ${n} was set up twice`);
  const rank = m.nextRank++;
  const id = (await pool().query<{ id: string }>(
    "insert into item (source_id, external_id, title, state, backlog_rank, repo) values ($1, $2, $3, 'Eligible', $4, $5) returning id",
    [c.sourceId, n, title, rank, repo],
  )).rows[0].id;
  m.items.set(n, { id, ext: n, rank });
  ctx(this).repo = repo;
  ctx(this).lines = LINES;
});

/**
 * Commits `lines` as the repo's dor.md: the repo host's default branch moves to a new head that holds them beside the
 * same config.yml and dod.md, so the next readiness check reads them (PBI 478).
 */
export function setDor(world: object, lines: string[]): void {
  const c = p89(world);
  const x = ctx(world);
  assert.ok(c.host && x.repo, "no item's repo was set up");
  x.heads = (x.heads ?? 0) + 1;
  const head = `${String(x.heads).padStart(4, "0")}`.repeat(10);
  for (const [path, t] of Object.entries(filesOf(lines))) c.host.files.set(`${x.repo}@${head}:${path}`, t);
  c.host.heads.set(x.repo, head);
  x.lines = lines;
}

// ---- the readiness checks ----

/** The fake judge's reply for `a`: one JSON line per dor.md line, then its flags line. */
function reply(a: Answer, dor: Policy): string {
  const lines = dor.criteria.map((k) => {
    const reason = a.failed.get(k.text);
    return JSON.stringify(reason === undefined ? { index: k.index, status: "passed" } : { index: k.index, status: "failed", reason });
  });
  return [...lines, JSON.stringify({ flags: a.flags, oversized: false })].join("\n");
}

/** Runs one readiness check of item `n` at `when` UTC: the poller checks it, and its judge answers `a`. */
async function check(world: object, n: string, when: string, a: Answer): Promise<void> {
  const lines = ctx(world).lines ?? LINES;
  for (const line of a.failed.keys()) assert.ok(lines.includes(line), `"${line}" isn't a line of the repo's dor.md`);
  const at = new Date(`${when.replace(" ", "T")}:00Z`);
  assert.ok(!Number.isNaN(at.getTime()), `"${when}" isn't a time`);
  const c = p89(world);
  const it = p265(world).items.get(n);
  assert.ok(it, `no item ${n} was set up`);
  // The poller checks an Eligible item, so an item an earlier check turned away or queued comes up for a check again.
  await pool().query("update item set state = 'Eligible' where id = $1", [it.id]);
  const before = (await pool().query<{ id: string }>("select id from policy_result where item_id = $1", [it.id])).rows.map((r) => r.id);
  let asked = 0;
  await pollOnce({
    pool: pool(), adapter: c.fake!.adapter, repoHost: c.host!, sourceId: c.sourceId!,
    judge: async (fi: FactoryItem, dor: Policy, spent) => {
      asked++;
      spent?.({ model: "claude-haiku-4-5", effort: "medium", tokensIn: 1000, tokensOut: 50, costUsd: 0.003 });
      return reply(a, dor);
    },
  });
  assert.equal(asked, 1, `the poller asked the judge about item ${n} ${asked} times in its check`);
  // The check's results carry the time the step names, so the checks stand in the feature's order.
  await pool().query("update policy_result set at = $2 where item_id = $1 and not (id = any($3::uuid[]))", [it.id, at, before]);
}

const passedAll = (): Map<string, string> => new Map();
const failedOne = (line: string, reason: string) => new Map([[line, reason]]);
export const ITEM = `item ([0-9]+)'s readiness check at "([^"]+)" UTC`;

Given(re(`${ITEM} passed every dor.md line and raised no flag`), long, async function (n: string, when: string) {
  await check(this, n, when, { failed: passedAll(), flags: [] });
});

Given(re(`${ITEM} passed every dor.md line and raised the flag "([^"]+)"`), long, async function (n: string, when: string, flag: string) {
  await check(this, n, when, { failed: passedAll(), flags: [flag] });
});

Given(re(`${ITEM} passed every dor.md line and raised the flags "([^"]+)" and "([^"]+)"`), long,
  async function (n: string, when: string, f1: string, f2: string) {
    await check(this, n, when, { failed: passedAll(), flags: [f1, f2] });
  });

Given(re(`${ITEM} failed "([^"]+)" because "([^"]+)" and raised no flag`), long,
  async function (n: string, when: string, line: string, reason: string) {
    await check(this, n, when, { failed: failedOne(line, reason), flags: [] });
  });

Given(re(`${ITEM} failed "([^"]+)" because "([^"]+)" and raised the flag "([^"]+)"`), long,
  async function (n: string, when: string, line: string, reason: string, flag: string) {
    await check(this, n, when, { failed: failedOne(line, reason), flags: [flag] });
  });

Given(re(`${ITEM} failed "([^"]+)" because "([^"]+)" and raised the flags "([^"]+)" and "([^"]+)"`), long,
  async function (n: string, when: string, line: string, reason: string, f1: string, f2: string) {
    await check(this, n, when, { failed: failedOne(line, reason), flags: [f1, f2] });
  });

// ---- "Policy results" on the item page ----

type Row = { criterion: string; result: string; reason: string };

function policySection(world: object, name: string, n: string): El {
  assert.equal(name, "Policy results", `the item page's section here is "Policy results", not "${name}"`);
  return section(pageOf(world, n), name);
}

/** The rows of the "Policy results" table on item `n`'s page, none when the section has no table. */
export function rows(world: object, name: string, n: string): Row[] {
  const t = all(policySection(world, name, n)).find((e) => e.tag === "table");
  if (!t) return [];
  const head = all(t).find((e) => e.tag === "thead");
  const columns = head ? all(head).filter((e) => e.tag === "th").map(text) : [];
  const col = (c: string) => {
    const i = columns.indexOf(c);
    assert.ok(i >= 0, `the "${name}" table has no "${c}" column: ${JSON.stringify(columns)}`);
    return i;
  };
  const [ci, ri, si] = [col("Criterion"), col("Result"), col("Reason")];
  return all(t)
    .filter((e) => e.tag === "tr" && !(head && all(head).includes(e)))
    .map((tr) => tr.children.filter((k): k is El => typeof k !== "string" && k.tag === "td"))
    .filter((cells) => cells.length > 0)
    .map((cells) => ({ criterion: text(cells[ci] ?? ""), result: text(cells[ri] ?? ""), reason: text(cells[si] ?? "") }));
}

export const shown = (rs: Row[]) => JSON.stringify(rs.map((r) => [r.criterion, r.result, r.reason]));

function lineRow(world: object, name: string, n: string, line: string): Row {
  const rs = rows(world, name, n);
  const mine = rs.filter((r) => r.criterion === line);
  assert.equal(mine.length, 1, `"${name}" on item ${n}'s item page has ${mine.length} rows for "${line}": ${shown(rs)}`);
  return mine[0];
}

Then(re(`"([^"]+)" on item ([0-9]+)'s item page lists no "([^"]+)" row`), function (name: string, n: string, criterion: string) {
  const rs = rows(this, name, n);
  const mine = rs.filter((r) => r.criterion === criterion);
  assert.equal(mine.length, 0, `"${name}" on item ${n}'s item page lists ${mine.length} "${criterion}" rows: ${shown(rs)}`);
});

Then(re(`"([^"]+)" on item ([0-9]+)'s item page lists ([0-9]+) "([^"]+)" rows`), function (name: string, n: string, count: string, criterion: string) {
  const rs = rows(this, name, n);
  const mine = rs.filter((r) => r.criterion === criterion);
  assert.equal(mine.length, Number(count), `"${name}" on item ${n}'s item page lists ${mine.length} "${criterion}" rows: ${shown(rs)}`);
});

Then(re(`"([^"]+)" on item ([0-9]+)'s item page doesn't show "([^"]+)"`), function (name: string, n: string, what: string) {
  const t = text(policySection(this, name, n));
  assert.ok(!t.includes(what), `"${name}" on item ${n}'s item page shows "${what}": ${JSON.stringify(t.slice(0, 600))}`);
});

Then(re(`"([^"]+)" on item ([0-9]+)'s item page shows an? "([^"]+)" row as "([^"]+)" because "([^"]+)"`),
  function (name: string, n: string, criterion: string, result: string, reason: string) {
    const rs = rows(this, name, n);
    assert.ok(rs.some((r) => r.criterion === criterion && r.result === result && r.reason === reason),
      `"${name}" on item ${n}'s item page has no "${criterion}" row ${result} because "${reason}": ${shown(rs)}`);
  });

Then(re(`"([^"]+)" on item ([0-9]+)'s item page shows "([^"]+)" as "([^"]+)" because "([^"]+)"`),
  function (name: string, n: string, line: string, result: string, reason: string) {
    const r = lineRow(this, name, n, line);
    assert.deepEqual([r.result, r.reason], [result, reason], `"${line}" shows as ${r.result} because "${r.reason}"`);
  });

Then(re(`"([^"]+)" on item ([0-9]+)'s item page shows "([^"]+)" as "([^"]+)" with no reason`),
  function (name: string, n: string, line: string, result: string) {
    const r = lineRow(this, name, n, line);
    assert.deepEqual([r.result, r.reason], [result, ""], `"${line}" shows as ${r.result} with the reason "${r.reason}"`);
  });

Then(re(`"([^"]+)" on item ([0-9]+)'s item page shows "([^"]+)" as "([^"]+)"`), function (name: string, n: string, line: string, result: string) {
  const r = lineRow(this, name, n, line);
  assert.equal(r.result, result, `"${line}" shows as ${r.result}`);
});
