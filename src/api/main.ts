// The orchestrator API (redesign step 6a, 2026-11-07 design §03, §04, §05 and §12). It serves §05's /v1 routes on
// Hono on port 7402, each open only to the role §05's table names. Every caller but GitHub's webhook brings the
// issuer's access token as a bearer token: its signature is checked against the keys the issuer's discovery document
// points at, and so are its issuer, audience and expiry. The caller is looked up in "user" on every request, so
// removing someone ends their access on their next request.
import { createAdaptorServer, type HttpBindings } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import type { Server } from "node:http";
import type pg from "pg";
import { loadAppKey } from "../adapters/github/app-key.ts";
import { githubRepoHost, type GitHubClient } from "../adapters/github/repo-host.ts";
import { githubFlakyTracker } from "../adapters/github/retro-tracker.ts";
import type { FlakyTracker } from "../control/flaky-filing.ts";
import { GitHubRateLimits, jwtApp } from "../adapters/github/rate-limit.ts";
import { GitHubRequestCounts } from "../adapters/github/request-counts.ts";
import { GITHUB_ETAG_CACHE } from "../adapters/github/timed.ts";
import { pgHoldStore } from "../store/rate-holds.ts";
import type { RepoHost } from "../adapters/types.ts";
import { decide, decideFeatureChange, type DecisionKind } from "../control/decisions.ts";
import { acceptProposedRewrite, type RewriteDeps } from "../control/rewrite-acceptance.ts";
import { requireRole, type Role } from "../http/auth.ts";
import { changeSetting, codingModelShown, envSettings, RUNTIME_SETTINGS, runtimeValues } from "../http/configuration.ts";
import { activity, BLOB_PATH, floor, phase0, selectable, tokenBanner } from "./reads.ts";
import { blobReader, githubSources, missing, pacedApps, sop } from "../sources.ts";
import { createPool, withTx } from "../store/db.ts";
import { moveInQueue } from "../store/items.ts";
import { setOverride, type OverrideKind } from "../store/overrides.ts";
import { unlockScenarios } from "../control/unlock.ts";
import { readinessSpend } from "../store/readiness-checks.ts";
import { approveRuleChange } from "../store/rule-changes.ts";
import { activityLog } from "./activity.ts";
import { bearerVerifier, discoverJwks, type VerifyBearer } from "./auth.ts";
import { eventFeed, STREAM_MS } from "./events.ts";
import { itemDetail } from "./items.ts";
import { webhookIntake } from "./webhook.ts";

/** The API's port when PORT doesn't set one (design §10). */
export const API_PORT = 7402;

export type ApiDeps = {
  pool: pg.Pool;
  /** OIDC_ISSUER: the issuer whose discovery document names the signing keys, and every token's `iss`. */
  issuer: string;
  /** API_AUDIENCE: the `aud` every token must carry. */
  audience: string;
  /** GITHUB_WEBHOOK_SECRET, which signs GitHub's deliveries to /webhooks/github. */
  webhookSecret: string;
  /**
   * Where a check suite's delivery reads CI on a PR's head (PBI 235), and where an approved feature change request's
   * files are committed (PBI 365). Unset, the poller reads CI on its next pass, and such an approval fails.
   */
  repoHost?: RepoHost;
  /** #1137: where a check suite's delivery files the flaky tests of a re-run the worker asked for that passed. Unset, the poller files them. */
  flakyTracker?: FlakyTracker;
  /** Reads a stored transcript or report by its blob path, or null when it's missing. */
  readBlob: (path: string) => Promise<string | null>;
  /** The settings the floor reads, such as CLAUDE_TOKEN_CREATED_AT. */
  env: Record<string, string | undefined>;
  /** The time now, for the floor's token age and Run detail's durations. Defaults to the system clock. */
  now?: () => Date;
  /**
   * PBI 439: the board the owner's accepted rewrite is read from and written to, and how the item is checked again.
   * Unset, no rewrite can be accepted, and Run detail shows no "Accept rewrite".
   */
  rewrites?: RewriteDeps;
  /** #1404: the SOP, whose `models.coding` the Configuration page shows as the coding model in use while none is set. */
  sop?: { models: { coding: string } };
};

