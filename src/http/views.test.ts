import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { runInNewContext } from "node:vm";
import { activityPage, blockedReason, claimLines, configurationPage, floorPage, issueRef, phase0Page, prLink, runDetailPage, standing, type RunDetail } from "./views.ts";
import type { FailedRow, ProductionLineRow, WaitingOnYouRow } from "./floor-lists.ts";

describe("activityPage", () => {
  const at = new Date("2026-11-07T09:05:00Z");

  test("shows a transition's time, item, kind, states and event, one row each", () => {
    const html = activityPage([{ at, external_id: "95", repo: null, title: "Export a month", kind: "transition", from: "Queued", to: "InProgress", event: "claimed" }], null);
    assert.match(html, /<title>Activity<\/title>/);
    const row = /<tbody>([\s\S]*)<\/tbody>/.exec(html)![1];
    assert.match(row, /<time datetime="2026-11-07T09:05:00.000Z">2026-11-07 09:05<\/time>/);
    for (const v of ["95", "Export a month", "transition", "Queued", "InProgress", "claimed"]) assert.ok(row.includes(v), v);
  });

  test("shows an override's states without an event, and no states for any other kind", () => {
    const html = activityPage([
      { at, external_id: "95", repo: null, title: "t", kind: "override", from: "InProgress", to: "Failed", event: null },
      { at, external_id: "95", repo: null, title: "t", kind: "comment", from: "Queued", to: "Failed", event: "x" },
    ], null);
    const [override, comment] = [...html.matchAll(/<tr><td>([\s\S]*?)<\/tr>/g)].map((m) => m[1]);
    assert.match(override, /InProgress/);
    assert.match(override, /Failed/);
    assert.doesNotMatch(comment, /Queued|Failed|>x</);
  });

  test("shows an SOP move's old and new versions", () => {
    const html = activityPage([{ at, external_id: "482", repo: null, title: "t", kind: "sop_moved", from: "0.1.0", to: "0.2.0", event: null }], null);
    const row = /<tbody>([\s\S]*)<\/tbody>/.exec(html)![1];
    assert.match(row, /sop_moved/);
    assert.match(row, /0\.1\.0 → 0\.2\.0/);
  });

  test("escapes titles and says so when nothing has happened", () => {
    const html = activityPage([{ at, external_id: "<i>", repo: null, title: "<script>alert(1)</script>", kind: "transition", from: "Queued", to: "InProgress", event: "claimed" }], null);
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.doesNotMatch(html, /<script>alert|<i>/);
    assert.match(activityPage([], null), /No event yet/);
  });

  test("shows a setting change with who made it, the setting and its old and new values", () => {
    const html = activityPage([{ at, external_id: null, repo: null, title: null, kind: "setting", from: "25", to: null, event: null, actor: "octo", setting: "daily budget" }], null);
    assert.match(html, /octo changed daily budget from 25 to not set/);
  });

  test("shows a setting change's reason as text", () => {
    const html = activityPage([{ at, external_id: null, repo: null, title: null, kind: "setting", from: "3", to: "5", event: null, actor: "octo", setting: "review capacity", reason: "<b>urgent</b> & now" }], null);
    assert.match(html, /octo changed review capacity from 3 to 5 because &lt;b&gt;urgent&lt;\/b&gt; &amp; now/);
    assert.doesNotMatch(html, /<b>urgent/);
  });
});

describe("configurationPage", () => {
  const runtime = [
    { key: "mode", label: "WIP mode", value: "fixed", editable: false },
    { key: "review_capacity", label: "review capacity", value: "3", editable: true },
    { key: "daily_budget", label: "daily budget", value: null, editable: true, note: "Stored, but not enforced yet." },
  ];
  const env = [{ key: "FACTORY_POLICY_DIR", label: "FACTORY_POLICY_DIR", value: "<b>x</b>" }, { key: "FACTORY_KILL", label: "FACTORY_KILL", value: null }];

  test("gives an operator a form for each setting they can change, and none for the ones the factory sets", () => {
    const html = configurationPage({ runtime, env, canOperate: true }, null);
    assert.match(html, /<h1>Configuration<\/h1>/);
    assert.match(html, /name="setting" value="review_capacity"/);
    assert.match(html, /name="setting" value="daily_budget"/);
    assert.doesNotMatch(html, /value="mode"/);
    assert.equal(html.match(/<input id="reason-[a-z_]+" name="reason" required>/g)?.length, 2, "each form asks for a reason");
    const envPart = html.slice(html.indexOf("<h2>Env-backed settings</h2>"));
    assert.doesNotMatch(envPart, /<form|<input|<button/);
  });

  test("gives an operator a button to clear an active usage pause, and none once it's cleared or run out, or to a viewer (PBI 178)", () => {
    const now = new Date("2026-11-13T12:00:00Z");
    const pause = (value: string | null) => [{ key: "usage_pause", label: "usage pause", value, editable: false, clearable: true }];
    const row = (html: string) => /<tr><th scope="row">usage pause<\/th>([\s\S]*?)<\/tr>/.exec(html)![1];
    const active = row(configurationPage({ runtime: pause("2026-11-14T09:00:00Z"), env, canOperate: true, now }, null));
    assert.match(active, /<form method="post" action="\/configuration"><input type="hidden" name="setting" value="usage_pause"><input type="hidden" name="value" value="">/);
    assert.match(active, /<input id="reason-usage_pause" name="reason" required>/);
    assert.match(active, /<button>Clear<\/button>/);
    assert.doesNotMatch(row(configurationPage({ runtime: pause(null), env, canOperate: true, now }, null)), /<form|<input|<button/);
    for (const until of ["2026-11-13T11:00:00Z", "2026-11-13T12:00:00Z"]) {
      assert.doesNotMatch(row(configurationPage({ runtime: pause(until), env, canOperate: true, now }, null)), /<form|<input|<button/, `a pause that ran out at ${until}`);
    }
    assert.doesNotMatch(configurationPage({ runtime: pause("2026-11-14T09:00:00Z"), env, canOperate: false, now }, null), /<form|<input|<button/);
  });

  test("shows a setting's note to an operator and a viewer alike", () => {
    for (const canOperate of [true, false]) assert.match(configurationPage({ runtime, env, canOperate }, null), /Stored, but not enforced yet\./);
  });

  test("gives a viewer no form at all", () => {
    assert.doesNotMatch(configurationPage({ runtime, env, canOperate: false }, null), /<form|<input|<button|<select|<textarea/);
  });

  test("marks each env-backed setting as needing a restart, shows a missing value as not set and escapes values", () => {
    const html = configurationPage({ runtime, env, canOperate: false, error: "<i>no</i>" }, null);
    const envPart = html.slice(html.indexOf("<h2>Env-backed settings</h2>"));
    assert.equal(envPart.match(/Needs a restart/g)?.length, 2);
    assert.doesNotMatch(html.slice(0, html.indexOf("<h2>Env-backed settings</h2>")), /Needs a restart/);
    assert.match(envPart, /not set/);
    assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;"));
    assert.doesNotMatch(html, /<b>x|<i>no/);
  });
});

/** PBI 430: a row of Floor's Production Line, Queued unless `extra` says otherwise. */
const lineRow = (extra: Partial<ProductionLineRow> & { id: string }): ProductionLineRow => ({
  external_id: "1", repo: null, title: "Export", state: "Queued", stage: null, since: null, cost: null, message: null, ci_failure: null, badges: [], waitsOn: [], partOf: null, ...extra,
});
/** PBI 430: a row of Floor's Waiting on you, a question unless `extra` says otherwise. */
const waitingRow = (extra: Partial<WaitingOnYouRow> & { id: string }): WaitingOnYouRow => ({
  external_id: "1", repo: null, title: "Export", state: "NeedsInput", since: null, why: "question", question: "Which way?", partOf: null, ...extra,
});
const noLists = { waitingOnYou: [], productionLine: [], productionMore: 0 };

