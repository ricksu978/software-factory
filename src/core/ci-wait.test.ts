// #1040: when a person cancelled CI on a commit, and when the hour a cancelled run waits ends.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cancelledWaitEnds, latestCancel, PENDING_CI_CAP_MS } from "./ci-wait.ts";

describe("latestCancel", () => {
  it("is the latest finish of a cancelled check, leaving out checks that weren't cancelled or say no time", () => {
    const at = latestCancel([
      { conclusion: "cancelled", completedAt: "2026-12-06T09:00:00Z" },
      { conclusion: "cancelled", completedAt: "2026-12-06T09:02:00Z" },
      { conclusion: "success", completedAt: "2026-12-06T09:30:00Z" },
      { conclusion: "cancelled" },
      { conclusion: "cancelled", completedAt: "not a time" },
    ]);
    assert.equal(at?.toISOString(), "2026-12-06T09:02:00.000Z");
  });

  it("is null when no cancelled check says when it finished", () => {
    assert.equal(latestCancel([{ conclusion: "cancelled" }, { conclusion: "success", completedAt: "2026-12-06T09:00:00Z" }]), null);
  });
});

describe("cancelledWaitEnds", () => {
  const since = new Date("2026-12-06T09:00:00Z");
  it("counts the hour from the earlier of when the stage began waiting and when the run was cancelled", () => {
    assert.equal(cancelledWaitEnds(since, new Date("2026-12-06T09:30:00Z")).getTime(), since.getTime() + PENDING_CI_CAP_MS);
    assert.equal(cancelledWaitEnds(since, new Date("2026-12-06T08:00:00Z")).toISOString(), "2026-12-06T09:00:00.000Z");
  });

  it("counts from when the stage began waiting when the cancellation's time isn't known", () => {
    assert.equal(cancelledWaitEnds(since, null).getTime(), since.getTime() + PENDING_CI_CAP_MS);
  });
});
