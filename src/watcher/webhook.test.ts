import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { fakeRepoHost } from "../adapters/fake.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { handleWebhook, verifySignature } from "./webhook.ts";

const secret = "s3cret";
const body = Buffer.from(JSON.stringify({ action: "created" }));
const sign = (alg: string, b: Buffer) => `${alg}=${createHmac(alg, secret).update(b).digest("hex")}`;

describe("verifySignature", () => {
  test("accepts sha256= plus the HMAC-SHA256 hex digest of the body", () => {
    assert.equal(verifySignature(secret, body, sign("sha256", body)), true);
  });

  test("refuses a one-character change, a missing header and a sha1= header", () => {
    const changed = Buffer.from(body.toString().replace("created", "createe"));
    assert.equal(verifySignature(secret, changed, sign("sha256", body)), false);
    assert.equal(verifySignature(secret, body, undefined), false);
    assert.equal(verifySignature(secret, body, sign("sha1", body)), false);
    assert.equal(verifySignature(secret, body, "sha256=short"), false);
  });

  test("an empty secret refuses even a body signed with the empty key", () => {
    assert.equal(verifySignature("", body, `sha256=${createHmac("sha256", "").update(body).digest("hex")}`), false);
  });
});

describe("handleWebhook", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db.stop();
  });

  const deps = () => ({ pool: db.pool, secret, parse: () => ({ kind: "item_changed" as const, externalId: "11" }) });
  const headers = (id: string, signature?: string) => ({ "x-github-delivery": id, "x-github-event": "issues", ...(signature ? { "x-hub-signature-256": signature } : {}) });
  const count = async (id: string) => ({
    deliveries: (await db.pool.query("select 1 from webhook_delivery where id = $1", [id])).rowCount,
    events: (await db.pool.query("select payload from event where payload->>'deliveryId' = $1", [id])).rows,
  });

  test("the same delivery id twice stores one row and one event, and the second call returns 200", async () => {
    assert.deepEqual(await handleWebhook(deps(), { headers: headers("d-1", sign("sha256", body)), rawBody: body }), { status: 204 });
    assert.deepEqual(await handleWebhook(deps(), { headers: headers("d-1", sign("sha256", body)), rawBody: body }), { status: 200 });
    const c = await count("d-1");
    assert.equal(c.deliveries, 1);
    assert.deepEqual(c.events.map((r) => r.payload), [{ deliveryId: "d-1", githubEvent: "issues", event: { kind: "item_changed", externalId: "11" } }]);
  });

  test("a bad signature returns 401 and writes nothing", async () => {
    assert.deepEqual(await handleWebhook(deps(), { headers: headers("d-2", sign("sha1", body)), rawBody: body }), { status: 401 });
    assert.deepEqual(await count("d-2"), { deliveries: 0, events: [] });
  });

  test("a signed body that isn't JSON returns 400 and writes nothing", async () => {
    const junk = Buffer.from("not json");
    assert.deepEqual(await handleWebhook(deps(), { headers: headers("d-3", sign("sha256", junk)), rawBody: junk }), { status: 400 });
    assert.deepEqual(await count("d-3"), { deliveries: 0, events: [] });
  });

  test("a comment writes one comment command row per item with its number on any board, and none for an unknown number (PBI 218)", async () => {
    const number = String(Math.floor(Math.random() * 1e9));
    const items: string[] = [];
    for (let i = 0; i < 2; i++) {
      const source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'outbox:' || gen_random_uuid()) returning id")).rows[0].id;
      items.push((await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, $2, 't', 'InReview') returning id", [source, number])).rows[0].id);
    }
    const comment = (externalId: string) => ({ pool: db.pool, secret, parse: () => ({ kind: "comment" as const, externalId, repo: "o/r", login: "pat", body: "/approve", commentId: "c" }) });
    const rows = async (delivery: string) => (await db.pool.query<{ consumer: string; item_id: string }>(
      "select o.consumer, o.item_id from outbox o join event e on e.id = o.event_id where e.payload->>'deliveryId' = $1", [delivery],
    )).rows;
    assert.deepEqual(await handleWebhook(comment(number), { headers: headers("d-outbox-1", sign("sha256", body)), rawBody: body }), { status: 204 });
    assert.deepEqual((await rows("d-outbox-1")).map((r) => r.item_id).sort(), [...items].sort());
    assert.ok((await rows("d-outbox-1")).every((r) => r.consumer === "comment_commands"));
    assert.deepEqual(await handleWebhook(comment("no-such-issue"), { headers: headers("d-outbox-2", sign("sha256", body)), rawBody: body }), { status: 204 });
    assert.deepEqual(await rows("d-outbox-2"), []);
  });

  describe("PR events (plan Task 17)", () => {
    let n = 0;
    /** An InReview item whose open run holds PR 7 in o/r, with reviews counted from `seen`. */
    async function inReview(seen: string | null, itemState = "InReview") {
      await db.pool.query(`insert into repo (host_adapter, url, trusted_bot) values ('github', 'https://github.com/o/r', 'factory[bot]') on conflict (url) do nothing`);
      await db.pool.query(`insert into "user" (issuer, subject, github_login, role) values ('https://dev.example.com', 'rev', 'Reviewer', 'owner') on conflict do nothing`);
      const source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'test:' || gen_random_uuid()) returning id")).rows[0].id;
      const item = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, gen_random_uuid()::text, 't', $2) returning id", [source, itemState])).rows[0].id;
      // PR numbers are per repo, so each item gets its own.
      const pr = 100 + ++n;
      await db.pool.query("insert into run (item_id, repo_id, pr_number, reviews_seen_at) values ($1, (select id from repo where url = 'https://github.com/o/r'), $2, $3)", [item, pr, seen]);
      return { item, pr };
    }
    const send = (event: object) => handleWebhook({ pool: db.pool, secret, parse: () => event as never }, { headers: headers(`d-${++n}`, sign("sha256", body)), rawBody: body });
    const state = async (id: string) => (await db.pool.query("select state from item where id = $1", [id])).rows[0].state;
    const review = (pr: number, author: string, submittedAt: string) => ({ kind: "review", prNumber: pr, repo: "o/r", state: "changes_requested", submittedAt, author, body: "Fix it." });

    test("a merge moves InReview to Accepted and records merge_sha", async () => {
      const { item, pr } = await inReview(null);
      await send({ kind: "pr_merged", prNumber: pr, repo: "O/R", mergeSha: "abc1234" });
      assert.equal(await state(item), "Accepted");
      assert.equal((await db.pool.query("select merge_sha from run where item_id = $1", [item])).rows[0].merge_sha, "abc1234");
    });

    test("a merge after the factory's unanswered merge attempt logs factory_merged with the attempt's approvers (PBI 181)", async () => {
      const { item, pr } = await inReview(null);
      const attempt = { repo: "o/r", prNumber: pr, headSha: "h1", approvers: ["Reviewer"] };
      await db.pool.query("insert into event (actor, actor_id, item_id, kind, payload) values ('system', 'poller', $1, 'factory_merge_attempt', $2)", [item, attempt]);
      await send({ kind: "pr_merged", prNumber: pr, repo: "o/r", mergeSha: "abc1234" });
      assert.equal(await state(item), "Accepted");
      const logged = (await db.pool.query("select payload from event where item_id = $1 and kind = 'factory_merged'", [item])).rows.map((r) => r.payload);
      assert.deepEqual(logged, [{ repo: "o/r", prNumber: pr, mergeSha: "abc1234", approvers: ["Reviewer"] }]);
    });

    test("a merge after a NeedsInput item's unanswered merge attempt notes the question and names it in factory_merged (PBI 262)", async () => {
      const { item, pr } = await inReview(null, "NeedsInput");
      const qid = (await db.pool.query<{ id: string }>(
        "insert into question (item_id, kind, body, asked_at) values ($1, 'needs_input', 'Address failed', now()) returning id", [item],
      )).rows[0].id;
      const attempt = { repo: "o/r", prNumber: pr, headSha: "h1", approvers: ["Reviewer"], waitingIn: "NeedsInput", question: "Address failed", questionId: qid };
      await db.pool.query("insert into event (actor, actor_id, item_id, kind, payload) values ('system', 'poller', $1, 'factory_merge_attempt', $2)", [item, attempt]);
      await send({ kind: "pr_merged", prNumber: pr, repo: "o/r", mergeSha: "abc1234" });
      assert.equal(await state(item), "Accepted");
      const q = (await db.pool.query("select closed_at, answer, closed_note from question where id = $1", [qid])).rows[0];
      assert.ok(q.closed_at);
      assert.equal(q.answer, null);
      assert.equal(q.closed_note, `The factory merged PR #${pr} as commit abc1234.`);
      const logged = (await db.pool.query("select payload from event where item_id = $1 and kind = 'factory_merged'", [item])).rows.map((r) => r.payload);
      assert.deepEqual(logged, [{ repo: "o/r", prNumber: pr, mergeSha: "abc1234", approvers: ["Reviewer"], waitingIn: "NeedsInput", question: "Address failed" }]);
    });

    test("a person closing the PR unmerged withdraws the item", async () => {
      const { item, pr } = await inReview(null);
      await send({ kind: "pr_closed", prNumber: pr, repo: "o/r", by: "dev" });
      assert.equal(await state(item), "Abandoned");
    });

    test("the factory's own close leaves the item alone, and another App's close withdraws it", async () => {
      const own = await inReview(null);
      await send({ kind: "pr_closed", prNumber: own.pr, repo: "o/r", by: "Factory[bot]" });
      assert.equal(await state(own.item), "InReview");
      const other = await inReview(null);
      await send({ kind: "pr_closed", prNumber: other.pr, repo: "o/r", by: "github-actions[bot]" });
      assert.equal(await state(other.item), "Abandoned");
    });

    test("a trusted_bot stored without [bot] still matches the factory's own close", async () => {
      const own = await inReview(null);
      await db.pool.query("update repo set trusted_bot = 'factory' where url = 'https://github.com/o/r'");
      try {
        await send({ kind: "pr_closed", prNumber: own.pr, repo: "o/r", by: "factory[bot]" });
        assert.equal(await state(own.item), "InReview");
        // A user account with the bot's bare name is someone else (issue #79), so its close withdraws.
        await send({ kind: "pr_closed", prNumber: own.pr, repo: "o/r", by: "factory" });
        assert.equal(await state(own.item), "Abandoned");
      } finally {
        await db.pool.query("update repo set trusted_bot = 'factory[bot]' where url = 'https://github.com/o/r'");
      }
    });

    test("a merge during address moves InProgress to Accepted, and a late close the state can't take changes nothing", async () => {
      const { item, pr } = await inReview(null, "InProgress");
      await send({ kind: "pr_merged", prNumber: pr, repo: "o/r", mergeSha: "abc1234" });
      assert.equal(await state(item), "Accepted");
      assert.equal((await db.pool.query("select merge_sha from run where item_id = $1", [item])).rows[0].merge_sha, "abc1234");
      // Accepted has no withdrawn edge, so transitionItem throws IllegalTransition, which applyPrEvent swallows.
      assert.deepEqual(await send({ kind: "pr_closed", prNumber: pr, repo: "o/r", by: "dev" }), { status: 204 });
      assert.equal(await state(item), "Accepted");
    });

    test("a merge while the item waits in NeedsInput moves it to Accepted with its merge commit (PBI 194)", async () => {
      const { item, pr } = await inReview(null, "NeedsInput");
      await send({ kind: "pr_merged", prNumber: pr, repo: "o/r", mergeSha: "abc5678" });
      assert.equal(await state(item), "Accepted");
      assert.equal((await db.pool.query("select merge_sha from run where item_id = $1", [item])).rows[0].merge_sha, "abc5678");
    });

    test("a merge while the item waits Queued to be claimed at address moves it to Accepted with its merge commit (#596)", async () => {
      const { item, pr } = await inReview(null, "Queued");
      await send({ kind: "pr_merged", prNumber: pr, repo: "o/r", mergeSha: "abc9012" });
      assert.equal(await state(item), "Accepted");
      assert.equal((await db.pool.query("select merge_sha from run where item_id = $1", [item])).rows[0].merge_sha, "abc9012");
    });

    test("a changes-requested review with no summary is left to the poller, since its only text may sit in the factory's thread (PBI 130)", async () => {
      const { item, pr } = await inReview(null);
      await send({ ...review(pr, "reviewer", "2026-11-06T11:00:00Z"), body: "  " });
      assert.equal(await state(item), "InReview");
    });

    test("the changes_requested event names the review that was delivered and when it was submitted (PBI 258)", async () => {
      const { item, pr } = await inReview(null);
      await send(review(pr, "reviewer", "2026-11-06T11:00:00Z"));
      const ev = (await db.pool.query("select payload from event where item_id = $1 and kind = 'transition' and payload->>'event' = 'changes_requested'", [item])).rows;
      assert.deepEqual(ev.map((r) => r.payload.cause), [{ kind: "review", author: "reviewer", body: "Fix it.", submittedAt: "2026-11-06T11:00:00Z" }]);
    });

    test("only an allowlisted reviewer's review newer than reviews_seen_at sends the item to address", async () => {
      const { item, pr } = await inReview("2026-11-06T10:00:00Z");
      await send(review(pr, "stranger", "2026-11-06T11:00:00Z"));
      await send(review(pr, "reviewer", "2026-11-06T09:00:00Z"));
      assert.equal(await state(item), "InReview");
      await send(review(pr, "reviewer", "2026-11-06T11:00:00Z"));
      assert.equal(await state(item), "Queued");
      assert.equal((await db.pool.query("select next_stage from run where item_id = $1", [item])).rows[0].next_stage, "address");
    });

    test("checks completing on an InReview PR's failed head send the item to address, and on any other commit send nothing (PBI 235)", async () => {
      const host = fakeRepoHost();
      const { item, pr } = await inReview(null);
      host.prs.push({
        number: pr, repo: "o/r", branch: "b", base: "main", title: "t", body: "", headSha: "h2", open: true, merged: false,
        mergeSha: null, mergeable: true, reviewers: [], comments: [], reviews: [],
      });
      const failed = [{ name: "ci", conclusion: "failure" as const, url: "https://github.com/o/r/actions/runs/1", failingTests: [] }];
      for (const sha of ["h1", "h2"]) {
        host.checks.set(`o/r@${sha}`, "failure");
        host.ciChecks.set(`o/r@${sha}`, failed);
      }
      const delivered = (sha: string) => handleWebhook({ pool: db.pool, secret, parse: () => ({ kind: "checks_completed", sha, repo: "o/r" }), repoHost: host },
        { headers: headers(`d-${++n}`, sign("sha256", body)), rawBody: body });
      await delivered("h1");
      assert.equal(await state(item), "InReview");
      // Without a repo host the delivery is only recorded, and the poller reads the failure.
      await send({ kind: "checks_completed", sha: "h2", repo: "o/r" });
      assert.equal(await state(item), "InReview");
      await delivered("h2");
      assert.equal(await state(item), "Queued");
      const ev = (await db.pool.query("select payload from event where item_id = $1 and kind = 'transition' and payload->>'event' = 'changes_requested'", [item])).rows;
      assert.deepEqual(ev.map((r) => r.payload.cause), [{ kind: "ci_failed", sha: "h2", checks: [{ name: "ci", url: "https://github.com/o/r/actions/runs/1", failingTests: [] }] }]);
      assert.equal((await db.pool.query("select next_stage from run where item_id = $1", [item])).rows[0].next_stage, "address");
    });

    test("checks completing on a head that fails only the tests main's head fails send a standing break's bug item to address, and no other item (PBI 618)", async () => {
      const host = fakeRepoHost();
      host.heads.set("o/r", "m618");
      const { item, pr } = await inReview(null);
      host.prs.push({
        number: pr, repo: "o/r", branch: "b", base: "main", title: "t", body: "", headSha: "h618", open: true, merged: false,
        mergeSha: null, mergeable: true, reviewers: [], comments: [], reviews: [],
      });
      for (const [sha, run] of [["h618", 61801], ["m618", 61802]] as const) {
        host.checks.set(`o/r@${sha}`, "failure");
        host.ciChecks.set(`o/r@${sha}`, [{ name: "test", conclusion: "failure", url: `https://github.com/o/r/actions/runs/${run}`, failingTests: ["totals include VAT"] }]);
      }
      const delivered = () => handleWebhook({ pool: db.pool, secret, parse: () => ({ kind: "checks_completed", sha: "h618", repo: "o/r" }), repoHost: host },
        { headers: headers(`d-${++n}`, sign("sha256", body)), rawBody: body });
      await delivered();
      await delivered();
      assert.equal(await state(item), "InReview", "an item that fixes no standing break leaves the shared failure to hold the merge");
      await db.pool.query(
        `insert into main_break (repo_id, branch, merge_sha, bug_item_id) values ((select id from repo where url = 'https://github.com/o/r'), 'main', 'm618', $1)`,
        [item],
      );
      await delivered();
      await delivered();
      assert.equal(await state(item), "Queued");
      assert.equal((await db.pool.query("select next_stage from run where item_id = $1", [item])).rows[0].next_stage, "address");
      const ev = (await db.pool.query("select payload from event where item_id = $1 and kind = 'transition' and payload->>'event' = 'changes_requested'", [item])).rows;
      assert.deepEqual(ev.map((r) => r.payload.cause), [{
        kind: "ci_failed", sha: "h618", checks: [{ name: "test", url: "https://github.com/o/r/actions/runs/61801", failingTests: ["totals include VAT"] }],
      }]);
    });

    test("a delivery after the re-run deadline that sends the item to address logs the checks never re-run (PBI 394)", async () => {
      const host = fakeRepoHost();
      const { item, pr } = await inReview(null);
      host.prs.push({
        number: pr, repo: "o/r", branch: "b", base: "main", title: "t", body: "", headSha: "h394", open: true, merged: false,
        mergeSha: null, mergeable: true, reviewers: [], comments: [], reviews: [],
      });
      const asked = new Date(Date.now() - 2 * 60 * 60_000);
      host.checks.set("o/r@h394", "failure");
      host.ciChecks.set("o/r@h394", [{
        name: "ci", conclusion: "failure", url: "https://github.com/o/r/actions/runs/7", failingTests: [], completedAt: new Date(asked.getTime() - 60_000).toISOString(),
      }]);
      await db.pool.query("insert into ci_rerun (run_id, sha, checks, requested_at) select id, 'h394', $2, $3 from run where item_id = $1", [item, ["ci"], asked]);
      const ext = (await db.pool.query("select external_id from item where id = $1", [item])).rows[0].external_id;
      const lines: string[] = [];
      const log = console.log;
      console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
      try {
        await handleWebhook({ pool: db.pool, secret, parse: () => ({ kind: "checks_completed", sha: "h394", repo: "o/r" }), repoHost: host },
          { headers: headers(`d-${++n}`, sign("sha256", body)), rawBody: body });
      } finally {
        console.log = log;
      }
      assert.equal(await state(item), "Queued");
      const said = lines.filter((l) => l.includes("never"));
      assert.equal(said.length, 1);
      assert.match(said[0], new RegExp(`^item ${ext}\\b`));
      assert.match(said[0], /"ci" on h394/);
    });

    test("a PR no open run holds changes nothing", async () => {
      const { item } = await inReview(null);
      await send({ kind: "pr_merged", prNumber: 999, repo: "o/r", mergeSha: "abc1234" });
      assert.equal(await state(item), "InReview");
    });
  });
});
