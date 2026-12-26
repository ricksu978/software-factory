import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkChange, codingModelShown, envSettings, type RuntimeValues } from "./configuration.ts";

const policy: RuntimeValues = {
  mode: "fixed", wip_min: "1", wip_max: "3", current_wip: "1", review_capacity: "3", usage_reserve: "0.7", daily_budget: "25", usage_pause: null, effort: "medium", coding_model: null,
};

const why = "Two more reviewers are in.";
const at = new Date("2026-11-13T12:00:00Z");

describe("checkChange", () => {
  test("takes each of the five efforts with a reason, and turns down any other value, an empty one included (PBI 319)", () => {
    for (const e of ["low", "medium", "high", "xhigh", "max"]) {
      assert.deepEqual(checkChange(policy, "effort", e, why), { ok: true, reason: why, updates: [{ key: "effort", column: "effort", value: e }] });
    }
    for (const e of ["", "  ", "HIGH", "minimal", "none", "3"]) {
      assert.deepEqual(checkChange(policy, "effort", e, why), { ok: false, status: 400, message: "Effort must be one of low, medium, high, xhigh or max." });
    }
    assert.deepEqual(checkChange(policy, "effort", "high", " "), { ok: false, status: 400, message: "Give a reason for the change." });
  });

  test("takes a model ID with a reason, and turns down anything else with the rule it broke (#1404)", () => {
    const rule = "A model ID starts with claude- and holds only lowercase letters, digits and hyphens.";
    assert.deepEqual(checkChange(policy, "coding_model", " claude-opus-5-6 ", why), { ok: true, reason: why, updates: [{ key: "coding_model", column: "coding_model", value: "claude-opus-5-6" }] });
    for (const v of ["gpt-5", "Claude-opus-5-6", "claude-Opus-5-6", "claude_opus_5_6", "claude-opus 5.6", "claude-opus-5.6", "opus"]) {
      assert.deepEqual(checkChange(policy, "coding_model", v, why), { ok: false, status: 400, message: rule }, v);
    }
    assert.deepEqual(checkChange(policy, "coding_model", "claude-opus-5-6", ""), { ok: false, status: 400, message: "Give a reason for the change." });
  });

  test("clears a set coding model with a reason, and turns down a clear with none set or with no reason (#1404)", () => {
    const set = { ...policy, coding_model: "claude-opus-5-6" };
    assert.deepEqual(checkChange(set, "coding_model", "", why), { ok: true, reason: why, updates: [{ key: "coding_model", column: "coding_model", value: null }] });
    assert.deepEqual(checkChange(set, "coding_model", "", " "), { ok: false, status: 400, message: "Give a reason for the change." });
    assert.deepEqual(checkChange(policy, "coding_model", "", why), { ok: false, status: 400, message: "There's no coding model set to clear." });
  });

  test("saves nothing when the SOP's own coding model is submitted while none is set, so the setting keeps following the SOP (#1404)", () => {
    const sop = { models: { coding: "claude-opus-5-5" } };
    assert.deepEqual(checkChange(policy, "coding_model", " claude-opus-5-5 ", why, new Date(), sop), { ok: true, reason: why, updates: [] });
    assert.deepEqual(checkChange(policy, "coding_model", "claude-opus-5-6", why, new Date(), sop), { ok: true, reason: why, updates: [{ key: "coding_model", column: "coding_model", value: "claude-opus-5-6" }] });
    const set = { ...policy, coding_model: "claude-opus-5-6" };
    assert.deepEqual(checkChange(set, "coding_model", "claude-opus-5-5", why, new Date(), sop), { ok: true, reason: why, updates: [{ key: "coding_model", column: "coding_model", value: "claude-opus-5-5" }] });
  });

  test("shows the SOP's coding model while none is set (#1404)", () => {
    const sop = { models: { coding: "claude-opus-5-5" } };
    assert.deepEqual(codingModelShown(null, sop), { value: "claude-opus-5-5", fromSop: true });
    assert.deepEqual(codingModelShown("claude-opus-5-6", sop), { value: "claude-opus-5-6", fromSop: false });
    assert.deepEqual(codingModelShown(null), { value: null, fromSop: false });
  });

  test("takes a change that keeps every rule, with its reason trimmed", () => {
    assert.deepEqual(checkChange(policy, "review_capacity", "5", ` ${why} `), { ok: true, reason: why, updates: [{ key: "review_capacity", column: "review_capacity", value: 5 }] });
    assert.deepEqual(checkChange(policy, "usage_reserve", "0.8", why), { ok: true, reason: why, updates: [{ key: "usage_reserve", column: "usage_reserve_at", value: 0.8 }] });
    assert.deepEqual(checkChange(policy, "current_wip", "3", why), { ok: true, reason: why, updates: [{ key: "current_wip", column: "current_wip", value: 3 }] });
  });

  test("takes a usage reserve at either end of 0 to 1", () => {
    for (const [raw, value] of [["0", 0], ["1", 1], ["1.0", 1], [".5", 0.5]] as const) {
      const c = checkChange(policy, "usage_reserve", raw, why);
      assert.ok(c.ok, raw);
      assert.equal(c.updates[0].value, value);
    }
  });

  test("clears the daily budget on an empty value", () => {
    assert.deepEqual(checkChange(policy, "daily_budget", " ", why), { ok: true, reason: why, updates: [{ key: "daily_budget", column: "daily_budget", value: null }] });
  });

  test("turns down a change with no reason, or one of only spaces", () => {
    for (const reason of [undefined, "", "   \n\t"]) {
      const c = checkChange(policy, "review_capacity", "5", reason);
      assert.ok(!c.ok, JSON.stringify(reason));
      assert.equal(c.status, 400);
      assert.equal(c.message, "Give a reason for the change.");
    }
  });

  test("names the broken rule before a missing reason", () => {
    const c = checkChange(policy, "review_capacity", "0");
    assert.ok(!c.ok && c.message === "Review capacity must be a whole number of at least 1.");
  });

  test("moves the current WIP into a new WIP range", () => {
    const raised = checkChange(policy, "wip_min", "2", why);
    assert.ok(raised.ok);
    assert.deepEqual(raised.updates.map((u) => [u.key, u.value]), [["wip_min", 2], ["current_wip", 2]]);
    const lowered = checkChange({ ...policy, current_wip: "3" }, "wip_max", "2", why);
    assert.ok(lowered.ok);
    assert.deepEqual(lowered.updates.map((u) => [u.key, u.value]), [["wip_max", 2], ["current_wip", 2]]);
  });

  test("turns down a value that breaks a rule, with the rule", () => {
    const message = (key: string, value: string) => {
      const c = checkChange(policy, key, value, why);
      assert.ok(!c.ok, `${key}=${value} was taken`);
      assert.equal(c.status, 400);
      return c.message;
    };
    assert.equal(message("wip_min", "0"), "WIP minimum must be a whole number of at least 1.");
    assert.equal(message("wip_min", "4"), "WIP minimum can't be more than WIP maximum.");
    assert.equal(message("wip_max", "2.5"), "WIP maximum must be a whole number of at least 1.");
    assert.equal(message("current_wip", "5"), "Current WIP must be a whole number from WIP minimum to WIP maximum.");
    assert.equal(message("review_capacity", "many"), "Review capacity must be a whole number of at least 1.");
    assert.equal(message("review_capacity", "99999999999"), "Review capacity must be a whole number of at least 1.");
    assert.equal(message("current_wip", "1.5"), "Current WIP must be a whole number from WIP minimum to WIP maximum.");
    assert.equal(message("current_wip", "-1"), "Current WIP must be a whole number from WIP minimum to WIP maximum.");
    assert.equal(message("review_capacity", "-2"), "Review capacity must be a whole number of at least 1.");
    for (const v of ["1.5", "1.01", "-0.1", "half", ""]) assert.equal(message("usage_reserve", v), "Usage reserve must be a number from 0 to 1.");
    assert.equal(message("daily_budget", "-10"), "Daily budget must be more than 0, or left empty for none.");
  });

  test("clears an active usage pause, with a reason (PBI 178)", () => {
    const paused = { ...policy, usage_pause: "2026-11-14T09:00:00Z" };
    assert.deepEqual(checkChange(paused, "usage_pause", " ", ` ${why} `, at), { ok: true, reason: why, updates: [{ key: "usage_pause", column: "usage_paused_until", value: null }] });
    const noReason = checkChange(paused, "usage_pause", "", undefined, at);
    assert.ok(!noReason.ok && noReason.message === "Give a reason for the change.");
  });

  test("turns down a clear with no usage pause, and any value but empty for the usage pause", () => {
    const none = checkChange(policy, "usage_pause", "", why, at);
    assert.ok(!none.ok && none.status === 400 && none.message === "There's no usage pause to clear.");
    for (const until of ["2026-11-13T11:00:00Z", "2026-11-13T12:00:00Z"]) {
      const expired = checkChange({ ...policy, usage_pause: until }, "usage_pause", "", why, at);
      assert.ok(!expired.ok && expired.status === 400 && expired.message === "There's no usage pause to clear.", `a pause that ran out at ${until} is no pause`);
    }
    const paused = { ...policy, usage_pause: "2026-11-14T09:00:00Z" };
    for (const p of [paused, policy]) {
      const set = checkChange(p, "usage_pause", "2026-12-01T00:00:00Z", why, at);
      assert.ok(!set.ok && set.status === 400 && set.message === "The usage pause can only be cleared.");
    }
  });

  test("refuses a setting the factory sets itself, an env-backed one and an unknown one", () => {
    for (const key of ["mode", "GITHUB_APP_ID", "nope"]) {
      const c = checkChange(policy, key, "1", why);
      assert.ok(!c.ok && c.message === "That setting can't be changed from the page.", key);
    }
  });
});

