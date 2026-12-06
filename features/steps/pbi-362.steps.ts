// Step definitions for features/pbi-362-failed-record-repeats-no-board-call.feature. The scenarios reuse PBI 218's,
// PBI 219's, PBI 220's and PBI 221's database, boards, items, moves, worker and clock steps, and add a record of a board
// call that can't be written, and the log.
//
// "The factory can't record that the board's <call> on item #11 took place" puts a trigger on `outbox_effect` that
// refuses every record of that call for any of the item's outbox rows, so the board call itself goes through and only
// its record fails, however the worker writes it. The refusal names neither the call nor a record, so it can't make a
// line in the log read as one about a record. The trigger and its table go when the scenario ends.
//
// The log is what the factory writes to the console while the scenario runs: each line of console.error, console.warn
// and console.log, caught from the first step to the last. A line is about the item when it names the item's id or
// "item #11". It says the record of a call failed when it names the call, says "record" and says "fail". It says the call
// itself failed when it names the call and says "fail" but says nothing of a record.
import { After, Before, Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { CONSUMER } from "../../src/store/outbox.ts";
import { item, outbox } from "./pbi-218.steps.ts";
import { ctx as p219, MAIN } from "./pbi-219.steps.ts";
import { long, need } from "./pbi-8.steps.ts";

type Ctx = { lines: string[]; restore: (() => void) | null };

function ctx(world: object): Ctx {
  const w = world as { pbi362?: Ctx };
  w.pbi362 ??= { lines: [], restore: null };
  return w.pbi362;
}

const pool = () => need().pool;
const num = (issue: string) => issue.replace(/^#/, "");

const text = (a: unknown) => (a instanceof Error ? (a.stack ?? a.message) : typeof a === "string" ? a : JSON.stringify(a) ?? String(a));

Before({ tags: "@pbi-362" }, function () {
  const c = ctx(this);
  const methods = ["error", "warn", "log"] as const;
  const was = methods.map((m) => console[m]);
  for (const [i, m] of methods.entries()) {
    console[m] = (...args: unknown[]) => {
      c.lines.push(...args.map(text).join(" ").split("\n"));
      was[i](...args);
    };
  }
  c.restore = () => methods.forEach((m, i) => (console[m] = was[i]));
});

// PBI 219's After closes the servers its steps start only for its own tag, so this closes them here, with the log and
// the refusal of records.
After({ tags: "@pbi-362" }, async function () {
  ctx(this).restore?.();
  for (const close of p219(this).closers.reverse()) await close();
  await pool().query("drop trigger if exists pbi362_unrecordable on outbox_effect; drop function if exists pbi362_unrecordable(); drop table if exists pbi362_unrecordable");
});

// ---- the record of a board call ----

Given("the factory can't record that the board's {string} call on item {string} took place", long, async function (call: string, issue: string) {
  const id = await item(this, issue, MAIN);
  await pool().query("create table if not exists pbi362_unrecordable (item_id uuid not null, effect text not null)");
  await pool().query(`create or replace function pbi362_unrecordable() returns trigger language plpgsql as $$
    begin
      if exists (select from outbox o join pbi362_unrecordable u on u.item_id = o.item_id where o.seq = new.seq and u.effect = new.effect) then
        raise exception 'pbi-362: the outbox_effect write is refused';
      end if;
      return new;
    end $$`);
  await pool().query(
    "drop trigger if exists pbi362_unrecordable on outbox_effect; create trigger pbi362_unrecordable before insert or update on outbox_effect for each row execute function pbi362_unrecordable()",
  );
  await pool().query("insert into pbi362_unrecordable (item_id, effect) values ($1, $2)", [id, call]);
});

// ---- the log ----

async function aboutItem(world: object, issue: string): Promise<string[]> {
  const id = await item(world, issue, MAIN);
  const named = new RegExp(`\\bitem #?${num(issue)}\\b`);
  return ctx(world).lines.filter((l) => l.includes(id) || named.test(l));
}

const names = (line: string, call: string) => new RegExp(`\\b${call}\\b`).test(line);
const fails = (line: string) => /\bfail/i.test(line);
const record = (line: string) => /\brecord/i.test(line);

Then("the log says recording the {string} call failed for item {string}", long, async function (call: string, issue: string) {
  const lines = await aboutItem(this, issue);
  const found = lines.filter((l) => names(l, call) && fails(l) && record(l));
  assert.ok(found.length > 0, `no line in the log says recording ${call} failed for item ${issue}:\n${lines.join("\n")}`);
});

Then("the log says the {string} call failed for item {string}", long, async function (call: string, issue: string) {
  const lines = await aboutItem(this, issue);
  const found = lines.filter((l) => names(l, call) && fails(l) && !record(l));
  assert.ok(found.length > 0, `no line in the log says ${call} failed for item ${issue}:\n${lines.join("\n")}`);
});

Then("the log has no line saying the {string} call itself failed for item {string}", long, async function (call: string, issue: string) {
  const lines = await aboutItem(this, issue);
  const found = lines.filter((l) => names(l, call) && fails(l) && !record(l));
  assert.deepEqual(found, [], `the log says ${call} itself failed for item ${issue}`);
});

// ---- the outbox ----

Then("the outbox holds no board mirror row for item {string}", long, async function (issue: string) {
  const id = await item(this, issue, MAIN);
  const left = (await outbox()).filter((r) => r.consumer === CONSUMER.boardMirror && r.item_id === id);
  assert.deepEqual(left, [], `the outbox holds ${left.length} board mirror rows for item ${issue}`);
});
