import assert from "node:assert/strict";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import { fakeBacklog, fakeRepoHost } from "../adapters/fake.ts";
import { fakeLauncher } from "../scheduler/launcher.ts";
import { tick } from "../scheduler/scheduler.ts";
import { LEASE_RAN_OUT } from "../store/items.ts";
import { keepSplitChildren } from "../store/splits.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { createAuth } from "./auth.ts";
import { dashboardRoutes, tokenBanner } from "./routes.ts";
import { startServer, type Handler } from "./server.ts";

describe("tokenBanner", () => {
  const day = 86_400_000;
  test("shows within 30 days of the token's 365-day life, and not before", () => {
    const now = Date.parse("2027-11-01T00:00:00Z");
    assert.match(tokenBanner({ CLAUDE_TOKEN_CREATED_AT: new Date(now - 340 * day).toISOString() }, now) ?? "", /expires in 25 days/);
    assert.equal(tokenBanner({ CLAUDE_TOKEN_CREATED_AT: new Date(now - 300 * day).toISOString() }, now), null);
    assert.equal(tokenBanner({}, now), null);
  });
});

describe("dashboard routes", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let server: Server;
  let origin: string;
  let fake: ReturnType<typeof fakeBacklog>;
  let host: ReturnType<typeof fakeRepoHost>;
  let sourceId: string;
  let routes: ReturnType<typeof dashboardRoutes> | null = null;
  let blobs: Map<string, string>;
  const handler: Handler = (req, res) => (routes ? routes(req, res) : Promise.resolve(false));

  before(async () => {
    db = await startTestDb();
    server = await startServer([handler], { port: 0 });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await routes?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db?.stop();
  });
  beforeEach(async () => {
    await routes?.close();
    await db.pool.query('truncate item, backlog_source, "user", override cascade');
    fake = fakeBacklog();
    host = fakeRepoHost();
    sourceId = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'unit') returning id")).rows[0].id;
    blobs = new Map();
    routes = dashboardRoutes({
      pool: db.pool, auth: createAuth({ mode: "azure" }), origin, adapter: fake.adapter, sourceId, repoHost: host, env: {},
      readBlob: async (path) => blobs.get(path) ?? null,
    });
  });

  const as = (login: string) => ({ "x-ms-client-principal-idp": "aad", "x-ms-client-principal-id": login });
  const person = (login: string, role: string, productOwner = false) =>
    db.pool.query<{ id: string }>(`insert into "user" (provider, subject, role, product_owner, github_login) values ('microsoft', $1, $2, $3, $1) returning id`, [login, role, productOwner]);
  const get = async (path: string, login: string) => {
    const r = await fetch(`${origin}${path}`, { headers: as(login) });
    return { status: r.status, html: await r.text() };
  };
  const post = (path: string, login: string, body: string) =>
    fetch(`${origin}${path}`, { method: "POST", headers: { ...as(login), origin, "content-type": "application/x-www-form-urlencoded" }, body, redirect: "manual" });
  async function item(state: string, title = "t", extra: Partial<{ repo: string; criteria: string[]; body: string }> = {}) {
    const ext = await fake.seed({ title, repo: extra.repo ?? null, acceptanceCriteria: extra.criteria ?? ["it works"], body: extra.body ?? "" });
    return { ext, id: (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, $2, $3, $4) returning id", [sourceId, ext, title, state])).rows[0].id };
  }

  test("a request with no identity gets the sign-in page, and routes under /webhooks and /internal aren't the dashboard's", async () => {
    assert.equal((await fetch(`${origin}/`)).status, 401);
    const hook = await fetch(`${origin}/webhooks/github`, { method: "POST", headers: { ...as("octo"), origin } });
    // The server's own 404, not a dashboard page, so the dashboard never handled it.
    assert.equal(hook.status, 404);
    assert.doesNotMatch(await hook.text(), /<html/);
  });

  test("Floor shows each in-flight item's stage, time in stage, cost and badges", async () => {
    await person("octo", "viewer");
    const { id } = await item("InProgress", "busy item");
    await db.pool.query("update item set held = true where id = $1", [id]);
    const run = (await db.pool.query<{ id: string }>("insert into run (item_id, run_number, next_stage) values ($1, 1, 'green') returning id", [id])).rows[0].id;
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, cost_usd, started_at) values ($1, 'red', 1, 'passed', 1.25, now() - interval '2 hours'), ($1, 'green', 1, 'started', 0.5, now() - interval '20 minutes')", [run]);
    await db.pool.query("insert into override (scope, target_id, kind, reason) values ('item', $1, 'hold', 'checking')", [id]);
    const { html } = await get("/", "octo");
    const row = html.slice(html.indexOf("busy item"), html.indexOf("</tr>", html.indexOf("busy item")));
    for (const want of [">held<", ">override<", "InProgress", "green", "20 min", "$1.75"]) assert.ok(row.includes(want), `${want} missing from ${row}`);
  });

  test("Floor counts what waits on people against the review capacity", async () => {
    await person("octo", "viewer");
    const signOff = await item("SignOff");
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'q')", [signOff.id]);
    const answered = await item("NeedsInput");
    await db.pool.query("insert into question (item_id, kind, body, answer) values ($1, 'needs_input', 'q', 'a')", [answered.id]);
    await item("InReview");
    assert.match((await get("/", "octo")).html, /2 of 3 waiting/);
  });

  /** A Floor section's markup, from its heading to the next one. */
  const section = (html: string, h: string) => html.slice(html.indexOf(`<h2>${h}</h2>`), html.indexOf("<h2", html.indexOf(`<h2>${h}</h2>`) + 1));

  test("Production Line follows the scheduler's brake: at capacity, a fresh Queued item comes after the one it would claim (PBI 430)", async () => {
    await person("octo", "viewer");
    for (let n = 0; n < 3; n++) await item("InReview", `review ${n}`);
    const fresh = await item("Queued", "fresh item");
    await db.pool.query("update item set backlog_rank = 1 where id = $1", [fresh.id]);
    const back = await item("Queued", "item back to address");
    await db.pool.query("update item set backlog_rank = 2 where id = $1", [back.id]);
    const run = (await db.pool.query<{ id: string }>("insert into run (item_id, run_number, next_stage) values ($1, 1, 'address') returning id", [back.id])).rows[0].id;
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status) values ($1, 'green', 1, 'passed')", [run]);
    const { html } = await get("/", "octo");
    const line = section(html, "Production Line");
    assert.ok(line.includes("item back to address<"), line);
    assert.ok(line.indexOf("item back to address<") < line.indexOf("fresh item<"), "a fresh item shows as next while the brake is on");
  });

  test("Waiting on you shows a Not ready item's engine rule reason and dor.md line criterion (PBI 430)", async () => {
    await person("octo", "viewer");
    const { id } = await item("NotReady", "held back");
    await db.pool.query(
      `insert into policy_result (item_id, file, source, criterion_index, criterion, status, reason) values
       ($1, 'dor', 'repo', 0, 'engine rule', 'failed', 'The item depends on #7, which is still open'),
       ($1, 'dor', 'repo', 1, 'Has a Size of 5 or less', 'failed', 'Size is 8')`, [id],
    );
    const { html } = await get("/", "octo");
    const view = section(html, "Waiting on you");
    assert.ok(view.includes("The item depends on #7, which is still open"), view);
    assert.ok(view.includes("Has a Size of 5 or less"), view);
    assert.ok(!view.includes("engine rule"), view);
  });

  // PBI 227: a Split parent shows its filed children, each with the state the factory holds it in.
  const splitParent = async (title: string, kids: { ext: string; title: string; state?: string }[]) => {
    const parent = await item("Split", title);
    for (const k of kids) {
      if (k.state) await db.pool.query("insert into item (source_id, external_id, title, state) values ($1, $2, $3, $4)", [sourceId, k.ext, k.title, k.state]);
    }
    await keepSplitChildren(db.pool, parent.id, kids.map((k) => ({ externalId: k.ext, title: k.title, url: `https://github.com/o/r/issues/${k.ext}` })));
    return parent;
  };

  test("Floor shows a split child as part of its parent, and the parent in neither list (PBI 430)", async () => {
    await person("octo", "viewer");
    const parent = await splitParent("Checkout redesign", [{ ext: "141", title: "Card payments", state: "Queued" }, { ext: "142", title: "Bank transfers" }]);
    const { html } = await get("/", "octo");
    const ext = (await db.pool.query<{ external_id: string }>("select external_id from item where id = $1", [parent.id])).rows[0].external_id;
    const line = section(html, "Production Line");
    assert.match(line, new RegExp(`Card payments</a> <span class="muted">part of <a href="/items/${parent.id}">#${ext}</a></span>`));
    assert.doesNotMatch(html, /Checkout redesign/);
  });

  test("Run detail shows a Split parent's children under \"Split into\", and an item with none shows no \"Split into\" (PBI 227)", async () => {
    await person("octo", "viewer");
    const done = await splitParent("Search revamp", [{ ext: "151", title: "Search filters", state: "Done" }, { ext: "152", title: "Search ranking" }]);
    const { html } = await get(`/items/${done.id}`, "octo");
    assert.match(html, /<h2>Split into<\/h2><ol class="split-into"><li><a href="https:\/\/github.com\/o\/r\/issues\/151">#151<\/a> Search filters <span class="muted">Done<\/span><\/li><li>[^<]*<a[^>]*>#152<\/a> Search ranking <span class="muted">Not in the factory/);
    const plain = await item("Queued", "plain");
    assert.doesNotMatch((await get(`/items/${plain.id}`, "octo")).html, /Split into/);
  });

  test("Production Line lists a Queued item with open dependencies after the claimable ones and names them (PBI 237, PBI 430)", async () => {
    await person("octo", "viewer");
    const { id } = await item("Queued", "second child");
    await db.pool.query("update item set blocked_by = '{40}' where id = $1", [id]);
    await item("Queued", "free item");
    const { html } = await get("/", "octo");
    const line = section(html, "Production Line");
    assert.ok(line.includes("Waits on #40, which is still open."), line);
    assert.ok(line.indexOf("free item<") >= 0 && line.indexOf("free item<") < line.indexOf("second child<"), line);
    const free = line.slice(line.indexOf("free item<"), line.indexOf("</tr>", line.indexOf("free item<")));
    assert.doesNotMatch(free, /Waits on/);
  });

  test("an item with two open questions counts and lists once", async () => {
    await person("octo", "viewer");
    const { id } = await item("NeedsInput", "two questions");
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'needs_input', 'q1'), ($1, 'needs_input', 'q2')", [id]);
    const { html } = await get("/", "octo");
    assert.match(html, /1 of 3 waiting/);
    assert.equal(html.split("two questions<").length - 1, 1, "listed in Waiting on you only");
  });

  test("Run detail shows the run's pins, policy results, stages and tier", async () => {
    await person("octo", "viewer");
    const { id } = await item("InReview", "detailed");
    const run = (await db.pool.query<{ id: string }>(
      `insert into run (item_id, run_number, next_stage, sop_version, config_sha, features_lock_sha, risk_tier, tier_reasons)
       values ($1, 1, 'address', '0.1.0', 'cfg123', 'lock456', 'Medium', '{"touches caching"}') returning id`, [id],
    )).rows[0].id;
    await db.pool.query("insert into policy_result (item_id, run_id, file, source, criterion_index, criterion, status, reason) values ($1, $2, 'dod', 'repo', 1, 'Tests pass', 'passed', 'npm test exited 0')", [id, run]);
    await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, model, tokens_in, tokens_out, cost_usd, transcript_ref) values ($1, 'green', 2, 'passed', 'claude-opus-5-5', 100, 50, 2.5, 'transcripts/r/green-2.jsonl')", [run]);
    const { status, html } = await get(`/items/${id}`, "octo");
    assert.equal(status, 200);
    for (const want of ["0.1.0", "cfg123", "lock456", "Medium", "touches caching", "dod.md", "repo", "Tests pass", "npm test exited 0", "claude-opus-5-5", "100 in, 50 out", "$2.5", "transcripts/r/green-2"]) {
      assert.ok(html.includes(want), `${want} missing`);
    }
  });

  test("an InReview item shows the open run's PR on Floor and Run detail, and an ended run's PR nowhere", async () => {
    await person("octo", "viewer");
    const { id } = await item("InReview", "in review");
    await db.pool.query(
      `insert into run (item_id, run_number, started_at, ended_at, outcome, pr_number, pr_url)
       values ($1, 1, now() - interval '2 days', now() - interval '1 day', 'failed', 40, 'https://github.com/o/r/pull/40')`, [id]);
    await db.pool.query("insert into run (item_id, run_number, next_stage, pr_number, pr_url) values ($1, 2, 'review', 42, 'https://github.com/o/r/pull/42')", [id]);
    const floor = (await get("/", "octo")).html;
    assert.equal(floor.match(/<a href="https:\/\/github.com\/o\/r\/pull\/42">PR #42<\/a>/g)?.length, 1);
    assert.doesNotMatch(floor, /pull\/40|PR #40/);
    assert.match((await get(`/items/${id}`, "octo")).html, /<p>InReview <a href="https:\/\/github.com\/o\/r\/pull\/42">PR #42<\/a>/);
    await db.pool.query("update run set pr_url = null where run_number = 2 and item_id = $1", [id]);
    assert.doesNotMatch((await get("/", "octo")).html, /PR #4\d|pull\/4\d/);
    assert.doesNotMatch((await get(`/items/${id}`, "octo")).html, /PR #4\d|pull\/4\d/);
  });

  test("the sign-off view lists each criterion with its tagged scenarios, and marks one with none", async () => {
    await person("octo", "viewer");
    const { id } = await item("SignOff", "to sign", { repo: "octo/repo", criteria: ["Exports one month", "Keeps the currency"] });
    await db.pool.query("insert into run (item_id, run_number, next_stage, scenarios_sha, locked_files) values ($1, 1, 'sign-off', 'sc1', '{features/x.feature}')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'q')", [id]);
    host.files.set("octo/repo@sc1:features/x.feature", "@pbi-1\nFeature: x\n\n  @ac-1\n  Scenario: Other months are left out\n    Given a\n\n  @ac-1 @db @regression\n  Scenario Outline: A month with no invoices\n    Given b\n");
    const { html } = await get(`/items/${id}`, "octo");
    const view = html.slice(html.indexOf("Criteria and their scenarios"));
    assert.ok(view.indexOf("Other months are left out") < view.indexOf("Keeps the currency"));
    assert.match(view, /A month with no invoices <strong>expected to pass at Red<\/strong>/);
    assert.match(view, /Other months are left out<\/li>/);
    assert.match(view, /Keeps the currency <strong>no scenario<\/strong>/);
    assert.match(html, /<label for="note">/);
  });

  test("the sign-off view shows the issue's body as scope and each file at the scenarios sha, a missing one said so", async () => {
    await person("octo", "viewer");
    const { id } = await item("SignOff", "to sign", { repo: "octo/repo", body: "Why <b>this</b>" });
    await db.pool.query("insert into run (item_id, run_number, next_stage, scenarios_sha, locked_files) values ($1, 1, 'sign-off', 'sc1', '{features/x.feature,features/gone.feature}')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'q')", [id]);
    host.files.set("octo/repo@sc1:features/x.feature", "Feature: x\n  Scenario: at sc1\n");
    const { html } = await get(`/items/${id}`, "octo");
    assert.match(html, /<h2>Scope<\/h2><pre[^>]*>Why &lt;b&gt;this&lt;\/b&gt;<\/pre>/);
    assert.match(html, /<h3>features\/x.feature<\/h3><pre>Feature: x\n  Scenario: at sc1\n<\/pre>/);
    assert.match(html, /<h3>features\/gone.feature<\/h3><pre>\(missing at this commit\)<\/pre>/);
  });

  test("the sign-off view shows no Scope section for a blank body", async () => {
    await person("octo", "viewer");
    const { id } = await item("SignOff", "to sign", { repo: "octo/repo", body: " \n\t\n" });
    await db.pool.query("insert into run (item_id, run_number, next_stage, scenarios_sha, locked_files) values ($1, 1, 'sign-off', 'sc1', '{}')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'q')", [id]);
    assert.doesNotMatch((await get(`/items/${id}`, "octo")).html, /<h2>Scope<\/h2>/);
  });

  test("the sign-off view marks every scenario of a feature tagged @regression", async () => {
    await person("octo", "viewer");
    const { id } = await item("SignOff", "to sign", { repo: "octo/repo", criteria: ["Exports one month"] });
    await db.pool.query("insert into run (item_id, run_number, next_stage, scenarios_sha, locked_files) values ($1, 1, 'sign-off', 'sc1', '{features/x.feature}')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'q')", [id]);
    host.files.set("octo/repo@sc1:features/x.feature", "@pbi-1 @regression\nFeature: x\n\n  @ac-1\n  Scenario: Other months are left out\n    Given a\n");
    assert.match((await get(`/items/${id}`, "octo")).html, /Other months are left out <strong>expected to pass at Red<\/strong>/);
  });

  test("a sign-off from a user who isn't a product owner gets 403 and changes nothing", async () => {
    await person("op", "operator");
    const { id } = await item("SignOff");
    await db.pool.query("insert into run (item_id, run_number, next_stage, scenarios_sha) values ($1, 1, 'sign-off', 'abc')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'q')", [id]);
    assert.equal((await post(`/items/${id}/signoff`, "op", "decision=approve")).status, 403);
    assert.equal((await db.pool.query("select decision from question where item_id = $1", [id])).rows[0].decision, null);
  });

  test("a product owner's sign-off answers the question, leaves its announcement to the worker and logs a human event", async () => {
    const userId = (await person("po", "operator", true)).rows[0].id;
    const { ext, id } = await item("SignOff");
    await db.pool.query("insert into run (item_id, run_number, next_stage, scenarios_sha) values ($1, 1, 'sign-off', 'abc')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'q')", [id]);
    const r = await post(`/items/${id}/signoff`, "po", "decision=approve&note=Looks+right");
    assert.equal(r.status, 303);
    // The worker posts the announcement from the decision's outbox row (PBI 219), so the dashboard posts none.
    assert.deepEqual(await fake.comments(ext), []);
    const ev = (await db.pool.query("select actor, actor_id, o.consumer from event e join outbox o on o.event_id = e.id where e.item_id = $1 and e.kind = 'decision'", [id])).rows[0];
    assert.deepEqual(ev, { actor: "human", actor_id: userId, consumer: "decision_announcement" });
  });

  test("PBI 329: scenarios sent back for changes read as sent back and waiting for a cell, not as approved", async () => {
    await person("po", "operator", true);
    const { id } = await item("SignOff");
    await db.pool.query("insert into run (item_id, run_number, next_stage, scenarios_sha) values ($1, 1, 'sign-off', 'abc')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'q')", [id]);
    assert.equal((await post(`/items/${id}/signoff`, "po", "decision=changes&note=Wrong+month")).status, 303);
    const page = (await get(`/items/${id}`, "po")).html;
    assert.match(page, /Sent back for changes, waiting for a cell, resumes at specify/);
    const floor = (await get(`/`, "po")).html;
    assert.match(floor, /<td>Sent back for changes, waiting for a cell, resumes at specify<\/td>/);
    assert.doesNotMatch(page + floor, /Approved, waiting for a cell/);
  });

  test("a path with dot segments never signs in or reaches a dashboard route", async () => {
    await person("po", "owner", true);
    const { id } = await item("SignOff");
    await db.pool.query("insert into run (item_id, run_number, next_stage, scenarios_sha) values ($1, 1, 'sign-off', 'abc')", [id]);
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'q')", [id]);
    // fetch normalises dot segments before sending, so this goes through node:http with the raw path.
    const port = (server.address() as AddressInfo).port;
    const raw = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const r = request({ host: "127.0.0.1", port, path, method: "POST", headers: { ...as("po"), origin, "content-type": "application/x-www-form-urlencoded" } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        r.on("error", reject);
        r.end("decision=approve");
      });
    for (const path of [`/webhooks/github/%2e%2e/%2e%2e/items/${id}/signoff`, `/items/%2e/${id}/signoff`, `/x/../items/${id}/signoff`]) {
      const status = await raw(path);
      assert.ok(status === 400 || status === 404, `${path} got ${status}`);
    }
    assert.equal((await db.pool.query("select decision from question where item_id = $1", [id])).rows[0].decision, null);
  });

  test("open event streams share one connection, so the rest of the dashboard keeps working, and events reach them", async () => {
    await person("octo", "viewer");
    const aborts = Array.from({ length: 12 }, () => new AbortController());
    const streams = await Promise.all(aborts.map((a) => fetch(`${origin}/events`, { headers: as("octo"), signal: a.signal })));
    try {
      assert.ok(streams.every((s) => s.status === 200));
      assert.equal((await get("/", "octo")).status, 200);
      const reader = streams[0].body!.getReader();
      await db.pool.query("select pg_notify('factory_events', '{\"id\":\"e1\"}')");
      let text = "";
      while (!text.includes("data:")) text += new TextDecoder().decode((await reader.read()).value);
      assert.match(text, /data: \{"id":"e1"\}/);
    } finally {
      for (const a of aborts) a.abort();
    }
  });

  test("a dropped listener connection ends the streams without crashing, and a new stream listens again", async () => {
    await person("octo", "viewer");
    const first = await fetch(`${origin}/events`, { headers: as("octo") });
    const reader = first.body!.getReader();
    await reader.read();
    // Kill the listener's backend, as a Postgres restart or an idle-connection kill would.
    await db.pool.query("select pg_terminate_backend(pid) from pg_stat_activity where query = 'listen factory_events'");
    while (!(await reader.read()).done);
    const again = new AbortController();
    const second = await fetch(`${origin}/events`, { headers: as("octo"), signal: again.signal });
    try {
      const r = second.body!.getReader();
      await db.pool.query("select pg_notify('factory_events', '{\"id\":\"e2\"}')");
      let text = "";
      while (!text.includes("data:")) text += new TextDecoder().decode((await r.read()).value);
      assert.match(text, /"id":"e2"/);
    } finally {
      again.abort();
    }
  });

  test("Floor reloads itself from the event stream", async () => {
    await person("octo", "viewer");
    assert.match((await get("/", "octo")).html, /new EventSource\("\/events"\)/);
  });

  test("Run detail shows the signed-off feature files at the lock sha", async () => {
    await person("octo", "viewer");
    const { id } = await item("InProgress", "locked", { repo: "octo/repo" });
    await db.pool.query("insert into run (item_id, run_number, next_stage, features_lock_sha, locked_files) values ($1, 1, 'green', 'lock1', '{features/a.feature}')", [id]);
    host.files.set("octo/repo@lock1:features/a.feature", "Feature: Export <invoices>\n  Scenario: one month\n");
    const { html } = await get(`/items/${id}`, "octo");
    assert.match(html, /Signed-off scenarios/);
    assert.match(html, /<h3>features\/a\.feature<\/h3><pre>Feature: Export &lt;invoices&gt;/);
  });

  test("an item withdrawn while waiting for sign-off shows no sign-off form", async () => {
    await person("octo", "viewer");
    const { id } = await item("Abandoned");
    await db.pool.query("insert into question (item_id, kind, body) values ($1, 'sign_off', 'q')", [id]);
    await db.pool.query(`insert into event (actor, actor_id, item_id, kind, payload) values ('system', 'poller', $1, 'transition', '{"from":"SignOff","to":"Abandoned","event":"withdrawn"}')`, [id]);
    assert.doesNotMatch((await get(`/items/${id}`, "octo")).html, /\/signoff/);
  });

  test("a GitHub login another user holds in any case is refused with 400", async () => {
    await person("boss", "owner");
    await person("Octo", "viewer");
    assert.equal((await post("/users", "boss", "provider=google&subject=g1&role=viewer&github_login=octo")).status, 400);
  });

  test("a form body over 1 MiB gets 413", async () => {
    await person("boss", "owner");
    assert.equal((await post("/users", "boss", `provider=google&subject=${"x".repeat(1024 * 1024 + 1)}&role=viewer`)).status, 413);
  });

  test("only an owner can add people", async () => {
    await person("op", "operator");
    await person("boss", "owner");
    assert.equal((await post("/users", "op", "provider=google&subject=g1&role=viewer")).status, 403);
    assert.equal((await post("/users", "boss", "provider=google&subject=g1&role=viewer")).status, 303);
    assert.equal((await post("/users", "boss", "provider=github&subject=g2&role=viewer")).status, 400);
    assert.equal((await db.pool.query(`select count(*)::int as n from "user" where provider = 'google'`)).rows[0].n, 1);
  });

  // ---- PBI 15b (#89) ----

  /** A Cucumber Messages report with one scenario per name, each tagged with `tag`. */
  const report = (tag: string, results: Record<string, "PASSED" | "FAILED">) => Object.entries(results).flatMap(([name, status], i) => [
    { pickle: { id: `${tag}p${i}`, name, tags: [{ name: tag }], steps: [{ id: `${tag}s${i}`, type: "Outcome", text: "it works" }] } },
    { testCase: { id: `${tag}c${i}`, pickleId: `${tag}p${i}`, testSteps: [{ id: `${tag}t${i}`, pickleStepId: `${tag}s${i}` }] } },
    { testCaseStarted: { id: `${tag}r${i}`, testCaseId: `${tag}c${i}` } },
    { testStepFinished: { testCaseStartedId: `${tag}r${i}`, testStepId: `${tag}t${i}`, testStepResult: { status } } },
  ].map((m) => JSON.stringify(m))).join("\n") + "\n";
  const overrides = async () => (await db.pool.query("select scope, target_id, kind, reason from override where cleared_at is null order by created_at")).rows;

  test("a viewer can't post an override, and an operator's needs a known kind and a reason", async () => {
    await person("viewer", "viewer");
    await person("op", "operator");
    assert.equal((await post("/overrides", "viewer", "kind=pause&reason=lunch")).status, 403);
    assert.equal((await post("/overrides", "op", "kind=pause&reason=+")).status, 400);
    assert.equal((await post("/overrides", "op", "kind=launch&reason=x")).status, 400);
    assert.deepEqual(await overrides(), []);
  });

  test("an operator's factory and item overrides are recorded with their reason", async () => {
    const op = (await person("op", "operator")).rows[0].id;
    const { id } = await item("InProgress", "busy");
    assert.equal((await post("/overrides", "op", "kind=drain&reason=release+day")).status, 303);
    const r = await post("/overrides", "op", `kind=hold&reason=checking&itemId=${id}`);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get("location"), `/items/${id}`);
    assert.equal((await post("/overrides", "op", "kind=hold&reason=checking")).status, 400, "an item override names its item");
    assert.equal((await post("/overrides", "op", `kind=pause&reason=x&itemId=${id}`)).status, 400, "a factory override names none");
    assert.deepEqual(await overrides(), [
      { scope: "factory", target_id: null, kind: "drain", reason: "release day" },
      { scope: "item", target_id: id, kind: "hold", reason: "checking" },
    ]);
    assert.equal((await db.pool.query("select count(*)::int as n from override where created_by = $1", [op])).rows[0].n, 2);
  });

  // PBI 265: Start now, Move up and Move down are item overrides posted from the item's Controls, with a reason.
  test("Start now is offered on an item that can still be picked up, logged with its reason, and shown on the item's page", async () => {
    await person("op", "operator");
    await person("viewer", "viewer");
    const queued = await item("Queued", "next");
    const busy = await item("InProgress", "busy");
    const done = await item("Done", "shipped");
    const buttons = (html: string) => [...html.matchAll(/<button name="kind" value="([a-z_]+)"/g)].map((m) => m[1]);
    const q = buttons((await get(`/items/${queued.id}`, "op")).html);
    for (const k of ["start_now", "move_up", "move_down"]) assert.ok(q.includes(k), `a Queued item offers no ${k}`);
    for (const id of [busy.id, done.id]) {
      const b = buttons((await get(`/items/${id}`, "op")).html);
      for (const k of ["start_now", "move_up", "move_down"]) assert.ok(!b.includes(k), `a ${id === busy.id ? "busy" : "Done"} item offers ${k}`);
    }
    assert.equal((await post("/overrides", "op", `kind=start_now&reason=+&itemId=${queued.id}`)).status, 400);
    assert.equal((await post("/overrides", "op", `kind=start_now&reason=demo&itemId=${busy.id}`)).status, 409);
    assert.equal((await post("/overrides", "op", `kind=move_up&reason=demo&itemId=${busy.id}`)).status, 409);
    assert.equal((await post("/overrides", "op", `kind=start_now&reason=demo&itemId=${queued.id}`)).status, 303);
    assert.equal((await post("/overrides", "op", `kind=move_down&reason=later&itemId=${queued.id}`)).status, 303);
    assert.deepEqual(await overrides(), [
      { scope: "item", target_id: queued.id, kind: "start_now", reason: "demo" },
      { scope: "item", target_id: queued.id, kind: "move_down", reason: "later" },
    ]);
    const page = (await get(`/items/${queued.id}`, "viewer")).html;
    assert.match(page, /Marked Start now: demo, by op/);
    assert.deepEqual(buttons(page), []);
  });

  test("Re-queue needs a reason, only a Failed or Abandoned item takes it, and the next tick moves it back to Queued", async () => {
    await person("op", "operator");
    const failed = await item("Failed", "broke");
    const busy = await item("InProgress", "busy");
    assert.match((await get(`/items/${failed.id}`, "op")).html, /<input[^>]*name="reason"[^>]*required[\s\S]*Re-queue/);
    assert.doesNotMatch((await get(`/items/${busy.id}`, "op")).html, /Re-queue/);
    assert.equal((await post("/overrides", "op", `kind=requeue&reason=&itemId=${failed.id}`)).status, 400);
    assert.equal((await post("/overrides", "op", `kind=requeue&reason=retry&itemId=${busy.id}`)).status, 409);
    assert.equal((await post("/overrides", "op", `kind=requeue&reason=retry&itemId=${failed.id}`)).status, 303);
    // No WIP, so the tick applies the re-queue and starts nothing.
    await db.pool.query("update wip_policy set current_wip = 0");
    try {
      await tick({ pool: db.pool, launcher: fakeLauncher(), now: new Date(), killFlag: false, repoHost: host, backlogFor: () => fake.adapter,
        secret: "s", controlUrl: "http://control", sopVersion: "0.1.0" });
    } finally {
      await db.pool.query("update wip_policy set current_wip = 1");
    }
    assert.equal((await db.pool.query("select state from item where id = $1", [failed.id])).rows[0].state, "Queued");
  });

  test("Floor badges an item's active override, not an expired one, and shows the factory's pause", async () => {
    await person("op", "operator");
    const held = await item("InProgress", "held item");
    const stale = await item("InProgress", "stale item");
    await db.pool.query("insert into override (scope, target_id, kind, reason) values ('item', $1, 'hold', 'x')", [held.id]);
    await db.pool.query("insert into override (scope, target_id, kind, reason, expires_at) values ('item', $1, 'hold', 'x', now() - interval '1 minute')", [stale.id]);
    await db.pool.query("insert into override (scope, kind, reason) values ('factory', 'pause', 'lunch')");
    const { html } = await get("/", "op");
    const row = (title: string) => html.slice(html.indexOf(title), html.indexOf("</tr>", html.indexOf(title)));
    assert.match(row("held item"), />override</);
    assert.doesNotMatch(row("stale item"), />override</);
    assert.match(html, /Paused: lunch/);
    assert.match(html, /<form method="post" action="\/overrides">/);
  });

  // PBI 140: Prepare restart is a factory override, logged like any, and Floor says how many cells still wrap up until
  // none does. PBI 300: the factory stops none of them, so Floor names no deadline.
  test("an operator prepares a restart with a reason, and Floor shows the cells still wrapping up until none runs", async (t) => {
    await person("op", "operator");
    const logged = t.mock.method(console, "log", () => {});
    assert.equal((await post("/overrides", "op", "kind=restart&reason=")).status, 400);
    assert.equal((await post("/overrides", "op", "kind=restart&reason=upgrading+Docker")).status, 303);
    assert.deepEqual(await overrides(), [{ scope: "factory", target_id: null, kind: "restart", reason: "upgrading Docker" }]);
    assert.ok(logged.mock.calls.some((c) => /override: op set the factory restart: "upgrading Docker"/.test(String(c.arguments[0]))));
    await db.pool.query("update override set created_at = now() - interval '6 minutes' where kind = 'restart'");
    const busy = await item("InProgress", "busy");
    await db.pool.query("update item set lease_expires = now() + interval '4 minutes' where id = $1", [busy.id]);
    assert.match((await get("/", "op")).html, /Preparing to restart: 1 cell still running\. The factory won&#39;t stop it\./);
    await db.pool.query("update item set state = 'Queued', lease_expires = null where id = $1", [busy.id]);
    const ready = (await get("/", "op")).html;
    assert.match(ready, /Ready to restart\. No cell is running/);
    assert.doesNotMatch(ready, /Preparing to restart/);
  });

  // PBI 316: while the factory drains, Floor counts the cells still running as Prepare restart does, an InProgress item
  // with a live lease, and says the drain is done once none runs.
  test("Floor counts the cells still running while the factory drains, and says when none is", async () => {
    await person("op", "operator");
    assert.equal((await post("/overrides", "op", "kind=drain&reason=upgrading+Docker")).status, 303);
    const busy = await item("InProgress", "busy");
    const stale = await item("InProgress", "stale");
    await item("InReview", "review");
    await db.pool.query("update item set lease_expires = now() + interval '4 minutes' where id = $1", [busy.id]);
    await db.pool.query("update item set lease_expires = now() - interval '1 minute' where id = $1", [stale.id]);
    const draining = (await get("/", "op")).html;
    assert.match(draining, /Draining: 1 cell still running\. Reason: upgrading Docker\./);
    assert.doesNotMatch(draining, /Drain done/);
    await db.pool.query("update item set state = 'InReview', lease_expires = null where id = $1", [busy.id]);
    const done = (await get("/", "op")).html;
    assert.match(done, /Drain done\. No cell is running, so it&#39;s safe to restart the factory or stop Docker\./);
    assert.doesNotMatch(done, /still running/);
  });

  test("Floor shows an in-flight item's newest agent message", async () => {
    await person("octo", "viewer");
    const { id } = await item("InProgress", "talking item");
    const run = (await db.pool.query<{ id: string }>("insert into run (item_id, run_number, next_stage) values ($1, 1, 'green') returning id", [id])).rows[0].id;
    await db.pool.query(
      `insert into stage_run (run_id, stage_id, attempt, status, message, started_at, ended_at) values
       ($1, 'red', 1, 'passed', 'Wrote the <stubs>', now() - interval '2 hours', now() - interval '1 hour'),
       ($1, 'green', 1, 'failed', '', now() - interval '50 minutes', now() - interval '30 minutes'),
       ($1, 'green', 2, 'started', null, now() - interval '20 minutes', null)`, [run],
    );
    const { html } = await get("/", "octo");
    const row = html.slice(html.indexOf("talking item"), html.indexOf("</tr>", html.indexOf("talking item")));
    assert.ok(row.includes("Wrote the &lt;stubs&gt;"), row);
  });

  test("Floor's last agent message skips the factory's note on an attempt it closed", async () => {
    await person("octo", "viewer");
    const { id } = await item("InProgress", "reclaimed item");
    const run = (await db.pool.query<{ id: string }>("insert into run (item_id, run_number, next_stage) values ($1, 1, 'green') returning id", [id])).rows[0].id;
    await db.pool.query(
      `insert into stage_run (run_id, stage_id, attempt, status, message, started_at, ended_at) values
       ($1, 'green', 1, 'failed', 'Fixed the parser', now() - interval '2 hours', now() - interval '1 hour'),
       ($1, 'green', 2, 'stopped', $2, now() - interval '50 minutes', now() - interval '10 minutes'),
       ($1, 'green', 3, 'started', null, now() - interval '5 minutes', null)`, [run, LEASE_RAN_OUT],
    );
    const { html } = await get("/", "octo");
    const row = html.slice(html.indexOf("reclaimed item"), html.indexOf("</tr>", html.indexOf("reclaimed item")));
    assert.ok(row.includes("Fixed the parser"), row);
    assert.ok(!row.includes("lease ran out"), row);
  });

  test("Run detail shows each of the item's scenarios with its red and green verdict, and links each transcript", async () => {
    await person("octo", "viewer");
    const { id, ext } = await item("InReview", "evidence");
    const run = (await db.pool.query<{ id: string }>("insert into run (item_id, run_number, next_stage) values ($1, 1, 'address') returning id", [id])).rows[0].id;
    await db.pool.query(
      `insert into stage_run (run_id, stage_id, attempt, status, report_ref, transcript_ref, started_at) values
       ($1, 'red', 1, 'passed', $2, $3, now() - interval '2 hours'), ($1, 'green', 1, 'passed', $4, null, now() - interval '1 hour')`,
      [run, `reports/${run}/red-1.ndjson`, `transcripts/${run}/red-1.jsonl`, `reports/${run}/green-1.ndjson`],
    );
    blobs.set(`reports/${run}/red-1.ndjson`, report(`@pbi-${ext}`, { "Exports one month": "FAILED" }) + report("@pbi-other", { "Someone else's": "PASSED" }));
    blobs.set(`reports/${run}/green-1.ndjson`, report(`@pbi-${ext}`, { "Exports one month": "PASSED" }));
    blobs.set(`transcripts/${run}/red-1.jsonl`, '{"type":"assistant"}\n');
    const { html } = await get(`/items/${id}`, "octo");
    assert.match(html, /<td>Exports one month<\/td><td>red<\/td><td>green<\/td>/);
    assert.doesNotMatch(html, /Someone else/);
    assert.ok(html.includes(`<a href="/transcripts/${run}/red-1">transcript</a>`), "transcript link");
    const t = await fetch(`${origin}/blobs/transcripts/${run}/red-1.jsonl`, { headers: as("octo") });
    assert.equal(t.status, 200);
    assert.equal(await t.text(), '{"type":"assistant"}\n');
    assert.equal((await fetch(`${origin}/blobs/transcripts/${run}/missing-1.jsonl`, { headers: as("octo") })).status, 404);
    assert.equal((await fetch(`${origin}/blobs/secrets/${run}/red-1.jsonl`, { headers: as("octo") })).status, 404);
    assert.equal((await fetch(`${origin}/blobs/transcripts/${run}/red-1.jsonl`)).status, 401);
  });

  test("PBI 326: the transcript link opens the attempt as a conversation, drawn as text, with the raw file a click away", async () => {
    await person("octo", "viewer");
    const { id } = await item("InProgress", "Add search");
    const run = (await db.pool.query<{ id: string }>("insert into run (item_id, run_number, next_stage) values ($1, 1, 'build') returning id", [id])).rows[0].id;
    await db.pool.query(
      "insert into stage_run (run_id, stage_id, attempt, status, transcript_ref, started_at) values ($1, 'build', 1, 'started', $2, now())",
      [run, `transcripts/${run}/build-1.jsonl`],
    );
    blobs.set(`transcripts/${run}/build-1.jsonl`, [
      { type: "factory_brief", prompt: "Write <b>it</b>" },
      { type: "assistant", message: { id: "m1", content: [{ type: "thinking", thinking: "Read first" }, { type: "text", text: "<script>x</script>" }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "docs/spec.html" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "the spec" }] } },
    ].map((m) => JSON.stringify(m) + "\n").join(""));
    const { status, html } = await get(`/transcripts/${run}/build-1`, "octo");
    assert.equal(status, 200);
    assert.match(html, /Transcript of build attempt 1/);
    assert.match(html, /The attempt is still running/);
    assert.ok(html.includes(`<a href="/blobs/transcripts/${run}/build-1.jsonl">Raw JSON Lines file</a>`), "raw link");
    assert.ok(html.includes("&lt;script&gt;x&lt;/script&gt;") && !html.includes("<script>x"), "text, not HTML");
    const order = ["data-entry=\"brief\"", "Write &lt;b&gt;it&lt;/b&gt;", "Thinking", "Read first", "data-slot=\"tool-name\">Read<", "docs/spec.html", "data-part=\"tool-result\"", "the spec"].map((x) => html.indexOf(x));
    assert.ok(order.every((at, k) => at >= 0 && (k === 0 || at > order[k - 1])), String(order));
    blobs.clear();
    assert.match((await get(`/transcripts/${run}/build-1`, "octo")).html, /can't be found: it's no longer stored/);
    assert.equal((await get(`/transcripts/${run}/build-2`, "octo")).status, 404);
    assert.equal((await fetch(`${origin}/transcripts/${run}/build-1`)).status, 401);
  });

  test("/phase0 lists each merged run with its own cost and tier, under the count, total and mean", async () => {
    await person("octo", "viewer");
    const { id } = await item("Done", "merged twice");
    for (const [n, cost, tier, startedHoursAgo] of [[1, "1.50", "Low", 9], [2, "2.50", "High", 3], [3, "4.00", null, 2]] as const) {
      const r = (await db.pool.query<{ id: string }>(
        `insert into run (item_id, run_number, pr_url, merge_sha, risk_tier, tier_reasons, started_at)
         values ($1, $2, $3, $4, $5, $6, now() - make_interval(hours => $7)) returning id`,
        [id, n, `https://github.com/o/r/pull/${n}`, n === 3 ? null : `sha${n}`, tier, tier ? [`reason ${n}`] : null, startedHoursAgo],
      )).rows[0].id;
      await db.pool.query("insert into stage_run (run_id, stage_id, attempt, status, cost_usd) values ($1, 'green', 1, 'passed', $2)", [r, cost]);
    }
    // Run 1 merged 6 hours ago, run 2 an hour ago. The first merge after a run started is that run's.
    await db.pool.query(
      `insert into event (actor, actor_id, item_id, kind, payload, at) values
       ('system', 'github', $1, 'transition', '{"from":"InReview","to":"Accepted","event":"merged"}', now() - interval '6 hours'),
       ('system', 'github', $1, 'transition', '{"from":"InReview","to":"Accepted","event":"merged"}', now() - interval '1 hour')`, [id],
    );
    const { status, html } = await get("/phase0", "octo");
    assert.equal(status, 200);
    assert.match(html, /2 merged PRs, \$4\.00 in all, \$2\.00 each on average/);
    const one = html.indexOf("https://github.com/o/r/pull/1");
    const two = html.indexOf("https://github.com/o/r/pull/2");
    assert.ok(one > 0 && two > one, "oldest merge first");
    assert.ok(!html.includes("https://github.com/o/r/pull/3"), "an unmerged run isn't listed");
    for (const want of ["$1.50", "Low", "reason 1", "$2.50", "High", "reason 2"]) assert.ok(html.includes(want), `${want} missing`);
  });

  test("/activity lists the 100 newest events, newest first, with only their states and event from the payload", async () => {
    await person("octo", "viewer");
    const { id } = await item("Queued", "Export a month");
    await db.pool.query(
      `insert into event (actor, actor_id, item_id, kind, payload, at)
       select 'system', 'unit', $1, 'transition', jsonb_build_object('from', 'Eligible', 'to', 'NotReady', 'event', 'readiness_failed', 'detail', 'secret-' || n),
         timestamptz '2026-11-07 08:00Z' + make_interval(mins => n)
       from generate_series(1, 105) n`, [id],
    );
    const { status, html } = await get("/activity", "octo");
    assert.equal(status, 200);
    const times = [...html.matchAll(/<time datetime="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(times.length, 100);
    assert.equal(times[0], "2026-11-07T09:45:00.000Z");
    assert.equal(times[99], "2026-11-07T08:06:00.000Z");
    assert.ok(!html.includes("secret-"), "a payload field other than from, to and event reached the page");
    assert.equal((await fetch(`${origin}/activity`)).status, 401);
  });
  test("/configuration lets an operator change a runtime setting, logs who did, and refuses a viewer", async () => {
    await db.pool.query("update wip_policy set wip_min = 1, wip_max = 3, current_wip = 1, review_capacity = 3, daily_budget = null");
    await person("octo", "operator");
    await person("vera", "viewer");
    const taken = await post("/configuration", "octo", "setting=review_capacity&value=5&reason=More+reviewers.");
    assert.equal(taken.status, 303);
    assert.equal(taken.headers.get("location"), "/configuration?changed=review_capacity");
    assert.equal((await db.pool.query("select review_capacity from wip_policy")).rows[0].review_capacity, 5);
    assert.match((await get("/configuration?changed=review_capacity", "octo")).html, /review capacity changed/);
    assert.match((await get("/activity", "octo")).html, /octo changed review capacity from 3 to 5 because More reviewers\./);
    const octoId = (await db.pool.query(`select id from "user" where github_login = 'octo'`)).rows[0].id;
    assert.deepEqual((await db.pool.query(`select actor_id, payload from event where kind = 'setting' order by id desc limit 1`)).rows[0],
      { actor_id: octoId, payload: { setting: "review capacity", from: "3", to: "5", reason: "More reviewers." } });

    const unexplained = await post("/configuration", "octo", "setting=review_capacity&value=6&reason=+++");
    assert.equal(unexplained.status, 400);
    assert.match(await unexplained.text(), /Give a reason for the change\./);
    assert.equal((await db.pool.query("select review_capacity from wip_policy")).rows[0].review_capacity, 5);

    const raised = await post("/configuration", "octo", "setting=wip_min&value=2&reason=Busy+week.");
    assert.equal(raised.status, 303);
    assert.deepEqual((await db.pool.query("select wip_min, current_wip from wip_policy")).rows[0], { wip_min: 2, current_wip: 2 });

    const broken = await post("/configuration", "octo", "setting=review_capacity&value=0&reason=Pause.");
    assert.equal(broken.status, 400);
    assert.match(await broken.text(), /Review capacity must be a whole number of at least 1\./);

    const refused = await post("/configuration", "vera", "setting=review_capacity&value=9&reason=Let+me+in.");
    assert.equal(refused.status, 403);
    assert.equal((await db.pool.query("select review_capacity from wip_policy")).rows[0].review_capacity, 5);
    assert.doesNotMatch((await get("/configuration", "vera")).html, /<form/);
  });
});
