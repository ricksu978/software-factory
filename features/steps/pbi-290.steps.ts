// Step definitions for features/pbi-290-bff-webhooks-and-events.feature.
//
// The scenarios run the BFF as `node src/bff/main.ts` in a child process against the test provider and the stand-in
// API, through the Background steps of PBI 288 and PBI 289 (features/steps/pbi-288.steps.ts and pbi-289.steps.ts),
// and share their context. The stand-in API (features/fixtures/pbi-289-api.ts) records each call's bytes as they
// arrived, and can hold a GET open as a stream of server-sent events that follows a scenario's plan.
// GitHub is played by a plain fetch that posts a delivery's exact bytes and headers to the BFF, with no cookie and no
// Origin, as GitHub does. The browser's event stream is a fetch with alice's session cookie whose body is read as it
// arrives, so each event's arrival time is recorded.
// Every step asserts something. A Given asserts only what it arranges, so a scenario can't pass on a precondition that
// never held.
import { After, DataTable, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { ApiCall, ApiStream, StreamPlan } from "../fixtures/pbi-289-api.ts";
import { bffHost, bffUrl, browser, ctx as shared, providerOf, stopBff, type Seen } from "./pbi-288.steps.ts";
import { ctx as forwarding } from "./pbi-289.steps.ts";
import { long } from "./pbi-8.steps.ts";
import { LEAST_LIMIT_MS, tryWaitFor, waitForSettled } from "../../src/testing/wait.ts";

/** The secret the API checks deliveries against. The stand-in doesn't check it: the API's real routes aren't built yet. */
const WEBHOOK_SECRET = "pbi-290-webhook-secret";
const WRONG_SECRET = "not-the-webhook-secret";
/** How much sooner than its time an event or the stream's end may reach the browser and still count as about then.
 * Only this lower bound holds: a busy machine can make anything late, so no step limits how late (#1210). */
const ABOUT_MS = 5_000;
/** How long, in real time, a step waits for the API's stream to close before it gives up (#1210). */
const CLOSE_WAIT_MS = 90_000;
const closeWait = { timeout: CLOSE_WAIT_MS + 30_000 };

type Delivery = { body: Buffer; headers: Record<string, string> };

type EventStream = {
  controller: AbortController;
  /** Epoch milliseconds when the browser asked for the stream, and when the BFF answered. */
  askedAt: number;
  openedAt: number;
  status: number;
  received: { event: string; at: number }[];
  ended?: { at: number; error?: string };
  /** When the browser closed the stream itself. */
  closedAt?: number;
};

type Ctx = { delivery?: Delivery; stream?: EventStream };

function ctx(world: object): Ctx {
  const w = world as { pbi290?: Ctx };
  w.pbi290 ??= {};
  return w.pbi290;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

After({ tags: "@pbi-290", ...long }, async function () {
  ctx(this).stream?.controller.abort();
  const s = shared(this);
  await stopBff(s);
  await s.provider?.stop();
  await forwarding(this).api?.stop();
});

// ---- GitHub's deliveries ----

/**
 * A delivery's JSON as GitHub writes it: its own key order, which isn't sorted, its own spacing, and a \u escape, so
 * anything that parses and writes it again changes its bytes.
 */
function githubJson(event: string, id: string, extra = ""): string {
  return (
    `{"action":"created","delivery_hint":"${id}",  "event": "${event}",` +
    `"repository":{"name":"software-factory","id":71234567,"full_name":"factory/software-factory"},` +
    `"comment":{"body":"Caf\\u00e9 r\\u00e9sum\\u00e9 \\ud83d\\ude80","user":{"login":"alice","id":4242}},` +
    `"sender":{"login":"alice" , "id":4242}${extra}}\n`
  );
}

function headersFor(event: string, id: string, contentType: string): Record<string, string> {
  return {
    "content-type": contentType,
    "user-agent": "GitHub-Hookshot/7a3c2e1",
    "x-github-event": event,
    "x-github-delivery": id,
    "x-github-hook-id": "482910",
    "x-github-hook-installation-target-type": "repository",
    "x-github-hook-installation-target-id": "71234567",
  };
}

function sign(d: Delivery, secret: string): void {
  d.headers["x-hub-signature"] = `sha1=${createHmac("sha1", secret).update(d.body).digest("hex")}`;
  d.headers["x-hub-signature-256"] = `sha256=${createHmac("sha256", secret).update(d.body).digest("hex")}`;
}

function arrange(world: object, d: Delivery, event: string, id: string): void {
  ctx(world).delivery = d;
  assert.equal(d.headers["x-github-event"], event, "the delivery doesn't name its event");
  assert.equal(d.headers["x-github-delivery"], id, "the delivery doesn't carry its id");
  assert.ok(d.body.length > 0, "the delivery has no body");
}

function delivery(world: object): Delivery {
  const d = ctx(world).delivery;
  assert.ok(d, "no GitHub delivery was arranged");
  return d;
}

function json(event: string, id: string): Delivery {
  return { body: Buffer.from(githubJson(event, id), "utf8"), headers: headersFor(event, id, "application/json") };
}

Given("a GitHub {string} delivery {string}", function (event: string, id: string) {
  arrange(this, json(event, id), event, id);
});

Given("a GitHub {string} delivery {string} whose body has GitHub's own spacing and key order", function (event: string, id: string) {
  const d = json(event, id);
  arrange(this, d, event, id);
  const text = d.body.toString("utf8");
  assert.notEqual(JSON.stringify(JSON.parse(text)), text, "the body reads the same written again, so it can't show a rewrite");
});

Given("the delivery is signed with the webhook secret", function () {
  const d = delivery(this);
  sign(d, WEBHOOK_SECRET);
  const want = `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(d.body).digest("hex")}`;
  assert.equal(d.headers["x-hub-signature-256"], want, "the delivery isn't signed with the webhook secret");
  assert.ok(d.headers["x-hub-signature"]?.startsWith("sha1="), "the delivery carries no X-Hub-Signature");
});

Given("a GitHub {string} delivery {string} signed with the wrong secret", function (event: string, id: string) {
  const d = json(event, id);
  sign(d, WRONG_SECRET);
  arrange(this, d, event, id);
  const right = `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(d.body).digest("hex")}`;
  assert.ok(d.headers["x-hub-signature-256"], "the delivery isn't signed");
  assert.notEqual(d.headers["x-hub-signature-256"], right, "the delivery is signed with the webhook secret");
});

Given("a GitHub {string} delivery {string} sent form-encoded, with its JSON in the payload field", function (event: string, id: string) {
  const payload = githubJson(event, id);
  const d: Delivery = {
    body: Buffer.from(new URLSearchParams({ payload }).toString(), "utf8"),
    headers: headersFor(event, id, "application/x-www-form-urlencoded"),
  };
  arrange(this, d, event, id);
  assert.equal(new URLSearchParams(d.body.toString("utf8")).get("payload"), payload, "the payload field doesn't hold the JSON");
});

Given("a GitHub {string} delivery {string} whose body holds bytes that aren't valid UTF-8", function (event: string, id: string) {
  const text = githubJson(event, id, `,"blob":"`);
  // The bytes go inside the "blob" string, so the rest is still GitHub's JSON: 0xff and 0xfe never appear in UTF-8,
  // and 0xc3 0x28 is a lead byte with no continuation.
  const d: Delivery = {
    body: Buffer.concat([Buffer.from(text.slice(0, -2), "utf8"), Buffer.from([0xff, 0xfe, 0xc3, 0x28, 0x80]), Buffer.from(`"}\n`, "utf8")]),
    headers: headersFor(event, id, "application/json"),
  };
  arrange(this, d, event, id);
  assert.throws(() => new TextDecoder("utf-8", { fatal: true }).decode(d.body), "the body is valid UTF-8");
});

Given("a GitHub {string} delivery {string} with a body of {int} MB", function (event: string, id: string, mb: number) {
  const size = mb * 1024 * 1024;
  const head = githubJson(event, id).slice(0, -2) + `,"padding":"`;
  const tail = `"}\n`;
  const fill = size - Buffer.byteLength(head) - Buffer.byteLength(tail);
  assert.ok(fill > 0, `${mb} MB is too small for a delivery`);
  // A repeating, varied filler, so a body cut short or with a chunk repeated doesn't match.
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let pad = "";
  for (let i = 0; pad.length < fill; i++) pad += alphabet[(i * 7 + (i >> 5)) % alphabet.length];
  const d: Delivery = {
    body: Buffer.concat([Buffer.from(head), Buffer.from(pad.slice(0, fill)), Buffer.from(tail)]),
    headers: headersFor(event, id, "application/json"),
  };
  arrange(this, d, event, id);
  assert.equal(d.body.length, size, `the body is ${d.body.length} bytes, not ${size}`);
});

Given("a GitHub {string} delivery {string} with the extra header {string} set to {string}", function (event: string, id: string, header: string, value: string) {
  const d = json(event, id);
  d.headers[header.toLowerCase()] = value;
  arrange(this, d, event, id);
  assert.equal(d.headers[header.toLowerCase()], value, `the delivery doesn't carry ${header}`);
});

// ---- The API ----

Given("the API is down", long, async function () {
  const api = forwarding(this).api;
  assert.ok(api, "no stand-in API is running");
  api.refuse();
  const answer = await fetch(new URL("/v1/ping", api.url), { signal: AbortSignal.timeout(LEAST_LIMIT_MS) }).then(
    (r) => r.status,
    () => null,
  );
  assert.ok(!api.up && answer === null, `the stand-in API still answered ${answer} at ${api.url}`);
});

const seconds = (text: string): number => {
  const m = /^(\d+)\s+seconds?$/.exec(text.trim());
  assert.ok(m, `"${text}" isn't a number of seconds`);
  return Number(m[1]) * 1000;
};

function plan(world: object, url: string, p: StreamPlan): void {
  const api = forwarding(world).api;
  assert.ok(api, "no stand-in API is running");
  api.stream(url, p);
  assert.deepEqual(api.streaming(url), p, `the stand-in API won't stream ${url} as told`);
}

Given("the API will hold {string} open and send the event {string} after {int} seconds", function (url: string, event: string, s: number) {
  plan(this, url, { events: [{ afterMs: s * 1000, event }] });
});

Given("the API will hold {string} open and send these events:", function (url: string, table: DataTable) {
  const events = table.hashes().map((r) => ({ afterMs: seconds(r.after), event: r.event }));
  assert.ok(events.length > 0, "the table lists no events");
  // #1210: the API sends each event only once alice's browser has the one before it, so each event reaching the browser
  // shows the BFF passed it on while the stream was open, however slow the machine, rather than saving them up.
  const world = this;
  const heldUntil = (previous: string) => !!ctx(world).stream?.received.some((e) => e.event === previous);
  plan(this, url, { events, heldUntil });
});

Given("the API will hold {string} open, send the event {string} after {int} seconds, and end the stream after {int} seconds", function (url: string, event: string, s: number, end: number) {
  plan(this, url, { events: [{ afterMs: s * 1000, event }], endAfterMs: end * 1000 });
});

Given("the API will hold {string} open until its caller leaves", function (url: string) {
  plan(this, url, { events: [] });
});

// ---- GitHub posting ----

async function post(world: object, path: string): Promise<void> {
  const d = delivery(world);
  const url = bffUrl(shared(world), path);
  let seen: Seen;
  try {
    const r = await fetch(url, { method: "POST", headers: d.headers, body: new Uint8Array(d.body), redirect: "manual", signal: AbortSignal.timeout(60_000) });
    seen = { url, method: "POST", status: r.status, headers: r.headers, setCookies: [], body: await r.text() };
  } catch (e) {
    seen = { url, method: "POST", status: 0, headers: new Headers(), setCookies: [], body: String(e) };
  }
  assert.notEqual(seen.status, 0, `the BFF didn't answer POST ${path}: ${seen.body}`);
  forwarding(world).last = seen;
}

When("GitHub posts the delivery to the BFF at {string}", long, async function (path: string) {
  await post(this, path);
});

When("GitHub posts the delivery to the BFF at {string} with no cookie and no Origin", long, async function (path: string) {
  const d = delivery(this);
  assert.ok(!("cookie" in d.headers) && !("origin" in d.headers), "the delivery carries a cookie or an Origin");
  await post(this, path);
});

// ---- What the API received ----

function onlyCall(world: object): ApiCall {
  const api = forwarding(world).api;
  assert.ok(api, "no stand-in API is running");
  const cs = api.calls;
  assert.equal(cs.length, 1, `the API received ${cs.length} calls: ${JSON.stringify(cs.map((x) => `${x.method} ${x.url}`))}`);
  return cs[0];
}

function sentHeader(world: object, header: string): string {
  const v = delivery(world).headers[header.toLowerCase()];
  assert.ok(v !== undefined, `GitHub sent no ${header}`);
  return v;
}

Then("that call's body is byte for byte the body GitHub sent", function () {
  const k = onlyCall(this);
  const sent = delivery(this).body;
  if (k.raw.equals(sent)) return;
  let i = 0;
  while (i < k.raw.length && i < sent.length && k.raw[i] === sent[i]) i++;
  assert.fail(`${k.method} ${k.url} carried ${k.raw.length} bytes, not the ${sent.length} GitHub sent; they differ from byte ${i}`);
});

Then("that call carried these headers with the values GitHub sent:", function (table: DataTable) {
  const k = onlyCall(this);
  const rows = table.hashes().map((r) => r.header);
  assert.ok(rows.length > 0, "the table lists no headers");
  for (const h of rows) {
    assert.equal(k.headers[h.toLowerCase()], sentHeader(this, h), `${k.method} ${k.url} didn't carry ${h} as GitHub sent it`);
  }
});

Then("that call carried the Content-Type {string}", function (type: string) {
  const k = onlyCall(this);
  assert.equal(sentHeader(this, "Content-Type"), type, `GitHub didn't send the Content-Type ${type}`);
  assert.equal(k.headers["content-type"], type, `${k.method} ${k.url} carried the Content-Type ${k.headers["content-type"]}`);
});

Then("that call carried the header {string} with the value {string}", function (header: string, value: string) {
  const k = onlyCall(this);
  assert.equal(k.headers[header.toLowerCase()], value, `${k.method} ${k.url} carried ${header}: ${k.headers[header.toLowerCase()]}`);
});

Then("that call carried no Authorization header", function () {
  const k = onlyCall(this);
  assert.equal(k.headers.authorization, undefined, `${k.method} ${k.url} carried Authorization: ${k.headers.authorization}`);
});

Then("that call didn't carry alice's access token", function () {
  const k = onlyCall(this);
  const tokens = providerOf(shared(this)).issued.filter((i) => i.user === "alice").map((i) => i.accessToken);
  assert.ok(tokens.length > 0, "the provider issued alice no access token");
  const sent = `${k.url}\n${Object.entries(k.headers).map(([h, v]) => `${h}: ${v}`).join("\n")}\n${k.body}`;
  for (const t of tokens) assert.ok(!sent.includes(t), `${k.method} ${k.url} carried alice's access token`);
});

Then("that call carried the X-Hub-Signature-256 GitHub sent", function () {
  const k = onlyCall(this);
  assert.equal(k.headers["x-hub-signature-256"], sentHeader(this, "X-Hub-Signature-256"), `${k.method} ${k.url} didn't carry GitHub's signature`);
});

// ---- The browser's event stream ----

/** Reads a stream of server-sent events as it arrives, recording each event's name and arrival time, and its end. */
async function read(s: EventStream, body: ReadableStream<Uint8Array>): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, "\n");
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const name = block.split("\n").find((l) => l.startsWith("event:"))?.slice("event:".length).trim();
        if (name) s.received.push({ event: name, at: Date.now() });
      }
    }
    s.ended = { at: Date.now() };
  } catch (e) {
    s.ended = { at: Date.now(), error: s.controller.signal.aborted ? "closed by the browser" : String((e as Error).cause ?? e) };
  }
}

