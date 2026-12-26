import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { exportJWK, exportPKCS8, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { GitHubRateLimits } from "../adapters/github/rate-limit.ts";
import { sop } from "../sources.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { apiApp, cleanPath, main, MAX_JSON, MAX_WEBHOOK, SIGNAL_LINE, startApi, viewerApi, type Api } from "./main.ts";

describe("the API at startup", () => {
  test("names every setting it lacks, before it connects or listens", async () => {
    await assert.rejects(main({}), /FACTORY_DB_URI, FACTORY_BLOB, OIDC_ISSUER, API_AUDIENCE, GITHUB_WEBHOOK_SECRET, GITHUB_APP_ID, GITHUB_APP_KEY are not set/);
  });

  test("refuses a PORT that isn't a port", async () => {
    const env = { FACTORY_DB_URI: "postgres://x@127.0.0.1:1/x", FACTORY_BLOB: "b", OIDC_ISSUER: "http://i", API_AUDIENCE: "a", GITHUB_WEBHOOK_SECRET: "s", GITHUB_APP_ID: "1", GITHUB_APP_KEY: "k", PORT: "web" };
    await assert.rejects(main(env), /PORT web isn't a port/);
  });

  test("refuses to start without PORT in an environment that names the cell API's address", async () => {
    const env = { FACTORY_DB_URI: "postgres://x@127.0.0.1:1/x", FACTORY_BLOB: "b", OIDC_ISSUER: "http://i", API_AUDIENCE: "a", GITHUB_WEBHOOK_SECRET: "s", GITHUB_APP_ID: "1", GITHUB_APP_KEY: "k", CELL_CONTROL_URL: "http://localhost:7401" };
    await assert.rejects(main(env), /PORT is not set, and the API doesn't take its port from CELL_CONTROL_URL/);
  });

  test("stops reading the shared rate-limit holds when its start fails (#1184)", async (t) => {
    const stop = t.mock.fn();
    const share = t.mock.method(GitHubRateLimits.prototype, "share", () => stop);
    const env = { FACTORY_DB_URI: "postgres://x@127.0.0.1:1/x", FACTORY_BLOB: "b", OIDC_ISSUER: "http://i", API_AUDIENCE: "a", GITHUB_WEBHOOK_SECRET: "s", GITHUB_APP_ID: "1", GITHUB_APP_KEY: "k", PORT: "7401" };
    await assert.rejects(main(env));
    assert.equal(share.mock.callCount(), 1);
    assert.equal(stop.mock.callCount(), 1);
  });
});

describe("the API's raw-path guard", () => {
  test("refuses the dashboard routing test's dot-segment paths, encoded separators in either case, and spelled-out routes", () => {
    for (const path of [
      "/webhooks/github/%2e%2e/%2e%2e/v1/items/x/decisions", "/v1/items/%2e/x/decisions", "/x/../v1/items/x/decisions", "/v1/./items",
      "/v1/items%2fx", "/v1/items%2Fx", "/v1/items%5cx", "/v1/items%5Cx", "/v1/%2E%2E/floor", "/v1//../floor",
      "/%761/floor", "/v1/items/x/decisi%6fns", "/v1/overrid%65s", "/webhooks/githu%62", "/v1/%", "/v1/%E2",
    ]) assert.equal(cleanPath(path), false, path);
  });

  test("takes a path that is already its normalised form", () => {
    for (const path of ["/", "/v1/floor", "/v1/items/00000000-0000-4000-8000-000000000001/decisions", "/webhooks/github"]) {
      assert.equal(cleanPath(path), true, path);
    }
  });
});

describe("the API", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  let issuerServer: Server;
  let issuer: string;
  let key: CryptoKey;
  let api: Api;
  let base: string;
  let port: number;
  const itemId = "00000000-0000-4000-8000-000000000001";

  before(async () => {
    db = await startTestDb();
    const pair = await generateKeyPair("RS256", { extractable: true });
    key = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k", alg: "RS256" };
    issuerServer = createServer((req, res) => {
      const send = (b: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(b));
      if (req.url?.endsWith("/.well-known/openid-configuration")) send({ issuer, jwks_uri: `${issuer}/certs` });
      else send({ keys: [jwk] });
    });
    await new Promise<void>((r) => issuerServer.listen(0, "127.0.0.1", r));
    issuer = `http://127.0.0.1:${(issuerServer.address() as AddressInfo).port}/realm`;
    const source = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', 'api-test') returning id")).rows[0].id;
    await db.pool.query("insert into item (id, source_id, external_id, title, state) values ($1, $2, '1', 'one', 'InProgress')", [itemId, source]);
    for (const [name, role] of [["vera", "viewer"], ["otto", "operator"], ["olga", "owner"]]) {
      await db.pool.query(`insert into "user" (issuer, subject, role, github_login) values ($1, $2, $3, $2)`, [issuer, name, role]);
    }
    api = await startApi({ pool: db.pool, issuer, audience: "factory-api", webhookSecret: "s", readBlob: async () => null, env: { GITHUB_APP_ID: "123456", GITHUB_APP_KEY: "app-key-canary" } }, 0);
    port = (api.server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await api?.stop();
    await new Promise<void>((r) => issuerServer.close(() => r()));
    await db?.stop();
  });

  // #726: the API process exits on a signal, so a coverage run gets the coverage of the code it ran. A process the
  // signal kills outright writes none, and no scenario notices.
  const skip = process.platform === "win32" ? "Windows can't deliver a SIGTERM the process catches" : false;
  test("the API process says it handles signals, and exits with code 0 when it gets SIGTERM", { skip }, async () => {
    const free = await new Promise<number>((resolve) => {
      const s = createTcpServer().listen(0, () => {
        const { port: p } = s.address() as AddressInfo;
        s.close(() => resolve(p));
      });
    });
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env, FACTORY_DB_URI: db.url, FACTORY_BLOB: "UseDevelopmentStorage=true", OIDC_ISSUER: issuer, API_AUDIENCE: "factory-api",
      GITHUB_WEBHOOK_SECRET: "s", GITHUB_APP_ID: "123456", GITHUB_APP_KEY: await exportPKCS8(privateKey), PORT: String(free),
    };
    delete env.CELL_CONTROL_URL;
    const child = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stderr!.on("data", (b: Buffer) => void (stderr += b));
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    try {
      const said = await Promise.race([
        new Promise<boolean>((resolve) => child.stdout!.on("data", (b: Buffer) => {
          stdout += b;
          if (stdout.includes(SIGNAL_LINE)) resolve(true);
        })),
        exited.then(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 30_000).unref()),
      ]);
      assert.ok(said, `the API never said it handles signals\n${stdout}\n${stderr}`);
      child.kill("SIGTERM");
      const code = await Promise.race([exited, new Promise<string>((resolve) =>
        setTimeout(() => resolve("still running 10 s later"), 10_000).unref())]);
      assert.equal(code, 0, stderr);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  test("viewerApi answers a GET with no token as a viewer, a BFF path as /v1, and refuses blobs and events", async () => {
    const ask = viewerApi({ pool: db.pool, readBlob: async () => "a transcript", env: { GITHUB_APP_KEY: "app-key-canary" }, sop });
    const floor = await ask("/v1/floor");
    assert.equal(floor.status, 200);
    assert.equal(JSON.parse(floor.body).canOperate, false);
    assert.equal((await ask("/bff/v1/activity")).status, 200);
    const config = await ask("/v1/configuration");
    assert.equal(config.status, 200);
    assert.doesNotMatch(config.body, /app-key-canary/);
    // #1404: the worker's copy has the SOP, so while no coding model is set its answer shows the SOP's.
    const row = JSON.parse(config.body).runtime.find((s: { key: string }) => s.key === "coding_model");
    assert.deepEqual({ value: row.value, fromSop: row.fromSop }, { value: sop.models.coding, fromSop: true });
    for (const path of ["/v1/blobs/transcripts/x.jsonl", "/v1/events"]) assert.equal((await ask(path)).status, 403, path);
    assert.equal((await ask("/webhooks/github")).status, 404);
  });

  test("viewerApi refuses a path whose dot segments or escapes would reach blobs or events", async () => {
    const ask = viewerApi({ pool: db.pool, readBlob: async () => "a transcript", env: {}, sop });
    for (const path of [
      "/v1/x/../blobs/transcripts/x.jsonl", "/bff/v1/a/../blobs/transcripts/x.jsonl", "/v1/x/../events", "/v1/./events",
      "/v1/%62lobs/transcripts/x.jsonl", "/v1/x/%2e%2e/blobs/x.jsonl", "/v1/x%2f..%2fblobs/x.jsonl", "/v1/x/%2E%2E/events",
    ]) {
      const r = await ask(path);
      assert.equal(r.status, 400, path);
      assert.doesNotMatch(r.body, /a transcript/, path);
    }
  });

  const token = (sub: string) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(issuer).setAudience("factory-api").setSubject(sub)
      .setIssuedAt(now).setExpirationTime(now + 300).sign(key);
  };
  const as = async (sub: string, path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${await token(sub)}`, "content-type": "application/json", ...init.headers } });

  /** Sends `path` exactly as written, which fetch would normalise. */
  const raw = (path: string) => new Promise<number>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    }).on("error", reject).end();
  });

  test("a path whose dot segments or encoding normalise to another is refused", async () => {
    assert.equal(await raw("/v1/x/../floor"), 400);
    assert.equal(await raw("/v1/items%2fx"), 400);
    assert.equal(await raw("/v1/%2e%2e/floor"), 400);
    assert.equal(await raw("/v1/floor"), 401, "a clean path reaches the bearer check");
  });

  test("a path that spells part of a route in percent-encoding is refused, as is one with a broken escape", async () => {
    for (const path of ["/%761/floor", "/v1/flo%6fr", "/v1/item%73/x", "/%77ebhooks/github", "/v1/items/%E2%82%AC", "/v1/items/%zz", "/v1/items/%E2"]) {
      assert.equal(await raw(path), 400, path);
    }
    assert.equal(await raw("/v1/floor?x=%2e%2e%2f"), 401, "the query string doesn't count");
  });

  test("a second API on a port that's taken rejects with EADDRINUSE, so a caller can try another port", async () => {
    await assert.rejects(
      startApi({ pool: db.pool, issuer, audience: "factory-api", webhookSecret: "s", readBlob: async () => null, env: {} }, port),
      (e: NodeJS.ErrnoException) => e.code === "EADDRINUSE",
    );
  });

  test("a 401 tells the caller to bring a bearer token", async () => {
    const r = await fetch(`${base}/v1/floor`);
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate") ?? "", /^Bearer/);
  });

  test("the floor has no token banner or heartbeat when neither is known", async () => {
    const b = await (await as("vera", "/v1/floor")).json();
    assert.equal(b.claudeToken, null);
    assert.equal(b.workerHeartbeat, null);
    assert.equal(b.outboxSetAside, 0);
    assert.equal(b.canOperate, false);
    assert.ok(!Number.isNaN(Date.parse(b.at)), "the floor carries the API's own time, to age the heartbeat against");
  });

  test("an unknown item or one that isn't an id is 404", async () => {
    assert.equal((await as("vera", "/v1/items/00000000-0000-4000-8000-000000000999")).status, 404);
    assert.equal((await as("vera", "/v1/items/nope")).status, 404);
  });

  test("the floor carries each claim key by item id, as JSON can", async () => {
    const b = await (await as("vera", "/v1/floor")).json();
    assert.equal(typeof b.keys, "object");
    assert.ok(!Array.isArray(b.keys));
  });

  test("Run detail carries what the SPA's page shows, with override buttons only for an operator", async () => {
    const run = (await db.pool.query<{ id: string }>(
      `insert into run (item_id, run_number, next_stage, scenarios_sha, features_lock_sha, acceptance_criteria, started_at)
       values ($1, 1, 'green', 'aaa', 'aaa', '{"Search finds a title"}', now()) returning id`, [itemId],
    )).rows[0].id;
    await db.pool.query(
      "insert into run_file (run_id, path, sha, text) values ($1, 'features/pbi-1.feature', 'aaa', $2)", [run, "Feature: Search\n  @ac-1\n  Scenario: By title\n"],
    );
    await db.pool.query(
      `insert into stage_run (run_id, stage_id, attempt, model, status, tokens_in, tokens_out, restates)
       values ($1, 'green', 1, 'opus', 'started', 1200, 80, '[{"round":1,"reason":"cut off"}]')`, [run],
    );
    try {
      const viewer = await (await as("vera", `/v1/items/${itemId}`)).json();
      assert.equal(viewer.controls, null);
      assert.equal(viewer.run.open, true);
      assert.equal(viewer.run.acceptance_criteria[0], "Search finds a title");
      assert.deepEqual(viewer.stages.map((s: Record<string, unknown>) => [s.model, s.tokens_in, s.tokens_out]), [["opus", 1200, 80]]);
      assert.deepEqual(viewer.stages[0].restates, [{ round: 1, reason: "cut off" }]);
      assert.deepEqual(viewer.features.map((f: { path: string }) => f.path), ["features/pbi-1.feature"], "the signed-off files are the lock sha's");
      assert.deepEqual(viewer.pending, [], "no file is up for sign-off while the item isn't waiting for it");
      assert.equal(viewer.criteria, null);
      assert.deepEqual(viewer.verdicts, []);
      assert.equal(viewer.linkBlobs, true);
      assert.deepEqual(viewer.splitInto, []);
      for (const k of ["startNow", "moveEnded", "claim", "recheck", "fixingCi", "scope"]) assert.ok(k in viewer, `no ${k}`);
      const operator = await (await as("otto", `/v1/items/${itemId}`)).json();
      // Its open run's scenarios are locked, so it offers Unlock scenarios (PBI 358).
      assert.deepEqual(operator.controls, { held: false, stoppable: true, requeueable: false, startable: false, movable: false, unlockable: true });
      await db.pool.query("update item set state = 'SignOff' where id = $1", [itemId]);
      const signing = await (await as("vera", `/v1/items/${itemId}`)).json();
      assert.deepEqual(signing.pending.map((f: { text: string }) => f.text), ["Feature: Search\n  @ac-1\n  Scenario: By title\n"]);
      assert.deepEqual(signing.criteria, [{ criterion: "Search finds a title", scenarios: [{ name: "By title", regression: false }] }]);
      assert.equal(signing.scope, null, "a snapshot with no body shows no Scope");
      // PBI 283: the snapshot's body is the Scope, and a locked file the snapshot lacks says so under its path.
      await db.pool.query("update run set issue_body = 'Find a book by its title.', locked_files = '{features/pbi-1.feature,features/gone.feature}' where id = $1", [run]);
      const scoped = await (await as("vera", `/v1/items/${itemId}`)).json();
      assert.equal(scoped.scope, "Find a book by its title.");
      assert.deepEqual(scoped.pending.map((f: { path: string; text: string }) => [f.path, f.text.slice(0, 9)]),
        [["features/gone.feature", "(missing "], ["features/pbi-1.feature", "Feature: "]]);
      assert.equal(signing.rewrite, null, "no rewrite shows while the item isn't NotReady");
      await db.pool.query("update item set state = 'NotReady' where id = $1", [itemId]);
      await db.pool.query(
        "insert into item_rewrite (item_id, text_hash, body, current) values ($1, 'h1', $2, $3)", [itemId, "Search the shelf page.\n", "Search.\n"],
      );
      const proposing = await (await as("vera", `/v1/items/${itemId}`)).json();
      const proposal = (await db.pool.query<{ id: string }>("select id from item_rewrite where item_id = $1", [itemId])).rows[0].id;
      assert.deepEqual(proposing.rewrite, {
        id: proposal, canAccept: false,
        current: [[{ text: "Search.", changed: true }]],
        proposed: [[{ text: "Search", changed: true }, { text: "the", changed: true }, { text: "shelf", changed: true }, { text: "page.", changed: true }]],
      }, "a NotReady item carries its proposed rewrite beside its body, each changed word marked (PBI 439)");
      const owner = await (await as("olga", `/v1/items/${itemId}`)).json();
      assert.equal(owner.rewrite.canAccept, false, "an API that can't edit the board offers the owner no acceptance");
    } finally {
      await db.pool.query("update item set state = 'InProgress' where id = $1", [itemId]);
      await db.pool.query("delete from item_rewrite where item_id = $1", [itemId]);
      await db.pool.query("delete from stage_run where run_id = $1", [run]);
      await db.pool.query("delete from run_file where run_id = $1", [run]);
      await db.pool.query("delete from run where id = $1", [run]);
    }
  });

  test("a blob path outside the stored patterns is 404", async () => {
    assert.equal((await as("vera", "/v1/blobs/secrets/key.txt")).status, 404);
  });

  test("the activity log lists events newest first, without what the page hides", async () => {
    await db.pool.query(
      `insert into event (at, actor, actor_id, item_id, kind, payload) values
         ('2026-11-19T09:00:00Z', 'system', 'test', $1, 'transition', '{"from":"Queued","to":"InProgress","event":"claimed","detail":"hidden-detail"}'),
         ('2026-11-19T09:10:00Z', 'human', 'test', $1, 'decision', '{"text":"hidden-text","from":"A","to":"B"}')`, [itemId]);
    const r = await as("vera", "/v1/activity");
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.ok(!text.includes("hidden-detail") && !text.includes("hidden-text"), text);
    const { events } = JSON.parse(text) as { events: { kind: string; from: string | null; event: string | null }[] };
    const mine = events.filter((e) => e.kind === "transition" || e.kind === "decision");
    assert.deepEqual(mine.map((e) => [e.kind, e.from, e.event]), [["decision", null, null], ["transition", "Queued", "claimed"]]);
  });

  test("/v1/events streams server-sent events", async () => {
    const ctl = new AbortController();
    const r = await as("vera", "/v1/events", { headers: { accept: "text/event-stream" }, signal: ctl.signal });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = r.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /: open/);
    await db.pool.query("select pg_notify('factory_events', '{\"kind\":\"test\"}')");
    let seen = "";
    while (!seen.includes("data:")) seen += new TextDecoder().decode((await reader.read()).value);
    assert.match(seen, /data: \{"kind":"test"\}/);
    ctl.abort();
  });

  test("a body over its cap is 413, for the webhook and for a /v1 route", async () => {
    // Sends `n` bytes chunked, with no content-length, and resolves with the status however early the API answers.
    // Each goes on its own connection, since one the API answers before reading its body can't be reused.
    const streamed = (path: string, n: number, headers: Record<string, string> = {}) => new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method: "POST", headers, agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode!);
        req.destroy();
      }).on("error", reject);
      const chunk = Buffer.alloc(1024 * 1024);
      let sent = 0;
      const pump = () => {
        while (sent < n) {
          sent += chunk.length;
          if (!req.write(chunk)) return void req.once("drain", pump);
        }
        req.end();
      };
      pump();
    });
    assert.equal(await streamed("/webhooks/github", MAX_WEBHOOK + 1), 413);
    const hook = await streamed("/webhooks/github", 0).catch(() => 0);
    assert.notEqual(hook, 413, "an empty delivery is checked by its signature, not refused for its size");
    const authorization = `Bearer ${await token("otto")}`;
    assert.equal(await streamed("/v1/overrides", MAX_JSON + 1, { authorization, "content-type": "application/json" }), 413);
    const json = await fetch(`${base}/v1/overrides`, {
      method: "POST", headers: { authorization, "content-type": "application/json", connection: "close" },
      body: `{"kind":"pause","reason":"${"x".repeat(MAX_JSON)}"}`,
    });
    assert.equal(json.status, 413);
    assert.match((await json.json()).error, /over 1 MiB/);
    const anon = await streamed("/v1/overrides", MAX_JSON + 1);
    assert.equal(anon, 401, "an unauthenticated caller is refused before the size matters");
  });

  test("an override needs a known kind, a reason, and for a WIP pin a whole limit", async () => {
    const post = (b: unknown) => as("otto", "/v1/overrides", { method: "POST", body: JSON.stringify(b) });
    assert.equal((await post({ kind: "explode", reason: "r" })).status, 400);
    assert.equal((await post({ kind: "pause", reason: " " })).status, 400);
    assert.equal((await post({ kind: "wip", value: 0, reason: "r" })).status, 400);
    assert.equal((await post({ kind: "wip", value: 2.5, reason: "r" })).status, 400);
    assert.equal((await as("otto", "/v1/overrides", { method: "POST", body: "{" })).status, 400);
    assert.equal((await post({ kind: "requeue", itemId, reason: "r" })).status, 409, "an InProgress item isn't re-queued");
    assert.equal((await post({ kind: "unlock_scenarios", itemId, reason: " " })).status, 400, "an unlock needs a reason");
    assert.equal((await post({ kind: "unlock_scenarios", itemId, reason: "r" })).status, 409, "an item whose open run has no lock isn't unlocked (PBI 358)");
    assert.equal((await db.pool.query("select 1 from override where kind = 'unlock_scenarios'")).rowCount, 0);
  });

  test("an item override for an id that isn't a uuid answers 404, as an unknown item does (PBI 461)", async () => {
    const post = (b: unknown) => as("otto", "/v1/overrides", { method: "POST", body: JSON.stringify(b) });
    for (const id of ["-".repeat(36), "0123456789abcdef0123456789abcdef0123", "0123456789ab-cdef-0123-4567-89abcdef"]) {
      const res = await post({ kind: "hold", itemId: id, reason: "r" });
      assert.equal(res.status, 404, id);
      assert.match((await res.json()).error, /no such item/);
    }
    assert.equal((await post({ kind: "hold", itemId: "0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a", reason: "r" })).status, 404);
    assert.equal((await post({ kind: "hold", itemId: "-".repeat(36), reason: " " })).status, 400, "a badly filled form is still refused as one");
    assert.equal((await db.pool.query("select 1 from override where kind = 'hold'")).rowCount, 0);
  });

  test("an item override refuses Start now on an InProgress item and moves a Queued one through the queue", async () => {
    const post = (b: unknown) => as("otto", "/v1/overrides", { method: "POST", body: JSON.stringify(b) });
    assert.equal((await post({ kind: "start_now", itemId, reason: "r" })).status, 409, "an InProgress item can't be started now");
    assert.equal((await post({ kind: "move_up", itemId, reason: "r" })).status, 409, "an InProgress item isn't in the queue");
    const source = (await db.pool.query<{ source_id: string }>("select source_id from item where id = $1", [itemId])).rows[0].source_id;
    const [a, b] = ["00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000a2"];
    await db.pool.query("insert into item (id, source_id, external_id, title, state) values ($1, $3, 'q1', 'q1', 'Queued'), ($2, $3, 'q2', 'q2', 'Queued')", [a, b, source]);
    try {
      assert.equal((await post({ kind: "move_up", itemId: b, reason: "first" })).status, 201);
      const moves = (await db.pool.query("select kind, value from override where target_id = $1 and cleared_at is null", [b])).rows;
      assert.equal(moves.length, 1);
      assert.equal(moves[0].kind, "move_up");
      assert.ok(moves[0].value, "a move keeps its new queue key");
    } finally {
      await db.pool.query("delete from override where target_id = any($1)", [[a, b]]);
      await db.pool.query("delete from item where id = any($1)", [[a, b]]);
    }
  });

  test("a second WIP pin replaces the first", async () => {
    for (const value of [2, 4]) {
      assert.equal((await as("otto", "/v1/overrides", { method: "POST", body: JSON.stringify({ kind: "wip", value, reason: "pin" }) })).status, 201);
    }
    const pins = (await db.pool.query("select value from override where kind = 'wip' and cleared_at is null")).rows;
    assert.deepEqual(pins.map((p) => p.value), [4]);
  });

  test("a decision on an item that isn't waiting for it is 409, and an unknown kind is 400", async () => {
    const post = (b: unknown) => as("otto", `/v1/items/${itemId}/decisions`, { method: "POST", body: JSON.stringify(b) });
    assert.equal((await post({ kind: "answer", text: "x" })).status, 409);
    assert.equal((await post({ kind: "maybe" })).status, 400);
  });

  test("only the owner approves a rule change, and only on an item that waits for it (PBI 395)", async () => {
    const post = (sub: string, id: string, b: unknown = { ruleChangesHash: "h" }) =>
      as(sub, `/v1/items/${id}/rule-approval`, { method: "POST", body: JSON.stringify(b) });
    assert.equal((await post("vera", itemId)).status, 403);
    assert.equal((await post("otto", itemId)).status, 403);
    assert.equal((await post("olga", "00000000-0000-4000-8000-000000000999")).status, 404);
    assert.equal((await post("olga", "nope")).status, 404);
    assert.equal((await post("olga", itemId)).status, 409, "an item whose readiness check read no rule change doesn't wait for approval");
    const detail = await (await as("olga", `/v1/items/${itemId}`)).json();
    assert.equal(detail.ruleChanges, null);
  });

  test("only the owner accepts a proposed rewrite, naming it, and only where the API can edit the board (PBI 439)", async () => {
    const post = (sub: string, b: unknown) => as(sub, `/v1/items/${itemId}/rewrite-acceptance`, { method: "POST", body: JSON.stringify(b) });
    const rewrite = "00000000-0000-4000-8000-0000000000aa";
    assert.equal((await post("vera", { rewrite })).status, 403);
    assert.equal((await post("otto", { rewrite })).status, 403);
    assert.equal((await post("olga", {})).status, 400);
    assert.equal((await post("olga", { rewrite: "nope" })).status, 404);
    assert.equal((await post("olga", { rewrite })).status, 503, "this API was started with no board to edit");
  });

  test("an owner's acceptance edits the issue, checks the item again, and a withdrawn or unknown proposal is refused (PBI 439)", async () => {
    const edits: [string, string][] = [];
    const rechecks: string[] = [];
    let issueBody = "Search.\n";
    const { app, close } = apiApp({
      pool: db.pool, issuer, audience: "factory-api", webhookSecret: "s", readBlob: async () => null, env: {},
      verify: async (h) => (h ? { issuer, subject: h.replace(/^Bearer /, "") } : null),
      rewrites: {
        readBody: async () => issueBody,
        editBody: async (externalId, text) => void edits.push([externalId, text]),
        recheck: async (id) => void rechecks.push(id),
      },
    });
    const post = (rewrite: string) => app.request(`/v1/items/${itemId}/rewrite-acceptance`, {
      method: "POST", headers: { authorization: "Bearer olga", "content-type": "application/json" }, body: JSON.stringify({ rewrite }),
    });
    await db.pool.query("update item set state = 'NotReady' where id = $1", [itemId]);
    const proposal = (await db.pool.query<{ id: string }>(
      "insert into item_rewrite (item_id, text_hash, body, current) values ($1, 'h2', $2, $3) returning id", [itemId, "Search the shelf page.\n", "Search.\n"],
    )).rows[0].id;
    try {
      const shown = await (await app.request(`/v1/items/${itemId}`, { headers: { authorization: "Bearer olga" } })).json() as { rewrite: { canAccept: boolean } };
      assert.equal(shown.rewrite.canAccept, true, "the owner may accept where the API can edit the board");
      assert.equal((await post("00000000-0000-4000-8000-0000000000aa")).status, 404);
      assert.equal((await post("-".repeat(36))).status, 404, "a rewrite id that isn't a uuid is answered as an unknown one (PBI 461)");
      const r = await post(proposal);
      assert.equal(r.status, 200, await r.clone().text());
      assert.deepEqual(await r.json(), { outcome: "accepted" });
      assert.deepEqual(edits, [["1", "Search the shelf page.\n"]]);
      assert.deepEqual(rechecks, [itemId]);
      assert.equal((await post(proposal)).status, 409, "a proposal accepted already isn't accepted again");
      issueBody = "Someone else's words.\n";
      const again = (await db.pool.query<{ id: string }>(
        "insert into item_rewrite (item_id, text_hash, body, current) values ($1, 'h3', 'Other.\n', 'Search the shelf page.\n') returning id", [itemId],
      )).rows[0].id;
      assert.equal((await post(again)).status, 409, "an issue edited since the proposal withdraws it");
      assert.equal(edits.length, 1);
    } finally {
      await close();
      await db.pool.query("delete from outbox where item_id = $1", [itemId]);
      await db.pool.query("delete from event where item_id = $1 and kind like 'rewrite_%'", [itemId]);
      await db.pool.query("delete from item_rewrite where item_id = $1", [itemId]);
      await db.pool.query("update item set state = 'InProgress' where id = $1", [itemId]);
    }
  });

  test("only a product owner decides on a feature change request, and only on an item that waits on one (PBI 365)", async () => {
    await db.pool.query(`insert into "user" (issuer, subject, role, github_login, product_owner) values ($1, 'pia', 'viewer', 'pia', true)`, [issuer]);
    const post = (sub: string, id: string, b: unknown) => as(sub, `/v1/items/${id}/feature-change`, { method: "POST", body: JSON.stringify(b) });
    assert.equal((await post("pia", itemId, { decision: "maybe" })).status, 400);
    assert.equal((await post("olga", itemId, { decision: "approve" })).status, 403, "an owner who isn't a product owner can't decide");
    assert.equal((await post("pia", "00000000-0000-4000-8000-000000000999", { decision: "approve" })).status, 404);
    assert.equal((await post("pia", itemId, { decision: "changes", note: "no" })).status, 409, "an InProgress item waits on no request");
    const owner = await (await as("olga", `/v1/items/${itemId}`)).json();
    const po = await (await as("pia", `/v1/items/${itemId}`)).json();
    assert.deepEqual([owner.canDecideFeatureChange, po.canDecideFeatureChange], [false, true]);
    assert.equal(po.featureChangeDecision, null);
  });

  test("an owner can't add a user without an http issuer, or with a login someone has", async () => {
    const post = (b: unknown) => as("olga", "/v1/users", { method: "POST", body: JSON.stringify(b) });
    assert.equal((await post({ issuer: "ftp://x", subject: "n", role: "viewer" })).status, 400);
    assert.equal((await post({ issuer, subject: "n", role: "king" })).status, 400);
    assert.equal((await post({ issuer, subject: "nora", role: "viewer", github_login: "VERA" })).status, 409);
  });

  test("an owner changing a user's role keeps one row", async () => {
    const post = (role: string) => as("olga", "/v1/users", { method: "POST", body: JSON.stringify({ issuer, subject: "nick", role }) });
    assert.equal((await post("viewer")).status, 201);
    assert.equal((await post("operator")).status, 201);
    assert.deepEqual((await db.pool.query(`select role from "user" where subject = 'nick'`)).rows, [{ role: "operator" }]);
  });

  test("the configuration lists the runtime and env-backed settings, and never a secret's value (PBI 175)", async () => {
    const r = await as("vera", "/v1/configuration");
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.canOperate, false);
    const capacity = b.runtime.find((s: { key: string }) => s.key === "review_capacity");
    assert.equal(capacity.label, "review capacity");
    assert.equal(capacity.editable, true);
    assert.equal(b.runtime.find((s: { key: string }) => s.key === "mode").editable, false);
    assert.deepEqual(b.env.find((s: { key: string }) => s.key === "GITHUB_APP_ID"), { key: "GITHUB_APP_ID", label: "GITHUB_APP_ID", value: "123456" });
    assert.equal(b.env.find((s: { key: string }) => s.key === "FACTORY_KILL").value, null);
    assert.doesNotMatch(JSON.stringify(b), /app-key-canary|GITHUB_APP_KEY/);
    assert.equal((await (await as("otto", "/v1/configuration")).json()).canOperate, true);
  });

  test("an operator's change to a runtime setting is stored and logged, and one that breaks a rule is 400 with the rule (PBI 175)", async () => {
    const post = (sub: string, b: unknown) => as(sub, "/v1/configuration", { method: "POST", body: JSON.stringify(b) });
    const before = (await db.pool.query("select review_capacity from wip_policy")).rows[0].review_capacity;
    try {
      const refused = await post("vera", { setting: "review_capacity", value: "9", reason: "r" });
      assert.equal(refused.status, 403);
      assert.equal((await refused.json()).error, "Only an operator can change the factory's settings.");
      const broken = await post("otto", { setting: "review_capacity", value: "0", reason: "r" });
      assert.equal(broken.status, 400);
      assert.equal((await broken.json()).error, "Review capacity must be a whole number of at least 1.");
      assert.equal((await post("otto", { setting: "review_capacity", value: "7" })).status, 400, "a change needs a reason");
      assert.equal((await post("otto", { setting: "GITHUB_APP_ID", value: "1", reason: "r" })).status, 400, "an env-backed setting can't change");
      const taken = await post("otto", { setting: "review_capacity", value: "7", reason: "more reviewers" });
      assert.equal(taken.status, 200);
      assert.deepEqual(await taken.json(), { ok: true, changed: "review_capacity", notice: "Setting saved: review capacity changed." });
      assert.equal((await db.pool.query("select review_capacity from wip_policy")).rows[0].review_capacity, 7);
      const logged = (await db.pool.query("select actor_id, payload from event where kind = 'setting' order by at desc limit 1")).rows[0];
      const otto = (await db.pool.query(`select id from "user" where subject = 'otto'`)).rows[0].id;
      assert.equal(logged.actor_id, otto);
      assert.deepEqual(logged.payload, { setting: "review capacity", from: String(before), to: "7", reason: "more reviewers" });
    } finally {
      await db.pool.query("update wip_policy set review_capacity = $1", [before]);
      await db.pool.query("delete from event where kind = 'setting'");
    }
  });
});
