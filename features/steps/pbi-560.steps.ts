// Step definitions for features/pbi-560-main-green-after-95b2b13.feature.
//
// Every step is PBI 376's: "the owner runs `npm run bdd:repeat ...`", "the script exits with code 0" and "the script
// reports that <n> of <n> runs passed". Those scenarios failed CI only now and then, so three good runs on a quiet
// machine prove nothing: they pass here by luck as often as not. So each @pbi-560 scenario runs its inner scenario
// under the timing CI met, made certain rather than left to chance. PBI560_HARSH, handed to bdd:repeat through PBI
// 376's `env`, names it. PBI 376's script passes its environment on to each run, and PBI 376's own runs of the script
// pass it on as well, so it reaches PBI 157's and PBI 435's scenarios however deep they run.
//
// - "late-notice", for PBI 376's "The takeover scenario fails when the first worker keeps working without the lock":
//   the first worker's lock client hears of its end 1.2 seconds late, the delay #386 found reproduced CI, and in that
//   time the clocks move one lock check (LOCK_CHECK_MS) on. Issue #546: PBI 376's "first-keeps-working" fault hides the
//   lock connection's end from the worker only once that end reaches the lock client as an event. A lock check that
//   falls due between Postgres ending the session and the client hearing of it isn't hidden: its query fails, or the
//   pool says the session no longer holds the lock, so the worker stops, the standby takes over, and the takeover
//   scenario the fault should break passes. On CI that window opens only some of the time; here it opens every time.
// - "slow-db", for PBI 435's 5-seconds-late takeover and its timed log scenarios: each query of the second worker's
//   reaches Postgres SLOW_MS late, as on a loaded CI runner. The first scheduler tick after a takeover runs outside a
//   timer, so the fake clocks don't wait for it, and they run out their 30 seconds in a few hundred real milliseconds.
//   On a slow database the tick hasn't launched the cell by then, as CI saw: the lock taken at 00:00:15 and no cell.
import { After, AfterStep, Before } from "@cucumber/cucumber";
import pg from "pg";
import { ctx as p157 } from "./pbi-157.steps.ts";
import { ctx as p376 } from "./pbi-376.steps.ts";
import { LOCK_CHECK_MS } from "../../src/worker/main.ts";
import { pass } from "../support/worker-clocks.ts";
import { long } from "./pbi-8.steps.ts";

const HARSH_ENV = "PBI560_HARSH";
type Harsh = "late-notice" | "slow-db";
/** How late the first worker's lock client hears of its end under "late-notice": #386's reproducing delay. */
const LATE_NOTICE_MS = 1_200;
/** How long each of the second worker's queries waits before it reaches Postgres under "slow-db". */
const SLOW_MS = 150;
/** The application_name PBI 396's start() gives the second worker's connections, which PBI 435's scenarios use. */
const SECOND_APP = /^pbi396-second-/;

/** Which timing each scenario of the feature runs its inner scenario under. */
const HARSH: Record<string, Harsh> = {
  "The scenario for a first worker that keeps working without the lock passes on each of 3 runs back to back": "late-notice",
  "The 5-seconds-late takeover scenario passes on each of 3 runs back to back": "slow-db",
  "The standby's timed takeover log scenario passes on each of 3 runs back to back": "slow-db",
};

Before({ tags: "@pbi-560" }, function ({ pickle }) {
  const harsh = HARSH[pickle.name];
  if (!harsh) throw new Error(`PBI 560 sets no timing for "${pickle.name}"`);
  p376(this).env = { ...p376(this).env, [HARSH_ENV]: harsh };
});

// ---- In the inner runs ----

const harsh = process.env[HARSH_ENV] as Harsh | undefined;

// "late-notice": the first worker's lock client hears of its end LATE_NOTICE_MS late. This hook is defined after PBI
// 376's, so its patch wraps the one the "first-keeps-working" fault makes, and the fault too hears of the end late.
type Emitting = { query: pg.Client["query"]; emit: pg.Client["emit"] };
let late: Emitting | undefined;
let held: { timer: NodeJS.Timeout; fire: () => void }[] = [];

Before({ tags: "@pbi-157" }, function () {
  if (harsh !== "late-notice" || late) return;
  const world = this;
  const proto = pg.Client.prototype as unknown as Emitting;
  late = { query: proto.query, emit: proto.emit };
  const original = late;
  const lockClients = new WeakSet<object>();
  const firstApp = () => p157(world).workers.find((w) => w.name === "first")?.app;
  process.stderr.write(`PBI560: the first worker's lock client hears of its end ${LATE_NOTICE_MS} ms late\n`);
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
    const app = (this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name;
    if (app && app === firstApp() && text.includes("pg_try_advisory_lock")) lockClients.add(this);
    return (original.query as (...a: unknown[]) => unknown).apply(this, args);
  } as pg.Client["query"];
  proto.emit = function (this: pg.Client, event: string | symbol, ...args: unknown[]) {
    if (!lockClients.has(this) || (event !== "error" && event !== "end")) return (original.emit as (...a: unknown[]) => boolean).call(this, event, ...args);
    let done = false;
    const fire = () => {
      if (done) return;
      done = true;
      (original.emit as (...a: unknown[]) => boolean).call(this, event, ...args);
    };
    held.push({ timer: setTimeout(fire, LATE_NOTICE_MS), fire });
    return true;
  } as pg.Client["emit"];
});

/** PBI 157's step that ends the first worker's lock session. */
const LOSS_STEP = "the first worker's lock connection is ended by Postgres";

// While the notice is held back, the clocks move one lock check on, so the first worker's check falls due in the window.
AfterStep({ tags: "@pbi-157", ...long }, async function ({ pickleStep }) {
  if (!late || pickleStep.text !== LOSS_STEP) return;
  await pass(this, LOCK_CHECK_MS);
});

After({ tags: "@pbi-157" }, function () {
  if (!late) return;
  const proto = pg.Client.prototype as unknown as Emitting;
  proto.query = late.query;
  proto.emit = late.emit;
  late = undefined;
  for (const h of held.splice(0)) {
    clearTimeout(h.timer);
    h.fire();
  }
});

type Patched = { query: pg.Client["query"] };
let patched: Patched | undefined;

Before({ tags: "@pbi-435" }, function () {
  if (harsh !== "slow-db" || patched) return;
  const proto = pg.Client.prototype as unknown as Patched;
  patched = { query: proto.query };
  const original = patched.query as (...a: unknown[]) => unknown;
  process.stderr.write(`PBI560: each of the second worker's queries reaches Postgres ${SLOW_MS} ms late\n`);
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const app = (this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name;
    // A Submittable, as a stream's, goes at once: its caller reads what query() hands back.
    if (!app || !SECOND_APP.test(app) || typeof (args[0] as { submit?: unknown })?.submit === "function") return original.apply(this, args);
    // The pool's queries come with a callback, and the pool reads no result from query(): they go late, answered as ever.
    if (args.some((a) => typeof a === "function")) return void setTimeout(() => original.apply(this, args), SLOW_MS);
    return new Promise((resolve) => setTimeout(resolve, SLOW_MS)).then(() => original.apply(this, args));
  } as pg.Client["query"];
});

After({ tags: "@pbi-435" }, function () {
  if (!patched) return;
  (pg.Client.prototype as unknown as Patched).query = patched.query;
  patched = undefined;
});