When("alice's browser opens the event stream at {string}", long, async function (path: string) {
  const s = shared(this);
  const jar = browser(s, 1).cookies(bffHost);
  assert.ok(jar.size > 0, "alice's browser holds no cookies");
  const controller = new AbortController();
  const askedAt = Date.now();
  const opening = fetch(bffUrl(s, path), {
    headers: { accept: "text/event-stream", cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
    redirect: "manual",
    signal: controller.signal,
  });
  const answered = await waitForSettled(`the BFF answers GET ${path}`, opening).then(() => true, () => false);
  if (!answered) controller.abort();
  assert.ok(answered, `the BFF didn't answer GET ${path} within ${LEAST_LIMIT_MS / 1000} seconds`);
  const r = await opening;
  const stream: EventStream = { controller, askedAt, openedAt: Date.now(), status: r.status, received: [] };
  ctx(this).stream = stream;
  if (r.body) void read(stream, r.body);
  else stream.ended = { at: Date.now() };
});

When("alice's browser keeps listening for {int} seconds and then closes the stream", long, async function (s: number) {
  const st = eventStream(this);
  await sleep(Math.max(0, st.askedAt + s * 1000 - Date.now()));
  st.controller.abort();
  st.closedAt = Date.now();
  assert.ok(st.controller.signal.aborted, "the browser didn't close its stream");
});

function eventStream(world: object): EventStream {
  const s = ctx(world).stream;
  assert.ok(s, "alice's browser didn't open the event stream");
  return s;
}

/**
 * Resolves once `done` holds or the stream ends, through the shared wait helper (#1211), or once `until` (epoch
 * milliseconds) passes, but never before the helper's 60 seconds. The steps pass the time the outcome is due plus
 * LEAST_LIMIT_MS, so an outcome a busy machine makes 20 seconds late still counts (#1210). They then hold the times
 * events came at against what they expect.
 */
async function streamed(s: EventStream, what: string, done: () => boolean, until: number): Promise<void> {
  await tryWaitFor(what, () => done() || !!s.ended, { limitMs: Math.max(until - Date.now(), LEAST_LIMIT_MS) });
}

const describe = (s: EventStream) =>
  `the stream answered ${s.status}, received ${JSON.stringify(s.received.map((e) => `${e.event} at ${((e.at - s.askedAt) / 1000).toFixed(1)}s`))}` +
  (s.ended ? `, and ended at ${((s.ended.at - s.askedAt) / 1000).toFixed(1)}s${s.ended.error ? ` with ${s.ended.error}` : ""}` : "");

function apiPlan(world: object): StreamPlan {
  const api = forwarding(world).api;
  assert.ok(api, "no stand-in API is running");
  const p = api.streaming("/v1/events");
  assert.ok(p, "the API wasn't told to stream /v1/events");
  return p;
}

function apiStream(world: object): ApiStream {
  const api = forwarding(world).api;
  assert.ok(api, "no stand-in API is running");
  assert.equal(api.streams.length, 1, `the API held ${api.streams.length} streams`);
  return api.streams[0];
}

Then("alice's browser receives the event {string} after about {int} seconds", long, async function (event: string, secs: number) {
  const s = eventStream(this);
  const seen = () => s.received.find((e) => e.event === event);
  await streamed(s, `alice's browser receives "${event}"`, () => !!seen(), s.askedAt + secs * 1000 + LEAST_LIMIT_MS);
  const e = seen();
  assert.ok(e, `alice's browser didn't receive "${event}": ${describe(s)}`);
  const after = e.at - s.askedAt;
  assert.ok(after >= secs * 1000 - ABOUT_MS, `"${event}" arrived after ${(after / 1000).toFixed(1)} seconds, sooner than about ${secs}`);
  const a = apiStream(this);
  assert.ok(a.closedAt === undefined || e.at < a.closedAt, `"${event}" reached the browser only once the API's stream had closed: ${describe(s)}`);
});

Then("alice's event stream is still open after it receives {string}", long, async function (event: string) {
  const s = eventStream(this);
  const e = s.received.find((x) => x.event === event);
  assert.ok(e, `alice's browser didn't receive "${event}": ${describe(s)}`);
  await sleep(Math.max(0, e.at + 3_000 - Date.now()));
  assert.ok(!s.ended, `alice's event stream closed after "${event}": ${describe(s)}`);
});

Then("alice's browser receives each event at about the time the API sent it", long, async function () {
  const s = eventStream(this);
  const p = apiPlan(this);
  const last = Math.max(...p.events.map((e) => e.afterMs));
  await streamed(s, "alice's browser receives every event", () => s.received.length >= p.events.length, s.askedAt + last + LEAST_LIMIT_MS);
  assert.ok(p.heldUntil, "the API wasn't told to hold each event until the browser has the one before it");
  const a = apiStream(this);
  // The API sent each event only once the browser had the one before it, and never closed the stream, so every event
  // reaching the browser shows the BFF passed each on while the stream was open (#1210).
  for (const [i, planned] of p.events.entries()) {
    const out = a.sent.find((x) => x.event === planned.event);
    const got = s.received.find((x) => x.event === planned.event);
    assert.ok(got, `alice's browser didn't receive "${planned.event}"${out ? "" : ", which the API never sent"}: ${describe(s)}`);
    assert.ok(out, `alice's browser received "${planned.event}", which the API never sent`);
    assert.ok(got.at >= out.at, `"${planned.event}" reached the browser before the API sent it`);
    assert.ok(a.closedAt === undefined || got.at < a.closedAt, `"${planned.event}" reached the browser only once the API's stream had closed, by the ${a.closedBy}: ${describe(s)}`);
    const next = p.events[i + 1] && a.sent.find((x) => x.event === p.events[i + 1].event);
    if (next) assert.ok(next.at >= got.at, `the API sent "${p.events[i + 1].event}" before the browser had "${planned.event}"`);
  }
});

Then("alice's browser receives {string}, {string} and {string} in that order", long, async function (a: string, b: string, c: string) {
  const s = eventStream(this);
  const p = apiPlan(this);
  const last = Math.max(...p.events.map((e) => e.afterMs));
  await streamed(s, "alice's browser receives three events", () => s.received.length >= 3, s.askedAt + last + LEAST_LIMIT_MS);
  assert.deepEqual(s.received.map((e) => e.event), [a, b, c], describe(s));
});

Then("alice's browser receives the event {string}", long, async function (event: string) {
  const s = eventStream(this);
  const p = apiPlan(this);
  const planned = p.events.find((e) => e.event === event);
  assert.ok(planned, `the API wasn't told to send "${event}"`);
  await streamed(s, `alice's browser receives "${event}"`, () => s.received.some((e) => e.event === event), s.askedAt + planned.afterMs + LEAST_LIMIT_MS);
  assert.ok(s.received.some((e) => e.event === event), `alice's browser didn't receive "${event}": ${describe(s)}`);
});

Then("alice's event stream ends after about {int} seconds without an error", long, async function (secs: number) {
  const s = eventStream(this);
  await streamed(s, "alice's event stream ends", () => false, s.askedAt + secs * 1000 + LEAST_LIMIT_MS);
  assert.ok(s.ended, `alice's event stream hadn't ended after ${secs} seconds: ${describe(s)}`);
  assert.equal(s.ended.error, undefined, `alice's event stream ended with an error: ${describe(s)}`);
  const after = s.ended.at - s.askedAt;
  assert.ok(after >= secs * 1000 - ABOUT_MS, `alice's event stream ended after ${(after / 1000).toFixed(1)} seconds, sooner than about ${secs}`);
  // #1210: the browser's stream ends because the API ended its own, which no limit on real time can show.
  const a = apiStream(this);
  assert.equal(a.closedBy, "api", `the API's stream to the BFF was closed by the ${a.closedBy ?? "nobody"}, not ended by the API`);
  assert.ok(s.ended.at >= a.closedAt!, `alice's event stream ended before the API ended its own`);
});

Then("the API's stream to the BFF was still open after {int} seconds", function (secs: number) {
  const a = apiStream(this);
  const open = (a.closedAt ?? Date.now()) - a.openedAt;
  assert.ok(open >= secs * 1000, `the API's stream to the BFF closed after ${(open / 1000).toFixed(1)} seconds, by the ${a.closedBy}`);
});

// #1210: the API holds the stream open until its caller leaves, so the stream closing at all, by its caller, shows the
// BFF closed it. The step waits for that however long it takes in real time, and gives up only after CLOSE_WAIT_MS.
Then("the API's stream to the BFF closes once the browser has closed its own, though the API would hold it open", closeWait, async function () {
  const s = eventStream(this);
  assert.ok(s.closedAt, "alice's browser didn't close its stream");
  assert.equal(apiPlan(this).endAfterMs, undefined, "the API was told to end the stream itself");
  const a = apiStream(this);
  await tryWaitFor("the API's stream to the BFF closes", () => a.closedAt !== undefined, { limitMs: CLOSE_WAIT_MS });
  assert.ok(a.closedAt !== undefined, `the API's stream to the BFF was still open when the wait gave up, ${CLOSE_WAIT_MS / 1000} seconds after the browser closed its own`);
  assert.equal(a.closedBy, "caller", `the API's stream to the BFF was closed by the ${a.closedBy}, not by its caller, the BFF`);
  assert.ok(a.closedAt >= s.closedAt, `the API's stream to the BFF closed ${((s.closedAt - a.closedAt) / 1000).toFixed(1)} seconds before the browser closed its own`);
});