describe("floorPage", () => {
  test("links to the activity log", () => {
    const html = floorPage({ waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 3, factory: [], canOperate: false }, null);
    assert.match(html, /<a href="\/activity">/);
    assert.match(html, /<a href="\/configuration">Configuration<\/a>/);
  });

  // PBI 210: the commit the cell image was built from, and a restart's commit when main changed the control plane's code.
  test("shows the cell image's commit, and asks for a restart only when main needs one", () => {
    const floor = (cellImage: { built: string | null; restart: string | null } | null) =>
      floorPage({ waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 3, factory: [], canOperate: false, cellImage }, null);
    assert.doesNotMatch(floor(null), /cell image/);
    const built = floor({ built: "aaa1111222233334444", restart: null });
    assert.match(built, /cell image was built from commit <code>aaa1111<\/code>/);
    assert.doesNotMatch(built, /restart is needed/);
    assert.match(floor({ built: null, restart: null }), /built from commit not known: it carries no commit label/);
    assert.match(floor({ built: "aaa1111", restart: "bbb2222333" }), /A restart is needed to pick up main's commit <code>bbb2222<\/code>/);
  });

  // PBI 292: a check URL comes from the cell, so Floor links only an https one and shows any other as plain text.
  test("links a fixing-CI check only when its URL is https", () => {
    const empty = { waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 3, factory: [], canOperate: false };
    const ci_failure = { sha: "abc1234def", checks: [
      { name: "ci", url: "https://github.com/acme/widgets/actions/runs/7201", failingTests: [] },
      { name: "e2e", url: "javascript:alert(1)", failingTests: [] },
    ] };
    const html = floorPage({ ...empty, productionLine: [lineRow({ id: "i1", state: "InProgress", stage: "green", cost: "0", ci_failure })] }, null);
    assert.ok(html.includes('<a href="https://github.com/acme/widgets/actions/runs/7201">ci</a>'));
    assert.ok(html.includes(", e2e failed on"));
    assert.doesNotMatch(html, /javascript:/);
  });

  // PBI 215: while an item waits on a question that blames the base, Floor says the base fails in cells.
  test("says the base fails in cells, with each blocked item, its base commit and failing tests, only while one waits", () => {
    const empty = { waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 3, factory: [], canOperate: false };
    const html = floorPage({ ...empty, baseFails: [{ id: "i1", external_id: "482", repo: null, title: "Board", sha: "b4se001ffff", tests: ["parses <the> config"] }] }, null);
    const notice = /<section id="base-fails"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    assert.match(notice, /base fails in cells/i);
    assert.match(notice, /482/);
    assert.match(notice, /b4se001/);
    assert.ok(notice.includes("parses &lt;the&gt; config"));
    assert.doesNotMatch(floorPage(empty, null), /base-fails|base fails in cells/i);
  });

  // PBI 255: a break no factory merge made, recorded when an item merged onto a main already red, has no bug item.
  test("says main is red at a commit the factory didn't merge, without promising a bug item or a fix", () => {
    const empty = { waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 3, factory: [], canOperate: false };
    const html = floorPage({ ...empty, mainBreaks: [{ branch: "main", sha: "p4r3nt1aaaa", repo: "acme/widgets", pr_number: null, charged: null, bug_external_id: null, bug_id: null, bug_title: null, bug_state: null }] }, null);
    const notice = /<section id="main-red"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    assert.match(notice, /main<\/code> is red/);
    assert.match(notice, /p4r3nt1/);
    assert.match(notice, /filed no bug item/);
    assert.doesNotMatch(notice, /fixes it before|filing its bug item|broke/);
  });
});

describe("Floor's two lists (PBI 430)", () => {
  const base = { ...noLists, waitingCount: 0, capacity: 3, factory: [], canOperate: true };
  const section = (html: string, h: string) => html.slice(html.indexOf(`<h2>${h}</h2>`), html.indexOf("<h2>", html.indexOf(`<h2>${h}</h2>`) + 1));

  test("shows the two lists, each saying when it's empty, and none of the eight old sections", () => {
    const html = floorPage(base, null);
    assert.deepEqual([...html.matchAll(/<h2>([^<]+)<\/h2>/g)].map((m) => m[1]), ["Waiting on you", "Production Line", "Failed", "Controls"]);
    assert.match(section(html, "Waiting on you"), /Nothing waits on you\./);
    assert.match(section(html, "Production Line"), /Nothing is in production\./);
  });

  test("says why each row of Waiting on you waits", () => {
    const html = floorPage({ ...base, waitingOnYou: [
      waitingRow({ id: "a", state: "SignOff", why: "sign-off" }),
      waitingRow({ id: "b", why: "question", question: "Include <archived> rows?" }),
      waitingRow({ id: "c", state: "NotReady", why: "not-ready", failed: ["Has acceptance criteria", "Names the user"] }),
    ] }, null);
    const rows = section(html, "Waiting on you");
    assert.match(rows, /SignOff<\/span> Waits on your sign-off\./);
    assert.ok(rows.includes("Waits on your answer to the question “Include &lt;archived&gt; rows?”"), rows);
    assert.match(rows, /Not ready\. The readiness gate turned it down, failing:<ul><li>Has acceptance criteria<\/li><li>Names the user<\/li><\/ul>/);
  });

  test("shows an InProgress row's columns, a queued row's state and badges, and how many more are queued", () => {
    const html = floorPage({ ...base, productionMore: 2, productionLine: [
      lineRow({ id: "a", state: "InProgress", stage: "green", since: new Date(Date.now() - 25 * 60_000), cost: "1.2345", message: "Writing steps", badges: ["held"] }),
      lineRow({ id: "b", badges: ["override"] }),
    ] }, null);
    const rows = section(html, "Production Line");
    assert.match(rows, /<td>InProgress<\/td><td>green<\/td><td>25 min<\/td><td title="\$1\.2345">\$1\.23<\/td><td class="muted">Writing steps<\/td>/);
    assert.match(rows, /<span class="badge">held<\/span>/);
    assert.match(rows, /<a href="\/items\/b">Export<\/a> <span class="badge">override<\/span><\/td><td>Queued<\/td>/);
    assert.match(rows, /<p class="muted">2 more items are queued\.<\/p>/);
    assert.match(section(floorPage({ ...base, productionMore: 1, productionLine: [lineRow({ id: "b" })] }, null), "Production Line"), /1 more item is queued\./);
    assert.doesNotMatch(floorPage({ ...base, productionLine: [lineRow({ id: "b" })] }, null), /more items? (is|are) queued/);
  });

  test("shows a queued SignOff or NeedsInput row as approved or answered and waiting for a cell (PBI 329)", () => {
    const rows = section(floorPage({ ...base, productionLine: [
      lineRow({ id: "s", state: "SignOff", resumes_at: "red" }),
      lineRow({ id: "n", state: "NeedsInput", resumes_at: "green" }),
    ] }, null), "Production Line");
    assert.match(rows, /<td>Approved, waiting for a cell, resumes at red<\/td>/);
    assert.match(rows, /<td>Answered, waiting for a cell, resumes at green<\/td>/);
    assert.doesNotMatch(rows, /SignOff|NeedsInput/);
  });
});

describe("Floor's Failed list (PBI 337)", () => {
  const base = { ...noLists, waitingCount: 0, capacity: 3, factory: [], canOperate: true };
  const section = (html: string) => html.slice(html.indexOf("<h2>Failed</h2>"), html.indexOf("<h2>", html.indexOf("<h2>Failed</h2>") + 1));
  const failedRow = (extra: Partial<FailedRow> & { id: string }): FailedRow => ({
    external_id: "482", repo: null, title: "Export orders", failed_at: new Date("2026-11-26T09:00:00Z"), event: "retries_exhausted", partOf: null, ...extra,
  });

  test("says no item has failed when none has", () => {
    assert.match(section(floorPage(base, null)), /<p class="muted">No item has failed\.<\/p>/);
  });

  test("names each Failed item, its title linked to its Run detail, with when and why it failed in the viewer's zone", () => {
    const html = floorPage({ ...base, zone: "Europe/Berlin", failed: [
      failedRow({ id: "a" }),
      failedRow({ id: "b", external_id: "483", title: "Broke <main>", event: "dod_failed", failed_at: new Date("2026-11-25T14:30:00Z") }),
    ] }, null);
    const list = section(html);
    assert.match(list, /<li>#482 <a href="\/items\/a">Export orders<\/a> <span class="muted">Failed at 2026-11-26 10:00: a stage ran out of retries \(retries_exhausted\)\.<\/span><\/li>/);
    assert.match(list, /<li>#483 <a href="\/items\/b">Broke &lt;main&gt;<\/a> <span class="muted">Failed at 2026-11-25 15:30: CI failed on its merge to main \(dod_failed\)\.<\/span><\/li>/);
    assert.doesNotMatch(list, /No item has failed/);
  });
});

describe("issueRef", () => {
  // PBI 140: Prepare restart sits among the factory's Controls, and Floor says how many cells still wrap up until none
  // does. PBI 300: the factory stops none of them, so Floor names no deadline.
  const floor = (restart: { running: number } | null, canOperate = true) =>
    floorPage({ waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 3, factory: [], canOperate, restart }, null);

  test("offers Prepare restart among the Controls to an operator", () => {
    assert.match(floor(null), /<button name="kind" value="restart">Prepare restart<\/button>/);
    assert.doesNotMatch(floor(null, false), /Prepare restart/);
  });

  test("counts the cells still running, with no deadline, and says it's ready once none runs", () => {
    assert.match(floor({ running: 2 }), /Preparing to restart: 2 cells still running\. The factory won&#39;t stop them\./);
    assert.match(floor({ running: 1 }), /Preparing to restart: 1 cell still running\. The factory won&#39;t stop it\./);
    assert.doesNotMatch(floor({ running: 1 }), /minutes? left/);
    const ready = floor({ running: 0 });
    assert.match(ready, /Ready to restart\. No cell is running, so it&#39;s safe to restart the factory or stop Docker\./);
    assert.doesNotMatch(ready, /Preparing to restart/);
    assert.doesNotMatch(floor(null), /restart\./);
  });

  // PBI 316: while the factory drains, Floor counts the cells still running, as Prepare restart does, and says the
  // drain is done once none runs.
  const drained = (running: number | undefined) =>
    floorPage({ waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 3, factory: [{ kind: "drain", reason: "upgrading Docker" }], canOperate: true, running }, null);

  test("counts the cells still running while the factory drains, with the drain's reason", () => {
    assert.match(drained(2), /Draining: 2 cells still running\. Reason: upgrading Docker\./);
    assert.match(drained(1), /Draining: 1 cell still running\. Reason: upgrading Docker\./);
    assert.doesNotMatch(drained(1), /Drain done/);
  });

  test("says the drain is done once no cell runs", () => {
    const done = drained(0);
    assert.match(done, /Drain done\. No cell is running, so it&#39;s safe to restart the factory or stop Docker\. Reason: upgrading Docker\./);
    assert.doesNotMatch(done, /still running/);
  });

  test("shows neither the drain's count nor that it's done without a drain", () => {
    const html = floorPage({ waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 3, factory: [], canOperate: true, running: 0 }, null);
    assert.doesNotMatch(html, /Drain done|Draining/);
  });

  test("links #N to its issue on GitHub when the repo is known", () => {
    assert.equal(issueRef("131", "acme/widgets"), `<a href="https://github.com/acme/widgets/issues/131">#131</a>`);
  });

  test("shows #N unlinked when the repo is unknown", () => {
    assert.equal(issueRef("131", null), "#131");
  });

  test("escapes the number and never links one that isn't a number", () => {
    assert.equal(issueRef("<b>131</b>", "acme/widgets"), "#&lt;b&gt;131&lt;/b&gt;");
  });

  test("shows nothing for an event with no item", () => {
    assert.equal(issueRef(null, null), "");
  });
});

describe("Floor's Blocked list (PBI 237)", () => {
  test("names each open blocker", () => {
    assert.equal(blockedReason(["12"]), "Waits on #12, which is still open. It starts once it closes.");
    assert.equal(blockedReason(["12", "13", "14"]), "Waits on #12, #13 and #14, which are still open. It starts once they close.");
  });

  test("Production Line shows an item waiting on another PBI with its reason, the blocker unlinked (PBI 430)", () => {
    const base = { ...noLists, waitingCount: 0, capacity: 3, factory: [], canOperate: false };
    const html = floorPage({ ...base, productionLine: [lineRow({ id: "i2", title: "Child two", external_id: "41", repo: "acme/widgets", waitsOn: ["40"] })] }, null);
    const view = html.slice(html.indexOf(">Production Line<"), html.indexOf("</table>"));
    assert.ok(view.includes('<a href="/items/i2">Child two</a>'), view);
    assert.ok(view.includes("Waits on #40, which is still open."), view);
    assert.ok(!view.includes("issues/40"), "a blocker isn't linked, since it may be in another repo");
  });
});

describe("pages that name an item", () => {
  const issue = { external_id: "131", repo: "acme/widgets" };
  const before = (html: string) => assert.match(html, /<a href="https:\/\/github.com\/acme\/widgets\/issues\/131">#131<\/a> <a href="\/items\/i1">Export a month<\/a>/);

  test("Floor shows #N before the title in each list", () => {
    const row = { id: "i1", title: "Export a month", ...issue };
    const html = floorPage({
      ...noLists, productionLine: [lineRow({ ...row, state: "InProgress", cost: "0" }), lineRow({ ...row, id: "i1" })],
      waitingOnYou: [waitingRow({ ...row, state: "SignOff", why: "sign-off" })], waitingCount: 1, capacity: 3, factory: [], canOperate: false,
    }, null);
    assert.equal(html.match(/issues\/131">#131<\/a> <a href="\/items\/i1">/g)?.length, 3);
  });

  test("the Phase 0 report shows #N before the title", () => {
    before(phase0Page([{ item_id: "i1", title: "Export a month", ...issue, pr_url: null, merged_at: null, cost: 0, risk_tier: null, tier_reasons: null }], 0, null));
  });

  test("the activity log shows #N in the item's column", () => {
    const html = activityPage([{ at: new Date(), external_id: "131", repo: "acme/widgets", title: "Export a month", kind: "transition", from: "Queued", to: "InProgress", event: "claimed" }], null);
    assert.match(html, /<td><a href="https:\/\/github.com\/acme\/widgets\/issues\/131">#131<\/a><\/td><td>Export a month<\/td>/);
  });
});

describe("prLink", () => {
  // PBI 145: an InReview item shows "PR #N", linked to the PR its open run holds.
  test("links PR #N to the open run's PR address, its text from the PR number", () => {
    assert.equal(prLink({ state: "InReview", pr_number: 42, pr_url: "https://github.example.com/acme/widgets/pull/42" }),
      `<a href="https://github.example.com/acme/widgets/pull/42">PR #42</a>`);
  });

  test("shows nothing when the open run has no PR address or number, or the item isn't InReview", () => {
    assert.equal(prLink({ state: "InReview", pr_number: 42, pr_url: null }), "");
    assert.equal(prLink({ state: "InReview", pr_number: null, pr_url: "https://github.com/acme/widgets/pull/42" }), "");
    assert.equal(prLink({ state: "SignOff", pr_number: 42, pr_url: "https://github.com/acme/widgets/pull/42" }), "");
    assert.equal(prLink({ state: "InReview" }), "");
  });

  test("escapes the address, so it never shows as markup", () => {
    assert.equal(prLink({ state: "InReview", pr_number: 42, pr_url: `https://x/pull/42"><b>x</b>` }), `<a href="https://x/pull/42&quot;&gt;&lt;b&gt;x&lt;/b&gt;">PR #42</a>`);
  });

  const pr = { state: "InReview", pr_number: 42, pr_url: "https://github.com/acme/widgets/pull/42" };
  const linked = `<a href="https://github.com/acme/widgets/pull/42">PR #42</a>`;

  test("Floor shows it under Waiting on you, as the review the item waits on (PBI 430)", () => {
    const row = { id: "i1", title: "Export a month", external_id: "145", repo: "acme/widgets" };
    const html = floorPage({
      ...noLists, waitingOnYou: [waitingRow({ ...row, ...pr, why: "review" })], waitingCount: 1, capacity: 3, factory: [], canOperate: false,
    }, null);
    assert.match(html, new RegExp(`<li>[^\\n]*Waits on your review of ${linked}[^\\n]*</li>`));
  });

  test("Run detail shows it on the line with the item's state", () => {
    const html = runDetailPage({
      item: { id: "i1", title: "Export a month", external_id: "145", repo: "acme/widgets", state: "InReview" },
      run: { sop_version: null, config_sha: null, scenarios_sha: null, features_lock_sha: null, risk_tier: null, tier_reasons: null, next_stage: "review", pr_number: 42, pr_url: pr.pr_url, open: true },
      policies: [], stages: [], readiness: [], question: null, criteria: null, scope: null, pending: [], features: [], verdicts: [], linkBlobs: false, controls: null,
    }, null);
    assert.match(html, new RegExp(`<p>InReview[^<]*${linked}`));
  });

  test("Run detail shows no link when the latest run has ended", () => {
    const html = runDetailPage({
      item: { id: "i1", title: "Export a month", external_id: "145", repo: "acme/widgets", state: "InReview" },
      run: { sop_version: null, config_sha: null, scenarios_sha: null, features_lock_sha: null, risk_tier: null, tier_reasons: null, next_stage: null, pr_number: 42, pr_url: pr.pr_url, open: false },
      policies: [], stages: [], readiness: [], question: null, criteria: null, scope: null, pending: [], features: [], verdicts: [], linkBlobs: false, controls: null,
    }, null);
    assert.doesNotMatch(html, /PR #42/);
  });
});

describe("runDetailPage at sign-off", () => {
  const detail = (over: Partial<RunDetail> = {}): RunDetail => ({
    item: { id: "00000000-0000-0000-0000-000000000146", external_id: "146", repo: "octo/repo", title: "t", state: "SignOff" },
    run: null, policies: [], stages: [], readiness: [], question: { kind: "sign_off", body: "q" },
    criteria: [{ criterion: "The owner sees the scope", scenarios: [] }], scope: null, pending: [], features: [],
    verdicts: [], linkBlobs: false, controls: null, ...over,
  });

  test("shows the scope with its lines and escaped, then the criteria and the files, all before the buttons", () => {
    const html = runDetailPage(detail({ scope: "## Why\n<b>bold</b>", pending: [{ path: "features/a.feature", text: "Feature: <i>a</i>" }] }), null);
    const at = ["<h2>Scope</h2>", "Criteria and their scenarios", "<h3>features/a.feature</h3>", "Approve the scenarios", "Ask for changes"].map((s) => html.indexOf(s));
    assert.ok(at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1])), JSON.stringify(at));
    assert.match(html, /## Why\n&lt;b&gt;bold&lt;\/b&gt;/);
    assert.match(html, /Feature: &lt;i&gt;a&lt;\/i&gt;/);
  });

  test("shows no Scope section when there's no scope", () => {
    assert.doesNotMatch(runDetailPage(detail(), null), /<h2>Scope<\/h2>/);
  });

  test("gives an approved item's state as approved and waiting for a cell, and a waiting one's as SignOff (PBI 329)", () => {
    const run = { next_stage: "red" } as RunDetail["run"];
    const approved = runDetailPage(detail({ run, question: null, criteria: null, answered: true }), null);
    assert.match(approved, /<p>Approved, waiting for a cell, resumes at red<\/p>/);
    const waiting = runDetailPage(detail({ run: { next_stage: "sign-off" } as RunDetail["run"] }), null);
    assert.match(waiting, /<p>SignOff, resumes at sign-off<\/p>/);
    assert.doesNotMatch(waiting, /waiting for a cell/);
  });
});

describe("readiness spend (PBI 132)", () => {
  const detail = (readiness: RunDetail["readiness"]): RunDetail => ({
    item: { id: "i1", title: "Checkout redesign", state: "NotReady", external_id: "132", repo: null }, run: null, policies: [],
    stages: [{ stage_id: "specify", attempt: 1, model: "claude-opus-5-5", tokens_in: 5000, tokens_out: 900, cost_usd: "0.42", status: "passed", transcript_ref: null }],
    readiness, question: null, criteria: null, scope: null, pending: [], features: [], verdicts: [], linkBlobs: false, controls: null,
  });

  test("Run detail lists each readiness check right after the stages, with its time, model, tokens and cost", () => {
    const html = runDetailPage(detail([{ model: "claude-haiku-4-5", tokensIn: 1200, tokensOut: 80, costUsd: 0.0031, ranAt: new Date("2026-11-09T10:15:00Z") }]), null);
    const section = /<h2>Stages<\/h2>[\s\S]*?<h2>Readiness checks<\/h2>([\s\S]*?)(<h2>|<\/main>)/.exec(html)?.[1];
    assert.ok(section, "no Readiness checks section right after Stages");
    const row = /<tbody>([\s\S]*)<\/tbody>/.exec(section)![1];
    assert.match(row, /<time datetime="2026-11-09T10:15:00.000Z">2026-11-09 10:15<\/time>/);
    for (const v of ["claude-haiku-4-5", "1.2k in, 80 out", "&lt;$0.01"]) assert.ok(row.includes(v), v);
  });

  test("Run detail names each check's call, the judge or the split proposal", () => {
    const at = new Date("2026-11-09T10:15:00Z");
    const html = runDetailPage(detail([
      { model: "claude-haiku-4-5", tokensIn: 1200, tokensOut: 80, costUsd: 0.0031, ranAt: at },
      { kind: "split", model: "claude-opus-5-5", tokensIn: 4000, tokensOut: 600, costUsd: 0.21, ranAt: at },
    ]), null);
    const rows = [.../<tbody>([\s\S]*?)<\/tbody>/.exec(html.split("<h2>Readiness checks</h2>")[1])![1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => m[1]);
    assert.match(rows[0], /<td>Judge<\/td><td>claude-haiku-4-5 \(medium\)<\/td>/);
    assert.match(rows[1], /<td>Split proposal<\/td><td>claude-opus-5-5 \(medium\)<\/td>.*<td title="\$0\.21">\$0\.21<\/td>/);
  });

  test("Run detail shows each model with its effort after it, and a record with none stored at medium (PBI 319)", () => {
    const at = new Date("2026-11-09T10:15:00Z");
    const d = detail([
      { model: "claude-haiku-4-5", effort: "xhigh", tokensIn: 1, tokensOut: 1, costUsd: 0.001, ranAt: at },
      { kind: "split", model: "claude-opus-5-5", effort: null, tokensIn: 1, tokensOut: 1, costUsd: 0.001, ranAt: at },
    ]);
    d.stages = [{ ...d.stages[0], effort: "high" }, { ...d.stages[0], stage_id: "red", effort: null }, { ...d.stages[0], stage_id: "green", model: null, effort: null }];
    const html = runDetailPage(d, null);
    const [stages, checks] = html.split("<h2>Stages</h2>")[1].split("<h2>Readiness checks</h2>");
    assert.match(stages, /<td>specify<\/td><td>1<\/td><td>[^<]*<\/td><td>claude-opus-5-5 \(high\)<\/td>/);
    assert.match(stages, /<td>red<\/td><td>1<\/td><td>[^<]*<\/td><td>claude-opus-5-5 \(medium\)<\/td>/);
    assert.match(stages, /<td>green<\/td><td>1<\/td><td>[^<]*<\/td><td>model not recorded<\/td>/);
    assert.match(checks, /<td>Judge<\/td><td>claude-haiku-4-5 \(xhigh\)<\/td>/);
    assert.match(checks, /<td>Split proposal<\/td><td>claude-opus-5-5 \(medium\)<\/td>/);
  });

  test("Run detail's stage row says when the PR reviewer needed a second ask, and why (PBI 190)", () => {
    const d = detail([]);
    d.stages = [{ ...d.stages[0], stage_id: "pr-review", restates: [{ round: 2, reason: "its last line is neither APPROVED nor OPEN: <n>: <b>fine</b>" }] }];
    const row = /<tbody>([\s\S]*?)<\/tbody>/.exec(runDetailPage(d, null).split("<h2>Stages</h2>")[1])![1];
    assert.match(row, /Needed a second ask of the PR reviewer in round 2: its last line is neither APPROVED nor OPEN: &lt;n&gt;: &lt;b&gt;fine&lt;\/b&gt;/);
  });

  test("Run detail's stage row shows the attempt's message in its notes, before any restate (PBI 239)", () => {
    const d = detail([]);
    d.stages = [{ ...d.stages[0], status: "stopped", message: "The cell's <lease> ran out", restates: [{ round: 1, reason: "unread" }] }];
    const row = /<tbody>([\s\S]*?)<\/tbody>/.exec(runDetailPage(d, null).split("<h2>Stages</h2>")[1])![1];
    assert.match(row, /<td>The cell&#39;s &lt;lease&gt; ran out<br>Needed a second ask of the PR reviewer in round 1: unread<\/td><\/tr>/);
  });

  test("each judge call's row shows its own verdict in a Verdict column, and a split proposal's is empty (PBI 348)", () => {
    const at = (m: number) => new Date(Date.parse("2026-11-09T10:00:00Z") + m * 60_000);
    const spend = { model: "claude-haiku-4-5", tokensIn: 1200, tokensOut: 80, costUsd: 0.0031 };
    const html = runDetailPage(detail([
      { ...spend, ranAt: at(0), kind: "judge", verdict: { outcome: "passed" } },
      { ...spend, ranAt: at(1), kind: "judge", verdict: { outcome: "failed", lines: [{ criterion: "Names its spec section", reason: "It cites <b>§9</b>." }], flags: ["changes CI"] } },
      { ...spend, ranAt: at(2), kind: "judge", verdict: { outcome: "unreadable" } },
      { ...spend, ranAt: at(3), kind: "judge", verdict: { outcome: "error" } },
      { ...spend, ranAt: at(4), kind: "judge" },
      { ...spend, ranAt: at(5), kind: "split" },
      { ...spend, ranAt: at(6), kind: "judge", verdict: { outcome: "passed" }, child: "Export as <CSV>" },
    ]), null);
    const section = html.split("<h2>Readiness checks</h2>")[1];
    assert.match(section, /<th scope="col">Cost<\/th><th scope="col">Verdict<\/th><\/tr>/);
    const verdicts = [.../<tbody>([\s\S]*?)<\/tbody>/.exec(section)![1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => /<td>((?:(?!<td>)[\s\S])*)<\/td>$/.exec(m[1])![1]);
    assert.deepEqual(verdicts, [
      "Passed",
      "Failed<ul><li>Names its spec section: It cites &lt;b&gt;§9&lt;/b&gt;.</li><li>Flag: changes CI</li></ul>",
      "No verdict: the judge&#39;s output was unreadable",
      "The call failed with no verdict",
      "No verdict was recorded",
      "",
      "On the proposed child “Export as &lt;CSV&gt;”: Passed",
    ]);
  });

  test("Run detail says so when no readiness check has run", () => {
    assert.match(runDetailPage(detail([]), null), /<h2>Readiness checks<\/h2><p class="muted">No readiness check has run yet.<\/p>/);
  });

  test("the Phase 0 report shows readiness spend beside stage spend, to four places", () => {
    const html = phase0Page([{ item_id: "i1", title: "Pay by card", external_id: "1", repo: null, pr_url: null, merged_at: null, cost: 2, risk_tier: null, tier_reasons: null }], 0.0092, null);
    assert.match(html, /<dl><dt>Stage spend<\/dt><dd>\$2\.00<\/dd><dt>Readiness spend<\/dt><dd>\$0\.0092<\/dd><\/dl>/);
  });
});

describe("Run detail's readable numbers and local times (PBI 189)", () => {
  const stage = { stage_id: "build", attempt: 1, model: "claude-opus-5-5", tokens_in: 2149999, tokens_out: 48210, cost_usd: "0.5291", status: "passed", transcript_ref: null,
    started_at: new Date("2026-11-09T15:30:00Z"), ended_at: new Date("2026-11-09T16:42:20Z") };
  const detail = (over: Partial<RunDetail>): RunDetail => ({
    item: { id: "i1", title: "Export a month", state: "InProgress", external_id: "189", repo: null }, run: null, policies: [], stages: [stage],
    readiness: [{ model: "claude-haiku-4-5", tokensIn: 1240, tokensOut: 80, costUsd: 0.055, ranAt: new Date("2026-11-09T23:30:00Z") }],
    question: null, criteria: null, scope: null, pending: [], features: [], verdicts: [], linkBlobs: false, controls: null, ...over,
  });
  const openRun: RunDetail["run"] = { sop_version: null, config_sha: null, scenarios_sha: null, features_lock_sha: null, risk_tier: null, tier_reasons: null, next_stage: "build", open: true };
  const rowOf = (html: string, section: string) => /<tbody><tr>([\s\S]*?)<\/tr>/.exec(html.split(`<h2>${section}</h2>`)[1])![1];

  test("the Stages table shows readable tokens and cost, when the attempt started in the viewer's zone, and how long it took", () => {
    const row = rowOf(runDetailPage(detail({ zone: "America/New_York" }), null), "Stages");
    assert.match(row, /<td><time datetime="2026-11-09T15:30:00.000Z">2026-11-09 10:30<\/time><\/td><td>1h 12m<\/td><td title="2149999 in, 48210 out">2.1m in, 48.2k out<\/td><td title="\$0.5291">\$0.53<\/td>/);
  });

  test("an attempt still running shows the time so far", () => {
    const html = runDetailPage(detail({ stages: [{ ...stage, ended_at: null, status: "started" }], run: openRun, now: new Date("2026-11-09T15:36:30Z") }), null);
    assert.match(rowOf(html, "Stages"), /<td>6m 30s so far<\/td>/);
  });

  test("an attempt left without an end once its item or run moved on doesn't count on against now", () => {
    const dead = { stages: [{ ...stage, ended_at: null, status: "started" }], now: new Date("2026-11-10T17:35:00Z") };
    for (const over of [{ run: { ...openRun, open: false } }, { run: openRun, item: { ...detail({}).item, state: "Queued" } }, {}]) {
      const row = rowOf(runDetailPage(detail({ ...dead, ...over }), null), "Stages");
      assert.match(row, /<td>didn&#39;t finish<\/td>|<td>didn't finish<\/td>/);
      assert.doesNotMatch(row, /so far/);
    }
  });

  test("a dead cell's attempt left open on a run a new cell claimed doesn't count on against now", () => {
    const deadRow = { ...stage, ended_at: null, status: "started", started_at: new Date("2026-11-09T15:30:00Z") };
    const liveRow = { ...stage, attempt: 2, ended_at: null, status: "started", started_at: new Date("2026-11-10T17:30:00Z") };
    const html = runDetailPage(detail({ stages: [deadRow, liveRow], run: openRun, now: new Date("2026-11-10T17:35:00Z") }), null);
    const rows = html.split("<h2>Stages</h2>")[1].split("</tbody>")[0].split("<tr>").slice(2);
    assert.match(rows[0], /<td>didn&#39;t finish<\/td>|<td>didn't finish<\/td>/);
    assert.doesNotMatch(rows[0], /so far/);
    assert.match(rows[1], /<td>5m 0s so far<\/td>/);
  });

  test("an attempt left open by a cell that died shows as stopped, and a live one as running (PBI 209)", () => {
    const deadRow = { ...stage, ended_at: null, status: "started", started_at: new Date("2026-11-09T15:30:00Z") };
    const liveRow = { ...stage, attempt: 2, ended_at: null, status: "started", started_at: new Date("2026-11-10T17:30:00Z") };
    const html = runDetailPage(detail({ stages: [deadRow, liveRow], run: openRun, now: new Date("2026-11-10T17:35:00Z") }), null);
    const rows = html.split("<h2>Stages</h2>")[1].split("</tbody>")[0].split("<tr>").slice(2);
    assert.match(rows[0], /<td>build<\/td><td>1<\/td><td>stopped<\/td>/);
    assert.match(rows[1], /<td>build<\/td><td>2<\/td><td>running<\/td>/);
    const queued = rowOf(runDetailPage(detail({ stages: [deadRow], run: openRun, item: { ...detail({}).item, state: "Queued" } }), null), "Stages");
    assert.match(queued, /<td>build<\/td><td>1<\/td><td>stopped<\/td>/);
  });

  test("the Readiness checks table shows readable tokens and cost, and when the check ran in the viewer's zone", () => {
    const row = rowOf(runDetailPage(detail({ zone: "Asia/Tokyo" }), null), "Readiness checks");
    assert.match(row, /2026-11-10 08:30<\/time><\/td><td>Judge<\/td><td>claude-haiku-4-5 \(medium\)<\/td><td title="1240 in, 80 out">1.2k in, 80 out<\/td><td title="\$0.055">\$0.06<\/td>/);
  });

  test("no column heading says UTC, and the page says which zone its times show in", () => {
    const html = runDetailPage(detail({}), null);
    assert.doesNotMatch(html, /<th[^>]*>[^<]*UTC/);
    assert.match(html, /Times show in UTC\./);
    assert.match(html, /document\.cookie = sent/);
  });

  /** Runs the page's zone script in a browser in `tz` whose cookie jar keeps writes or not, and counts reloads. */
  const runZoneScript = (html: string, tz: string, keepsCookies: boolean, jar = "") => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1];
    let reloads = 0;
    const document = {
      get cookie() { return jar; },
      set cookie(v: string) { if (keepsCookies) jar = v.split(";")[0]; },
    };
    runInNewContext(script, { document, location: { reload: () => reloads++ }, Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: tz }) }) } });
    return reloads;
  };

  test("a browser in another zone sets the cookie and reloads once", () => {
    const html = runDetailPage(detail({}), null);
    assert.equal(runZoneScript(html, "Europe/Paris", true), 1);
    assert.equal(runZoneScript(html, "Europe/Paris", true, "tz=Europe%2FParis"), 0);
  });

  test("a browser that blocks cookies never reloads, so the page can't loop", () => {
    assert.equal(runZoneScript(runDetailPage(detail({}), null), "Europe/Paris", false), 0);
  });

  test("a browser already in the page's zone doesn't reload", () => {
    assert.equal(runZoneScript(runDetailPage(detail({ zone: "Europe/Paris" }), null), "Europe/Paris", true), 0);
  });
});

describe("Run detail's Time section (PBI 187)", () => {
  const detail = (durations?: RunDetail["durations"]): RunDetail => ({
    item: { id: "i1", title: "Export a month", state: "InProgress", external_id: "187", repo: "acme/widgets" }, run: null, policies: [], stages: [],
    readiness: [], question: null, criteria: null, scope: null, pending: [], features: [], verdicts: [], linkBlobs: false, controls: null, durations,
  });
  const M = 60_000;
  const section = (html: string) => /<h2>Time<\/h2>([\s\S]*?)<h2>/.exec(html)?.[1] ?? "";

  test("shows the total, Queued and each wait with their total, as hours and minutes", () => {
    const html = section(runDetailPage(detail({
      totalMs: 25 * 60 * M, queuedMs: 140 * M,
      waiting: { signOffMs: 150 * M, needsInputMs: 45 * M, inReviewMs: 180 * M, totalMs: 375 * M }, stages: [],
    }), null));
    for (const [dt, dd] of [["Total", "1d 1h 0m"], ["Queued", "2h 20m"], ["Sign-off", "2h 30m"], ["Needs input", "0h 45m"], ["In review", "3h 0m"], ["Waiting on a person", "6h 15m"]]) {
      assert.match(html, new RegExp(`<dt>${dt}</dt><dd>${dd}</dd>`), dt);
    }
    assert.match(html, /No stage has run yet/);
  });

  test("shows each stage's time and attempts, and an unknown total when the issue's creation isn't known", () => {
    const html = section(runDetailPage(detail({
      totalMs: null, queuedMs: 0, waiting: { signOffMs: 0, needsInputMs: 0, inReviewMs: 0, totalMs: 0 },
      stages: [{ stageId: "red", ms: 25 * M, attempts: 2 }, { stageId: "green", ms: 95 * M, attempts: 1 }],
    }), null));
    assert.match(html, /<dt>Total<\/dt><dd>not known yet<\/dd>/);
    assert.match(html, /<tr><td>red<\/td><td>0h 25m<\/td><td>2<\/td><\/tr><tr><td>green<\/td><td>1h 35m<\/td><td>1<\/td><\/tr>/);
  });

  test("leaves the section out without durations", () => {
    assert.doesNotMatch(runDetailPage(detail(), null), /<h2>Time<\/h2>/);
  });
});

// PBI 227: a Split parent shows as "Split into", with a link to each child and the child's state.
describe("a Split parent's children", () => {
  const kids = [
    { externalId: "41", title: "Card <b>payments</b>", url: "https://github.com/acme/shop/issues/41", state: "Queued" as const },
    { externalId: "42", title: "Bank transfers", url: "https://github.com/acme/shop/issues/42", state: null },
  ];
  const empty = { waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 3, factory: [], canOperate: false };
  const detail = (over: Partial<RunDetail> = {}): RunDetail => ({
    item: { id: "00000000-0000-0000-0000-000000000040", external_id: "40", repo: "acme/shop", title: "Checkout redesign", state: "Split" },
    run: null, policies: [], stages: [], readiness: [], question: null, criteria: null, scope: null, pending: [], features: [],
    verdicts: [], linkBlobs: false, controls: null, ...over,
  });
  const items = (html: string) => [.../<ol class="split-into">([\s\S]*?)<\/ol>/.exec(html)![1].matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1]);

  test("Run detail lists each child under \"Split into\", in order, linked to its issue, with its state or that it isn't in the factory", () => {
    const html = runDetailPage(detail({ splitInto: kids }), null);
    assert.match(html, /<h2>Split into<\/h2><ol class="split-into">/);
    const [a, b] = items(html);
    assert.ok(a.includes(`<a href="https://github.com/acme/shop/issues/41">#41</a> Card &lt;b&gt;payments&lt;/b&gt;`), a);
    assert.match(a, /Queued/);
    assert.ok(b.includes(`<a href="https://github.com/acme/shop/issues/42">#42</a> Bank transfers`), b);
    assert.match(b, /Not in the factory/);
    assert.doesNotMatch(html, /<b>payments/);
  });

  test("Run detail of an item with no children shows no \"Split into\"", () => {
    assert.doesNotMatch(runDetailPage(detail(), null), /Split into/);
    assert.doesNotMatch(runDetailPage(detail({ splitInto: [] }), null), /Split into/);
  });

  test("Floor shows a split child as part of its parent, linking to the parent's Run detail, and no Split section (PBI 430)", () => {
    const html = floorPage({ ...empty, productionLine: [lineRow({ id: "c1", external_id: "41", partOf: { id: "p1", external_id: "40" } }), lineRow({ id: "c2", external_id: "43" })] }, null);
    assert.match(html, /<a href="\/items\/c1">Export<\/a> <span class="muted">part of <a href="\/items\/p1">#40<\/a><\/span>/);
    assert.equal(html.match(/part of/g)?.length, 1);
    assert.doesNotMatch(html, /<h2>Split<\/h2>/);
  });
});

describe("Floor's Cost column (PBI 263)", () => {
  const floor = (cost: string) => floorPage({
    ...noLists, productionLine: [lineRow({ id: "i1", title: "Export a month", external_id: "263", repo: "acme/widgets", state: "InProgress", stage: "build", cost })],
    waitingCount: 0, capacity: 3, factory: [], canOperate: false,
  }, null);

  test("shows each item's cost to the cent through cost(), with the exact figure on hover", () => {
    assert.match(floor("13.5412"), /<td title="\$13\.5412">\$13\.54<\/td>/);
    assert.match(floor("0.0031"), /<td title="\$0\.0031">&lt;\$0\.01<\/td>/);
    assert.match(floor("0"), /<td title="\$0">\$0\.00<\/td>/);
  });
});

describe("runDetailPage fixing CI", () => {
  const detail = (fixingCi: RunDetail["fixingCi"]): RunDetail => ({
    item: { id: "00000000-0000-0000-0000-000000000292", external_id: "292", repo: "octo/repo", title: "t", state: "Building" },
    run: null, policies: [], stages: [], readiness: [], question: null, criteria: null, scope: null, pending: [], features: [],
    verdicts: [], linkBlobs: false, controls: null, fixingCi,
  });

  test("shows a check GitHub gave no URL by its name, unlinked and with no URL text", () => {
    const html = runDetailPage(detail({ sha: "abc1234def", checks: [{ name: "lint", url: "", failingTests: [] }] }), null);
    assert.match(html, /<li>lint <span class="muted">named no failing test<\/span><\/li>/);
    assert.doesNotMatch(html, /<a href="">/);
  });
});

describe("an item's priority and group (PBI 320)", () => {
  const own = { own: 3, priority: 3, priorityFrom: null, finalStage: false, finalStageFrom: null, bug: false };
  const lent = { own: 5, priority: 1, priorityFrom: { id: "a", externalId: "12" }, finalStage: true, finalStageFrom: { id: "a", externalId: "12" }, bug: false };

  test("Floor names the priority, and the item it comes from", () => {
    assert.equal(standing(own), ` <span class="muted">priority 3</span>`);
    assert.equal(standing({ ...own, finalStage: true }), ` <span class="muted">priority 3, final-stage</span>`);
    assert.equal(standing(lent), ` <span class="muted">priority 1, from #12, final-stage because of #12</span>`);
    assert.equal(standing(undefined), "");
  });

  test("the item page says why it's final-stage, and has no word of it when it isn't", () => {
    assert.match(claimLines(lent), /Priority 1, from #12, which depends on it\. Its own priority on the board is 5\. Final-stage because #12 depends on it/);
    assert.match(claimLines({ ...own, finalStage: true }), /^<p>Priority 3\. Final-stage: its PR is open/);
    assert.equal(claimLines(own), "<p>Priority 3.</p>");
  });

  // PBI 378: an item carrying the "bug" label itself is marked; one that takes its priority or group from one isn't.
  test("Floor marks a bug item, and not one without the label", () => {
    assert.equal(standing({ ...own, bug: true }), ` <span class="badge">bug</span> <span class="muted">priority 3</span>`);
    assert.doesNotMatch(standing(lent), /\bbug\b/);
  });

  test("the item page says it carries the bug label, and where that puts it first", () => {
    assert.match(claimLines({ ...lent, bug: true }), /Carries the bug label, so it's claimed before the items at priority 1 in the final-stage group that don't\./);
    assert.match(claimLines({ ...own, priority: 1, bug: true }), /Carries the bug label, so it's claimed before the priority-1 items outside the final-stage group that don't\./);
    assert.match(claimLines({ ...own, bug: true }), /Carries the bug label, which puts it first only in the final-stage group or at priority 1\./);
    assert.doesNotMatch(claimLines(lent), /\bbug\b/);
  });
});

describe("PBI 369: when a Failed item was last re-checked", () => {
  const empty = { waitingOnYou: [], productionLine: [], productionMore: 0, waitingCount: 0, capacity: 3, factory: [], canOperate: false };
  const item = { id: "i1", title: "Export a month", external_id: "482", repo: "acme/widgets" };

  test("Floor lists each item that failed its Definition of Done on main, with its last re-check in the viewer's zone", () => {
    const failed = (extra: Partial<WaitingOnYouRow> & { id: string }) => waitingRow({ ...item, state: "Failed", why: "failed-on-main", ...extra });
    const html = floorPage({ ...empty, zone: "Europe/Amsterdam", waitingOnYou: [failed({ id: "i1", rechecked: new Date("2026-11-20T16:00:00Z") }), failed({ id: "i2", external_id: "483", rechecked: null })] }, null);
    assert.match(html, /<li>[^\n]*#482[^\n]*Failed on main, last re-checked at <time[^>]*>2026-11-20 17:00<\/time>[^\n]*<\/li>/);
    assert.match(html, /<li>[^\n]*#483[^\n]*Failed on main, not yet re-checked[^\n]*<\/li>/);
  });

  const detail = (recheck: { last: Date | null } | null) => runDetailPage({
    item: { ...item, state: "Failed" }, run: null, policies: [], stages: [], readiness: [], question: null, criteria: null, scope: null, pending: [], features: [],
    verdicts: [], linkBlobs: false, controls: null, recheck,
  }, null);

  test("Run detail shows when the item was last re-checked, or that it hasn't been yet", () => {
    assert.match(detail({ last: new Date("2026-11-20T16:00:00Z") }), /Last re-checked at <time[^>]*>2026-11-20 16:00<\/time>/);
    assert.match(detail({ last: null }), /hasn't been re-checked yet/);
    assert.doesNotMatch(detail(null), /re-checked/);
  });
});

describe("runDetailPage's Rule changes (PBI 395)", () => {
  const detail = (ruleChanges: RunDetail["ruleChanges"]): RunDetail => ({
    item: { id: "00000000-0000-0000-0000-000000000395", external_id: "395", repo: "octo/repo", title: "t", state: "NotReady" },
    run: null, policies: [], stages: [], readiness: [], question: null, criteria: null, scope: null, pending: [], features: [],
    verdicts: [], linkBlobs: false, controls: null, ruleChanges,
  });
  const change = { place: { kind: "spec" as const, section: "§6" }, before: "A lease lasts ten <b>minutes</b>.", after: "A lease lasts five <b>minutes</b>." };

  test("shows each Before beside its After, escaped, with the changed words marked, and the owner's control", () => {
    const html = runDetailPage(detail({ changes: [change], waiting: true, canApprove: true, approval: null }), null);
    assert.match(html, /<h2>Rule changes<\/h2><p>This item waits for the owner to approve its rule changes: spec section §6\.<\/p>/);
    assert.match(html, /data-rule="§6"/);
    assert.match(html, /<blockquote data-side="before">A lease lasts <mark>ten<\/mark> &lt;b&gt;minutes&lt;\/b&gt;\.<\/blockquote>/);
    assert.match(html, /<blockquote data-side="after">A lease lasts <mark>five<\/mark> /);
    assert.match(html, /<form method="post" action="\/items\/00000000-0000-0000-0000-000000000395\/rule-approval"><input type="hidden" name="ruleChangesHash" value="[0-9a-f]{64}"><p><button>Approve rule change<\/button>/);
  });

  test("no control without the right to approve, an entry's problem and a missing part shown, and the approval once given", () => {
    const off = runDetailPage(detail({ changes: [{ ...change, after: null, problem: "The entry for spec section §6 gives no After." }], waiting: false, canApprove: false, approval: null }), null);
    assert.doesNotMatch(off, /Approve rule change/);
    assert.match(off, /gives no After\./);
    assert.match(off, /No After given\./);
    const done = runDetailPage({ ...detail({ changes: [change], waiting: false, canApprove: false, approval: { by: "olive", at: new Date("2026-11-21T10:00:00Z") } }), zone: "UTC" }, null);
    assert.match(done, /olive approved the rule change at <time datetime="2026-11-21T10:00:00.000Z">2026-11-21 10:00<\/time>/);
  });

  test("an item that read no rule change has no such section", () => {
    assert.doesNotMatch(runDetailPage(detail(null), null), /Rule changes/);
  });
});

describe("runDetailPage's Feature change request (PBI 364)", () => {
  const request = [{ path: "features/a.feature", reason: "Held, not refused", before: "a\n", after: "b\n" }];
  const detail = (featureChange: RunDetail["featureChange"]): RunDetail => ({
    item: { id: "00000000-0000-0000-0000-000000000364", external_id: "364", repo: "octo/repo", title: "t", state: "FeatureChangeRequest" },
    run: null, policies: [], stages: [], readiness: [], question: null, criteria: null, scope: null, pending: [], features: [],
    verdicts: [], linkBlobs: false, controls: null, featureChange,
  });

  test("shows each file under its path, its lines before and after, escaped, and the stage's reason", () => {
    const html = runDetailPage(detail([
      { path: "features/a.feature", reason: "Show <b>held</b> orders", before: "  Given x\n  Then refused\n", after: "  Given x\n  Then <script>1</script>\n" },
      { path: "features/b.feature", reason: "Needs a number", before: "a\n", after: "b\n" },
    ]), null);
    assert.match(html, /<h2 id="feature-change-request">Feature change request<\/h2>/);
    assert.match(html, /<h3>features\/a\.feature<\/h3><p data-reason>Show &lt;b&gt;held&lt;\/b&gt; orders<\/p>/);
    assert.match(html, /<span data-side="same">  Given x<\/span>\n<del data-side="before">  Then refused<\/del>\n<ins data-side="after">  Then &lt;script&gt;1&lt;\/script&gt;<\/ins>/);
    assert.match(html, /<h3>features\/b\.feature<\/h3><p data-reason>Needs a number<\/p>/);
    assert.doesNotMatch(html, /<script>1|<b>held/);
  });

  test("the state line says the item waits on the Product Owner, linking to the section (PBI 366)", () => {
    const html = runDetailPage(detail(request), null);
    assert.match(html, /<p>FeatureChangeRequest\. Waiting on the Product Owner's decision on the <a href="#feature-change-request">Feature change request<\/a>\.<\/p>/);
  });

  test("Floor's Waiting on you links an item in FeatureChangeRequest to its request, and no other item (PBI 366)", () => {
    const at = new Date(Date.now() - 3 * 3_600_000);
    const row = { external_id: "364", repo: "octo/repo", title: "t", since: at };
    const html = floorPage({ ...noLists, waitingCount: 2, capacity: 3, factory: [], canOperate: false, waitingOnYou: [
      waitingRow({ ...row, id: "a", state: "FeatureChangeRequest", why: "feature-change", feature_change: true }),
      waitingRow({ ...row, id: "b", state: "SignOff", why: "sign-off" }),
    ] }, null);
    assert.match(html, /FeatureChangeRequest, waiting 3 h<\/span> Waiting on the Product Owner's decision on the <a href="\/items\/a#feature-change-request">Feature change request<\/a>\./);
    assert.equal(html.match(/#feature-change-request/g)?.length, 1);
  });

  test("an item with no open request has no such section", () => {
    assert.doesNotMatch(runDetailPage(detail(null), null), /Feature change request/);
  });

  test("a product owner gets Approve the change and Ask for changes with a note, after the change (PBI 365)", () => {
    const html = runDetailPage({ ...detail(request), canDecideFeatureChange: true }, null);
    const form = html.indexOf('<form method="post" action="/items/00000000-0000-0000-0000-000000000364/feature-change">');
    assert.ok(form > html.indexOf("Held, not refused"), "the form doesn't come after the change and its reason");
    assert.match(html, /<textarea id="feature-change-note" name="note"><\/textarea>/);
    assert.match(html, /<button name="decision" value="approve">Approve the change<\/button> <button name="decision" value="changes">Ask for changes<\/button>/);
    assert.doesNotMatch(html, /Approve the scenarios/);
  });

  test("anyone else sees the request without the controls (PBI 365)", () => {
    const html = runDetailPage(detail(request), null);
    assert.match(html, /<h2 id="feature-change-request">Feature change request<\/h2>/);
    assert.doesNotMatch(html, /Approve the change|feature-change"/);
  });

  test("once no request is open, the page says who decided the last one and when (PBI 365)", () => {
    const at = new Date("2026-11-22T01:00:00Z");
    assert.match(runDetailPage({ ...detail(null), featureChangeDecision: { kind: "approve", by: "pia", at } }, null),
      /<p id="feature-change-decision">pia approved the feature change request at <time/);
    assert.match(runDetailPage({ ...detail(null), featureChangeDecision: { kind: "changes", by: "pia", at } }, null),
      /pia turned down the feature change request/);
    // An open request shows itself, not an earlier decision.
    assert.doesNotMatch(runDetailPage({ ...detail(request), featureChangeDecision: { kind: "approve", by: "pia", at } }, null), /feature-change-decision/);
  });
});