describe("envSettings", () => {
  test("lists the non-secret settings, with an unset or empty one as null, and never a secret", () => {
    const env = {
      FACTORY_ENV: "local", FACTORY_KILL: "", GITHUB_APP_ID: "123456",
      GITHUB_APP_KEY: "k", GITHUB_PROJECT_TOKEN: "t", CLAUDE_CODE_OAUTH_TOKEN: "o", FACTORY_DB_URI: "u", FACTORY_BLOB: "b", CELL_SECRET: "c", GITHUB_WEBHOOK_SECRET: "w",
    };
    const shown = envSettings(env);
    assert.equal(shown.find((s) => s.key === "FACTORY_ENV")?.value, "local");
    assert.equal(shown.find((s) => s.key === "GITHUB_APP_ID")?.value, "123456");
    assert.equal(shown.find((s) => s.key === "FACTORY_KILL")?.value, null);
    assert.equal(shown.find((s) => s.key === "CELL_BLOB_HOST")?.value, null);
    for (const secret of ["GITHUB_APP_KEY", "GITHUB_PROJECT_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "FACTORY_DB_URI", "FACTORY_BLOB", "CELL_SECRET", "GITHUB_WEBHOOK_SECRET"]) {
      assert.ok(!shown.some((s) => s.key === secret), secret);
    }
  });

  test("doesn't list FACTORY_RESTART_WAIT_MINUTES, which no longer does anything (PBI 300)", () => {
    assert.ok(!envSettings({ FACTORY_RESTART_WAIT_MINUTES: "5" }).some((s) => s.key === "FACTORY_RESTART_WAIT_MINUTES"));
  });
});
