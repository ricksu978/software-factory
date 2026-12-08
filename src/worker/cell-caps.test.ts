import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Run } from "../scheduler/launcher.ts";
import { dbTest, startTestDb } from "../store/test-db.ts";
import { capLine, cellCapWatch, cellsAtProcessCap, dockerCellEvents, type CellEvent } from "./cell-caps.ts";

const ID = "a".repeat(64);
const ev = (Action: string, Attributes: Record<string, string> = {}, id = ID): CellEvent => ({ Type: "container", Action, Actor: { ID: id, Attributes } });
const item = { id: "00000000-0000-4000-8000-000000000519", externalId: "519" };

describe("capLine", () => {
  test("an OOM kill names the item and its memory cap", () => {
    const line = capLine(ev("oom"), item) ?? "";
    assert.match(line, /Item #519 \(00000000-0000-4000-8000-000000000519\)/);
    assert.match(line, /hit its memory cap/);
  });

  test("a cell at its process cap names the item and its process cap, and not its memory", () => {
    const line = capLine(ev("pids-max"), item) ?? "";
    assert.match(line, /Item #519/);
    assert.match(line, /hit its process cap/);
    assert.doesNotMatch(line, /memory|OOM/i);
  });

  test("a cell that exits, is signalled or is stopped hit no cap, whatever its exit code", () => {
    for (const e of [ev("die", { exitCode: "0" }), ev("die", { exitCode: "137" }), ev("kill", { signal: "9" }), ev("stop")]) {
      assert.equal(capLine(e, item), null, e.Action);
    }
  });

  test("a cell whose item isn't known is still logged, by its container", () => {
    assert.match(capLine(ev("oom"), null) ?? "", /container aaaaaaaaaaaa.*hit its memory cap/);
  });
});

describe("cellCapWatch", dbTest, () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  before(async () => {
    db = await startTestDb();
  });
  after(async () => {
    await db.stop();
  });

  test("logs the item whose run has the cell's container as its execution name, and only for a cap", async () => {
    const s = (await db.pool.query<{ id: string }>("insert into backlog_source (adapter, url) values ('fake', gen_random_uuid()::text) returning id")).rows[0].id;
    const add = async (ext: string, exec: string) => {
      const id = (await db.pool.query<{ id: string }>("insert into item (source_id, external_id, title, state) values ($1, $2, 't', 'InProgress') returning id", [s, ext])).rows[0].id;
      await db.pool.query("insert into run (item_id, next_stage, execution_name) values ($1, 'green', $2)", [id, exec]);
      return id;
    };
    const first = await add("519", ID);
    await add("520", "b".repeat(64));
    const lines: string[] = [];
    const watch = cellCapWatch({ pool: db.pool, log: { log: () => {}, error: () => {}, warn: (l: string) => void lines.push(l) } });
    await watch.see(ev("die", { exitCode: "137" }));
    assert.deepEqual(lines, []);
    await watch.see(ev("oom", {}, ID.slice(0, 12)));
    await watch.see(ev("pids-max", {}, "b".repeat(64)));
    assert.equal(lines.length, 2);
    assert.match(lines[0], new RegExp(`Item #519 \\(${first}\\).*memory cap`));
    assert.match(lines[1], /Item #520 .*process cap/);
  });
});

describe("cellsAtProcessCap", () => {
  const docker = (pids: Record<string, number>, limit = 4096): Run => async (_f, args) => {
    if (args[0] === "ps") return { stdout: Object.keys(pids).join("\n") };
    if (args[0] === "inspect") return { stdout: args.slice(3).map((id) => `${id} ${limit}`).join("\n") };
    return { stdout: args.slice(4).map((id) => `${id} ${pids[id]}`).join("\n") };
  };

  test("reports a cell once when it reaches its cap, and again only after it dropped below", async () => {
    const atCap = new Set<string>();
    assert.deepEqual(await cellsAtProcessCap(docker({ a: 4096, b: 10 }), atCap), ["a"]);
    assert.deepEqual(await cellsAtProcessCap(docker({ a: 4096, b: 10 }), atCap), []);
    assert.deepEqual(await cellsAtProcessCap(docker({ a: 100, b: 10 }), atCap), []);
    assert.deepEqual(await cellsAtProcessCap(docker({ a: 4096, b: 10 }), atCap), ["a"]);
  });

  test("a cell with no process cap is never at it, and no cell means no docker stats", async () => {
    assert.deepEqual(await cellsAtProcessCap(docker({ a: 99999 }, 0), new Set()), []);
    const calls: string[][] = [];
    await cellsAtProcessCap(async (_f, args) => (calls.push(args), { stdout: "" }), new Set());
    assert.deepEqual(calls.map((c) => c[0]), ["ps"]);
  });
});

describe("dockerCellEvents", () => {
  test("yields Docker's OOM events and each cell at its process cap, and ends when aborted", async () => {
    const abort = new AbortController();
    const oom = JSON.stringify(ev("oom"));
    async function* oomLines() {
      yield "not json";
      yield oom;
    }
    const run: Run = async (_f, args) => {
      if (args[0] === "ps") return { stdout: "c\n" };
      if (args[0] === "inspect") return { stdout: "c 4096\n" };
      return { stdout: "c 4096\n" };
    };
    const seen: CellEvent[] = [];
    for await (const e of dockerCellEvents(abort.signal, { oomLines, run, pollMs: 5 })) {
      seen.push(e);
      if (seen.length === 2) abort.abort();
    }
    assert.deepEqual(seen.map((e) => `${e.Action} ${e.Actor.ID}`).sort(), [`oom ${ID}`, "pids-max c"]);
  });
});