export type Api = { server: Server; stop(): Promise<void> };

/** The /v1 routes viewerApi won't answer: a blob is a stored transcript or report, and the event feed never ends. */
const VIEWER_API_REFUSED = /^\/v1\/(blobs|events)(\/|$)/;

/**
 * PBI 960: the API as the worker asks it for a route an item's "Live evidence" section names. It's the same app, built
 * in the worker's process, so it answers as the code the worker runs, and it reads the same database. It never listens
 * on a port. Every /v1 request it gets reads as a viewer's, with no token, and it answers GET only. It won't answer
 * /v1/blobs/* or /v1/events, since the answer is quoted on the item's issue. A path the browser sends to the BFF,
 * /bff/v1/*, is asked as the API's /v1/*. A path with dot segments or escapes is refused before either check, and an
 * answer that takes longer than `timeoutMs` fails.
 */
export function viewerApi(
  d: Pick<ApiDeps, "pool" | "repoHost" | "readBlob" | "env" | "now"> & Required<Pick<ApiDeps, "sop">>,
  timeoutMs = 10_000,
): (path: string) => Promise<{ status: number; body: string }> {
  const { app } = apiApp({
    ...d, issuer: "", audience: "", webhookSecret: "", verify: async () => null,
    asViewer: { id: "00000000-0000-0000-0000-000000000000", role: "viewer", product_owner: false, github_login: null },
  });
  return async (path) => {
    // The refusal below reads the path as given, and app.request would normalise dot segments and decode escapes
    // first, so "/v1/x/../blobs/..." would pass it and reach a blob. Only a path already in its normal form is asked.
    if (!cleanPath(path.split("?")[0]!)) return { status: 400, body: `The worker asks only a path in its normal form, with no dot segments or escapes, so it didn't ask ${JSON.stringify(path)}.` };
    const p = path.replace(/^\/bff\/v1\//, "/v1/");
    if (!p.startsWith("/v1/")) return { status: 404, body: `The API serves only /v1 routes, so ${JSON.stringify(path)} isn't one it answers.` };
    if (VIEWER_API_REFUSED.test(p.split("?")[0]!)) return { status: 403, body: `The worker doesn't ask ${JSON.stringify(path)} for live evidence: its answer would be quoted on the issue, or never end.` };
    // A route that answers slowly, or streams without end, mustn't stall the worker's tick.
    const signal = AbortSignal.timeout(timeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the API didn't answer ${JSON.stringify(path)} within ${timeoutMs / 1000} seconds`)), timeoutMs);
    });
    try {
      return await Promise.race([
        (async () => {
          const r = await app.request(p, { method: "GET", signal });
          return { status: r.status, body: await r.text() };
        })(),
        late,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

type User = { id: string; role: Role; product_owner: boolean; github_login: string | null };
type Env = { Bindings: Partial<HttpBindings>; Variables: { user: User } };

const FACTORY_KINDS: OverrideKind[] = ["pause", "resume", "drain", "kill", "restart", "wip"];
const ITEM_KINDS: OverrideKind[] = ["hold", "unhold", "stop_run", "requeue", "start_now", "move_up", "move_down", "unlock_scenarios"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROLES: Role[] = ["viewer", "operator", "owner"];
/** The largest webhook delivery the API reads, as today's handler in src/main.ts allows. */
export const MAX_WEBHOOK = 25 * 1024 * 1024;
/** The largest JSON body a /v1 route reads, as today's readJson allows. */
export const MAX_JSON = 1024 * 1024;

/** Thrown for a request the API refuses, answered as JSON with its status. */
class Refused extends Error {
  status: 400 | 401 | 403 | 404 | 409 | 413 | 503;
  constructor(status: Refused["status"], message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Whether `raw`, a request's path as it arrived, is the path the API routes on. Dot segments normalise to another
 * path, an encoded dot, slash or backslash would, and Hono decodes any other percent-escape before it routes, so
 * "/%761/floor" would reach /v1/floor. A malformed escape is refused too.
 */
export function cleanPath(raw: string): boolean {
  if (raw !== new URL(raw, "http://api").pathname || /%2e|%2f|%5c/i.test(raw)) return false;
  try {
    return decodeURI(raw) === raw;
  } catch {
    return false;
  }
}

/** The request's JSON object body, or a 400. */
async function body(c: Context<Env>): Promise<Record<string, unknown>> {
  let b: unknown;
  try {
    b = await c.req.json();
  } catch {
    throw new Refused(400, "the body isn't JSON");
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new Refused(400, "the body isn't a JSON object");
  return b as Record<string, unknown>;
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

function only(c: Context<Env>, role: Role, what: string): User {
  const user = c.get("user");
  if (!requireRole(user, role)) throw new Refused(403, `only ${role === "owner" ? "an owner" : "an operator"} can ${what}`);
  return user;
}

/** The API as a Hono app, with the event feed it shares between streams. */
export function apiApp(d: ApiDeps & { verify: VerifyBearer; asViewer?: User }): { app: Hono<Env>; close(): Promise<void> } {
  const now = d.now ?? (() => new Date());
  const feed = eventFeed(d.pool);
  // A copy taken now, so the Configuration page shows the env the API started with.
  const startEnv = { ...d.env };
  const app = new Hono<Env>();

  app.onError((e, c) => {
    if (e instanceof Refused) return c.json({ error: e.message }, e.status);
    console.error("API request failed:", e);
    return c.json({ error: "internal error" }, 500);
  });
  app.notFound((c) => c.json({ error: "not found" }, 404));

  // A path the API would read differently from how it arrived is refused before any route or sign-in check sees it,
  // so no request can pass as one route to a proxy and land on another here (design §05).
  app.use("*", async (c, next) => {
    if (!cleanPath((c.env?.incoming?.url ?? new URL(c.req.url).pathname).split("?")[0])) throw new Refused(400, "bad path");
    await next();
  });

  // GitHub's webhook is checked by its signature alone. It never reads a bearer token (design §03).
  // Each body is capped before it's read, so no caller can make the process hold more than the cap: a 413 instead.
  const capped = (maxSize: number, what: string) =>
    bodyLimit({ maxSize, onError: () => { throw new Refused(413, `the ${what} is over ${maxSize / (1024 * 1024)} MiB`); } });
  app.post("/webhooks/github", capped(MAX_WEBHOOK, "payload"), async (c) => {
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    const { status } = await webhookIntake({ pool: d.pool, secret: d.webhookSecret, repoHost: d.repoHost, ...(d.flakyTracker ? { flakyTracker: d.flakyTracker } : {}) }, { headers: c.req.header(), rawBody });
    return c.body(null, status);
  });

  // Every /v1 route: a valid bearer token, then the caller's row in "user", read afresh on every request.
  app.use("/v1/*", async (c, next) => {
    // Only viewerApi sets asViewer, for its copy of the app that never listens on a port.
    if (d.asViewer) {
      c.set("user", d.asViewer);
      return next();
    }
    const caller = await d.verify(c.req.header("authorization"));
    if (!caller) {
      c.header("www-authenticate", 'Bearer error="invalid_token"');
      throw new Refused(401, "a valid bearer token is required");
    }
    const user = (await d.pool.query<User>(
      `select id, role, product_owner, github_login from "user" where issuer = $1 and subject = $2`, [caller.issuer, caller.subject],
    )).rows[0];
    if (!user) throw new Refused(403, "you aren't a user of this factory");
    c.set("user", user);
    await next();
  });
  app.use("/v1/*", capped(MAX_JSON, "body"));

  app.get("/v1/floor", async (c) => {
    const at = now();
    const created = Date.parse(d.env.CLAUDE_TOKEN_CREATED_AT ?? "");
    const claudeToken = Number.isNaN(created) ? null : {
      createdAt: new Date(created).toISOString(),
      ageDays: Math.floor((at.getTime() - created) / 86_400_000),
      banner: tokenBanner(d.env, at.getTime()),
    };
    const beat = (await d.pool.query<{ ticked_at: Date }>("select ticked_at from worker_heartbeat limit 1")).rows[0];
    // The outbox rows the worker set aside after their tenth failed attempt (PBI 221), counted beside the heartbeat.
    const setAside = (await d.pool.query<{ n: number }>("select count(*)::int as n from outbox where failed_at is not null")).rows[0].n;
    // The claim keys are a Map in the dashboard's floor, which JSON can't carry, so they go as an object by item id.
    const f = await floor(d.pool, { repoHost: d.repoHost, now: at });
    return c.json({
      ...f, keys: Object.fromEntries(f.keys), canOperate: requireRole(c.get("user"), "operator"),
      claudeToken, workerHeartbeat: beat ? beat.ticked_at.toISOString() : null, outboxSetAside: setAside,
      // The API's own time, so Floor measures the heartbeat's age against a server clock and not the viewer's.
      at: at.toISOString(),
    });
  });

  app.get("/v1/phase0", async (c) => c.json({ runs: await phase0(d.pool), readinessSpend: await readinessSpend(d.pool) }));

  app.get("/v1/items/:id", async (c) => {
    const id = c.req.param("id");
    const detail = UUID.test(id) ? await itemDetail(d.pool, id, requireRole(c.get("user"), "operator"), now(), d.readBlob, {
      owner: requireRole(c.get("user"), "owner"), productOwner: c.get("user").product_owner, acceptsRewrites: !!d.rewrites,
    }, d.repoHost) : null;
    if (!detail) throw new Refused(404, "no such item");
    return c.json(detail);
  });

  app.get("/v1/blobs/*", async (c) => {
    const blob = BLOB_PATH.exec(c.req.path.slice("/v1".length));
    const stored = blob ? await d.readBlob(blob[1]) : null;
    if (stored === null) throw new Refused(404, "no such file");
    return c.body(stored, 200, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" });
  });

  // The activity log: the 100 newest events, newest first, with only what today's /activity page shows (PBI 286).
  app.get("/v1/activity", async (c) => c.json({ events: activityLog(await activity(d.pool)) }));

  // The Configuration page's settings (PBI 175): the runtime ones as the wip_policy row holds them now, and the
  // env-backed ones as the API started with them. Only the names in ENV_SETTINGS are listed, so no secret's value leaves.
  app.get("/v1/configuration", async (c) => {
    const values = await runtimeValues(d.pool);
    return c.json({
      runtime: RUNTIME_SETTINGS.map((s) => {
        const row = { key: s.key, label: s.label, value: values[s.key], editable: s.editable, clearable: s.clearable ?? false, note: s.note ?? null };
        if (s.key !== "coding_model") return row;
        // #1404: the coding model in use, the SOP's while none is set, which the page says it is.
        const shown = codingModelShown(values.coding_model, d.sop);
        return { ...row, value: shown.value, fromSop: shown.fromSop };
      }),
      env: envSettings(startEnv),
      canOperate: requireRole(c.get("user"), "operator"),
      at: now().toISOString(),
    });
  });

  // A change to one runtime setting, `{ setting, value, reason }`, checked and logged by PBI 175's and PBI 176's rules.
  // An env-backed setting's name isn't a runtime key, so it's turned down like any setting the page can't change.
  app.post("/v1/configuration", async (c) => {
    const user = c.get("user");
    if (!requireRole(user, "operator")) throw new Refused(403, "Only an operator can change the factory's settings.");
    const b = await body(c);
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const outcome = await changeSetting(d.pool, user.id, str(b.setting), str(b.value), str(b.reason), now(), d.sop);
    if (!outcome.ok) throw new Refused(400, outcome.message);
    // #1404: the SOP's own coding model, submitted while none is set, writes nothing.
    if (outcome.updates.length === 0) return c.json({ ok: true, changed: str(b.setting), notice: "Nothing changed: that's the SOP's coding model, already in use." });
    const changed = RUNTIME_SETTINGS.find((s) => s.key === outcome.updates[0].key)!;
    const cleared = changed.clearable || (changed.key === "coding_model" && outcome.updates[0].value === null);
    return c.json({ ok: true, changed: changed.key, notice: `Setting saved: ${changed.label} ${cleared ? "cleared" : "changed"}.` });
  });

  // Server-sent events, each stream ended after five minutes.
  app.get("/v1/events", async (c) => {
    // Listen first, so no event is missed between the stream opening and the LISTEN taking effect.
    await feed.listen();
    return streamSSE(c, async (stream) => {
      let end!: () => void;
      const ended = new Promise<void>((resolve) => (end = resolve));
      const off = feed.subscribe({ send: (data) => void stream.writeSSE({ data }), end });
      const timer = setTimeout(end, STREAM_MS);
      stream.onAbort(end);
      await stream.write(": open\n\n");
      await ended;
      clearTimeout(timer);
      off();
    });
  });

  // Today's rules in src/control/decisions.ts decide who may sign off or answer (design §05). The worker posts the
  // board comment from the decision's outbox row.
  app.post("/v1/items/:id/decisions", async (c) => {
    const id = c.req.param("id");
    const b = await body(c);
    const kind = b.kind as DecisionKind;
    if (!["approve", "changes", "answer"].includes(kind)) throw new Refused(400, "a decision's kind is approve, changes or answer");
    if (!UUID.test(id) || !(await d.pool.query("select 1 from item where id = $1", [id])).rowCount) throw new Refused(404, "no such item");
    const outcome = await withTx(d.pool, (tx) => decide(tx, { itemId: id, userId: c.get("user").id, kind, text: text(b.text), via: "dashboard" }));
    if (outcome === "forbidden") throw new Refused(403, "you can't make that decision");
    if (outcome === "ignored") throw new Refused(409, "that item isn't waiting for this decision");
    return c.json({ outcome });
  });

  // PBI 395: only the owner approves an item's change to the factory's own rules, and only while the item waits for it.
  // The body carries the hash of the rule changes Run detail showed, so the owner approves only what they saw.
  app.post("/v1/items/:id/rule-approval", async (c) => {
    const user = only(c, "owner", "approve a change to the factory's rules");
    const id = c.req.param("id");
    const shownHash = text((await body(c)).ruleChangesHash);
    if (!UUID.test(id)) throw new Refused(404, "no such item");
    const outcome = await withTx(d.pool, (tx) => approveRuleChange(tx, { itemId: id, userId: user.id, at: now(), shownHash }));
    if (outcome === "unknown") throw new Refused(404, "no such item");
    if (outcome === "not_waiting") throw new Refused(409, "that item isn't waiting for the owner's approval of a rule change");
    if (outcome === "stale") throw new Refused(409, "the item's rule changes changed since the page was shown, so reload it and review them again");
    console.log(`rule change: user ${user.id} approved the rule changes of item ${id}`);
    return c.json({ outcome });
  });

  // PBI 439: only the owner accepts the rewrite the factory proposed for a NotReady item, and only while it stands. The
  // body names the proposal, so a newer one isn't accepted in its place.
  app.post("/v1/items/:id/rewrite-acceptance", async (c) => {
    const user = only(c, "owner", "accept a proposed rewrite");
    const id = c.req.param("id");
    const rewriteId = text((await body(c)).rewrite);
    if (!UUID.test(id)) throw new Refused(404, "no such item");
    if (!rewriteId) throw new Refused(400, "name the proposed rewrite to accept");
    // PBI 461: a rewrite id that isn't a uuid names no proposal, so it's answered as an unknown one.
    if (!UUID.test(rewriteId)) throw new Refused(404, "no such proposed rewrite");
    if (!d.rewrites) throw new Refused(503, "the API can't edit the board, so no rewrite can be accepted");
    const out = await acceptProposedRewrite(d.pool, d.rewrites, { itemId: id, rewriteId, userId: user.id, login: user.github_login ?? undefined, at: now() });
    if (out.outcome === "refused") throw new Refused(out.status, out.text);
    console.log(`rewrite: user ${user.id} accepted the proposed rewrite of item ${id}`);
    return c.json({ outcome: "accepted" });
  });

  // PBI 365: a product owner approves or turns down a feature change request, with the same effect as the comment.
  // Approve commits the proposed files through the repo host.
  app.post("/v1/items/:id/feature-change", async (c) => {
    const id = c.req.param("id");
    const b = await body(c);
    const kind = b.decision === "approve" || b.decision === "changes" ? b.decision : null;
    if (!kind) throw new Refused(400, "a feature change decision is approve or changes");
    const user = c.get("user");
    if (!user.product_owner) throw new Refused(403, "only a product owner can approve or turn down a feature change request");
    if (!UUID.test(id) || !(await d.pool.query("select 1 from item where id = $1", [id])).rowCount) throw new Refused(404, "no such item");
    const outcome = await decideFeatureChange({ pool: d.pool, repoHost: d.repoHost },
      { itemId: id, userId: user.id, kind, text: typeof b.note === "string" ? b.note : "", via: "dashboard" });
    if (outcome === "forbidden") throw new Refused(403, "only a product owner can approve or turn down a feature change request");
    if (outcome === "ignored") throw new Refused(409, "that item isn't waiting on a feature change request");
    return c.json({ outcome });
  });

  app.post("/v1/overrides", async (c) => {
    const user = only(c, "operator", "override the factory");
    const b = await body(c);
    const kind = b.kind as OverrideKind;
    const itemId = typeof b.itemId === "string" && b.itemId ? b.itemId : null;
    const reason = text(b.reason);
    const known = itemId ? ITEM_KINDS.includes(kind) : FACTORY_KINDS.includes(kind);
    if (!known || !reason) throw new Refused(400, "an override needs a kind that fits its scope and a reason");
    // PBI 461: an item id that isn't a uuid names no item, so it's answered as an unknown one and never reaches Postgres.
    if (itemId !== null && !UUID.test(itemId)) throw new Refused(404, "no such item");
    if (kind === "wip" && !(Number.isInteger(b.value) && (b.value as number) >= 1)) throw new Refused(400, "a WIP pin's value is a whole number of at least 1");
    if (itemId) {
      const state = (await d.pool.query<{ state: string }>("select state from item where id = $1", [itemId])).rows[0]?.state;
      if (!state) throw new Refused(404, "no such item");
      if (kind === "requeue" && state !== "Failed" && state !== "Abandoned") throw new Refused(409, "only a Failed or Abandoned item can be re-queued");
      if (kind === "start_now" || kind === "move_up" || kind === "move_down") {
        const can = await selectable(d.pool, itemId, state);
        if (kind === "start_now" && !can.startable) throw new Refused(409, "only an Eligible, NotReady or Queued item, or one whose question was answered, can be started now");
        if (kind !== "start_now" && !can.movable) throw new Refused(409, "only an item in the factory queue, Queued or answered, can move up or down it");
      }
    }
    // PBI 358: an unlock applies as the API takes it, in one transaction with its override row, so the item is Queued
    // for Specify by the time the operator's page reads it again.
    if (itemId && kind === "unlock_scenarios") {
      const out = await withTx(d.pool, (tx) => unlockScenarios(tx, { itemId, userId: user.id, reason, at: now() }));
      if (out === "no_lock") throw new Refused(409, "only an item whose open run has its scenarios locked can have them unlocked");
      console.log(`override: user ${user.id} unlocked the scenarios of item ${itemId}: ${JSON.stringify(reason)}`);
      return c.json({ ok: true }, 201);
    }
    // A move takes its new rank from its neighbours in the queue, so it's worked out and logged in one go (PBI 265).
    if (itemId && (kind === "move_up" || kind === "move_down")) {
      await withTx(d.pool, (tx) => moveInQueue(tx, itemId, kind === "move_up" ? "up" : "down", { reason, createdBy: user.id }));
      console.log(`override: user ${user.id} set the ${kind} on item ${itemId}: ${JSON.stringify(reason)}`);
      return c.json({ ok: true }, 201);
    }
    await withTx(d.pool, (tx) => setOverride(tx, {
      scope: itemId ? "item" : "factory", targetId: itemId, kind, reason, createdBy: user.id, expiresAt: null,
      ...(kind === "wip" ? { value: b.value as number } : {}),
    }));
    console.log(`override: user ${user.id} set the ${itemId ? `${kind} on item ${itemId}` : `factory ${kind}`}: ${JSON.stringify(reason)}`);
    return c.json({ ok: true }, 201);
  });

  app.post("/v1/users", async (c) => {
    const owner = only(c, "owner", "add people");
    const b = await body(c);
    const issuer = text(b.issuer);
    const subject = text(b.subject);
    const role = b.role as Role;
    if (!/^https?:\/\/\S+$/.test(issuer) || !subject || !ROLES.includes(role)) throw new Refused(400, "a user needs an http or https issuer, a subject and a role");
    try {
      await d.pool.query(
        `insert into "user" (issuer, subject, email, role, product_owner, github_login, added_by) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict on constraint user_issuer_subject do update set role = excluded.role, product_owner = excluded.product_owner, github_login = excluded.github_login`,
        [issuer, subject, text(b.email) || null, role, b.product_owner === true, text(b.github_login) || null, owner.id],
      );
    } catch (e) {
      // GitHub logins are case-insensitive and belong to one user (migration 004).
      if ((e as { code?: string }).code !== "23505") throw e;
      throw new Refused(409, "another user already has that GitHub login");
    }
    return c.json({ ok: true }, 201);
  });

  return { app, close: feed.close };
}

/**
 * Reads the issuer's discovery document, then serves the API on `port`. Discovery with no jwks_uri rejects before
 * anything listens or touches the database.
 */
export async function startApi(d: ApiDeps, port: number = API_PORT): Promise<Api> {
  const jwks = await discoverJwks(d.issuer);
  const { app, close } = apiApp({ ...d, verify: bearerVerifier({ issuer: d.issuer, audience: d.audience, jwks }) });
  const server = createAdaptorServer({ fetch: app.fetch }) as Server;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "::", () => resolve());
  });
  return {
    server,
    async stop() {
      await close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Reads the API's settings from `env` and serves it on PORT, or 7402 when PORT isn't set, unless CELL_CONTROL_URL is.
 * Every setting is checked before anything connects or listens, so a missing one stops it with nothing started.
 */
export async function main(env: Record<string, string | undefined>): Promise<{ stop(): Promise<void> }> {
  loadAppKey(env);
  // The GitHub App's settings build the repo host, which reads CI on a check suite's delivery and commits an approved
  // feature change request's files (PBI 365), as the cell API and the worker build theirs.
  const names = ["FACTORY_DB_URI", "FACTORY_BLOB", "OIDC_ISSUER", "API_AUDIENCE", "GITHUB_WEBHOOK_SECRET", "GITHUB_APP_ID", "GITHUB_APP_KEY"];
  const unset = names.filter((name) => !env[name]);
  if (unset.length) throw new Error(`refusing to start the API: ${unset.join(", ")} ${unset.length === 1 ? "is" : "are"} not set`);
  const [dbUri, blob, issuer, audience, webhookSecret, appId, appKey] = names.map((name) => env[name]!);
  // An environment that names the cell API's address but no PORT was written for today's combined control plane, which
  // took its port from PORT alone. The API refuses it rather than guess a port, theirs or its own (PBI 222, PBI 283).
  if (!env.PORT && env.CELL_CONTROL_URL) throw new Error("refusing to start the API: PORT is not set, and the API doesn't take its port from CELL_CONTROL_URL");
  const port = env.PORT ? Number(env.PORT) : API_PORT;
  if (!Number.isInteger(port) || port <= 0) throw new Error(`refusing to start the API: PORT ${env.PORT} isn't a port`);

  const pool = createPool(dbUri);
  let stopSharing = () => {};
  let stopCounting = () => {};
  try {
    // #826: the API's GitHub calls, Floor's CI reads among them, are paced by the installation's rate limit too, and keep
    // to the holds GitHub announced to the worker and the cell API.
    // #1318: the requests the tracker's clients send are counted by route, and logged each hour, at a stop and at the limit.
    const counts = new GitHubRequestCounts({ process: "API", etag: GITHUB_ETAG_CACHE });
    stopCounting = counts.start();
    const limits = new GitHubRateLimits({ store: pgHoldStore(pool), counts });
    // The API has no loop of its own, so it reads the other processes' holds in the background.
    stopSharing = limits.share();
    const appFor = pacedApps(limits, appId, appKey);
    const app = jwtApp(appId, appKey);
    const { sources, installationId } = await githubSources(pool, app, env.GITHUB_PROJECT_TOKEN || null, appFor, limits);
    const repoHost = installationId === null ? missing<RepoHost>("no repo is configured") : githubRepoHost(appFor(installationId), installationId);
    // PBI 439: the owner's accepted rewrite is read from and written over the issue by the factory's App, on the one
    // Phase 0 board. Its rewrite_accepted event wakes the worker, which checks the item again at once
    // (src/worker/rechecks.ts), so recheck has nothing more to do here: the API runs no judge.
    const first = sources[0];
    const board = first?.file?.board;
    const rewrites: RewriteDeps | undefined = first && board?.editBody ? {
      readBody: async (externalId) => (await first.adapter.getItem(externalId))?.body ?? null,
      editBody: (externalId, text) => board.editBody!(externalId, text),
      recheck: async () => {},
    } : undefined;
    // #1137: flaky-test issues for the worker's own CI re-runs are filed through the same paced installation.
    const flakyTracker = installationId === null ? undefined
      : githubFlakyTracker(() => appFor(installationId).getInstallationOctokit(installationId) as unknown as Promise<GitHubClient>);
    const api = await startApi({ pool, issuer, audience, webhookSecret, repoHost, ...(flakyTracker ? { flakyTracker } : {}), rewrites, readBlob: blobReader(blob), env: { ...env }, sop }, port);
    console.log(`The orchestrator API answers on port ${port}.`);
    return {
      async stop() {
        stopSharing();
        stopCounting();
        await api.stop();
        await pool.end();
      },
    };
  } catch (e) {
    stopSharing();
    stopCounting();
    await pool.end();
    throw e;
  }
}

// A signal stops the API and exits, as the BFF does, so a coverage run (#726) gets what it ran: a process the signal
// kills outright writes no coverage. A signal is a rare event, so the API says it handles one once its handlers are set.
export const SIGNAL_LINE = "The orchestrator API stops and exits with code 0 on SIGINT or SIGTERM.";
if (import.meta.main) {
  main(process.env).then(
    (api) => {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.once(signal, () => void api.stop().finally(() => process.exit(0)));
      }
      console.log(SIGNAL_LINE);
    },
    (e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
