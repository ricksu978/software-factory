import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { BacklogAdapter, RepoHost } from "../adapters/types.ts";
import { mirror, mirroredStatus, splitStatus, waitingNote } from "./board.ts";

describe("the board status a Split parent mirrors to (PBI 227)", () => {
  test("is the status the field map names for Split, whatever its name", () => {
    assert.equal(splitStatus({ statusFor: { Split: "Done" } }), "Done");
    assert.equal(splitStatus({ statusFor: { Split: "Split up", Done: "Done" } }), "Split up");
  });

  test("is none when the field map names no status for Split, so the board status stays as it was", () => {
    assert.equal(splitStatus({ statusFor: { Eligible: "Backlog" } }), null);
    assert.equal(splitStatus({ statusFor: { Split: null } }), null);
    assert.equal(splitStatus({ statusFor: { Split: "" } }), null);
    assert.equal(splitStatus({}), null);
    assert.equal(splitStatus(null), null);
  });
});

describe("the board status a closed item mirrors to (PBI 451)", () => {
  const fieldMap = { statusFor: { Done: "Done", Abandoned: "Dropped", "Not Done": "Not Done", InReview: "In Review" } };

  test("is its final stage's, where the field map names one", () => {
    assert.equal(mirroredStatus(fieldMap, "Abandoned", "Not Done"), "Not Done");
    assert.equal(mirroredStatus(fieldMap, "Done", "Done"), "Done");
  });

  test("is its state's when the field map names none for the final stage, or the item is open", () => {
    assert.equal(mirroredStatus(fieldMap, "Done", "Partially Done"), "Done");
    assert.equal(mirroredStatus({ statusFor: { Abandoned: "Dropped" } }, "Abandoned", "Not Done"), "Dropped");
    assert.equal(mirroredStatus(fieldMap, "Abandoned", null), "Dropped");
    assert.equal(mirroredStatus(fieldMap, "InReview", "Done"), "In Review");
    assert.equal(mirroredStatus(null, "Done", "Done"), null);
  });
});

describe("the comment a move into a wait mirrors (PBI 583)", () => {
  test("is the wait's note for a move into NeedsInput, and none for one through taken_off_board, whose question the poller posted", () => {
    assert.equal(waitingNote("NeedsInput", "blocked"), "Waiting for an answer. Reply `/answer <text>`.");
    assert.equal(waitingNote("NeedsInput", "taken_off_board"), undefined);
    assert.equal(waitingNote("InReview", "back_on_board"), undefined);
  });
});

describe("the mirror of a move through taken_off_board (PBI 583)", () => {
  test("makes no board call that needs the item on the project, since a person took it off", async () => {
    const calls: string[] = [];
    const board = new Proxy({} as BacklogAdapter, {
      get: (_t, name) => (name === "capabilities" ? { webhooks: false } : async (...args: unknown[]) => { calls.push(`${String(name)}(${args.map(String).join(", ")})`); }),
    });
    const row = {
      external_id: "583", source_id: "src", final_stage: null, field_map: { statusFor: { NeedsInput: "In Progress", InReview: "In Review" } },
      run_number: 1, branch: "factory/pbi-583-r1", pr_number: 7, pr_url: "https://github.com/o/r/pull/7", repo_url: "https://github.com/o/r",
      repo: "o/r", off_board_from: null as string | null,
    };
    const pool = { query: async (sql: string) => ({ rows: sql.includes("from item i") ? [row] : [] }) };
    const deps = { pool: pool as never, backlogFor: () => board, repoHost: {} as RepoHost };
    await mirror(deps, "item-1", "NeedsInput", "taken_off_board", { eventId: "e1", seq: "1", question: "Put it back?" });
    assert.equal(calls.length, 0, calls.join("; "));
    // A move into NeedsInput by any other event still sets the status, so the skip is this event's alone.
    await mirror(deps, "item-1", "NeedsInput", "blocked", { eventId: "e2", seq: "2" });
    assert.ok(calls.includes("setStatus(583, In Progress)"));
  });

  test("decides by the item's off-board mark: no status, and the issue's calls take its stored repo", async () => {
    const calls: string[] = [];
    const board = new Proxy({} as BacklogAdapter, {
      get: (_t, name) => (name === "capabilities" ? { webhooks: false } : async (...args: unknown[]) => { calls.push(`${String(name)}(${args.map(String).join(", ")})`); }),
    });
    const row = {
      external_id: "583", source_id: "src", final_stage: null, field_map: { statusFor: { NeedsInput: "In Progress", Abandoned: "Dropped" } },
      run_number: 1, branch: "factory/pbi-583-r1", pr_number: 7, pr_url: "https://github.com/o/r/pull/7", repo_url: "https://github.com/o/r",
      repo: "o/r", off_board_from: "InProgress",
    };
    const pool = { query: async (sql: string) => ({ rows: sql.includes("from item i") ? [row] : [] }) };
    const deps = { pool: pool as never, backlogFor: () => board, repoHost: {} as RepoHost };
    await mirror(deps, "item-1", "Abandoned", "timed_out", { eventId: "e1", seq: "1" });
    assert.deepEqual(calls, ["release(583, o/r)"]);
    calls.length = 0;
    await mirror(deps, "item-1", "NeedsInput", "reopened_question", { eventId: "e2", seq: "2", question: "Withdraw it?" });
    assert.deepEqual(calls, ["comment(583, Waiting for an answer. Reply `/answer <text>`.\n\nWithdraw it?, waiting:e2, o/r)"]);
  });
});
