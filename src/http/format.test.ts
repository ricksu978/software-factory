import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cost, failedLine, featuresMissingLine, localTime, timeSpent, tokens, zoneFrom } from "./format.ts";

describe("tokens (PBI 189)", () => {
  test("a count under 1,000 shows as is", () => {
    for (const [n, want] of [[0, "0"], [640, "640"], [999, "999"]] as const) assert.equal(tokens(n), want);
  });
  test("thousands and millions show to 1 decimal place, rounding half up", () => {
    const cases: [number, string][] = [
      [1000, "1.0k"], [1049, "1.0k"], [1050, "1.1k"], [12750, "12.8k"], [48210, "48.2k"], [999949, "999.9k"],
      [999950, "1.0m"], [1000000, "1.0m"], [1050000, "1.1m"], [2149999, "2.1m"],
    ];
    for (const [n, want] of cases) assert.equal(tokens(n), want, String(n));
  });
});

describe("cost (PBI 189)", () => {
  test("rounds to the cent, half up, from a stored numeric or a number", () => {
    const cases: [string | number, string][] = [
      ["0.5291", "$0.53"], [0.055, "$0.06"], ["0.0550", "$0.06"], [0.005, "$0.01"], [0.0149, "$0.01"], [1.235, "$1.24"], ["1.2350", "$1.24"], ["12.995", "$13.00"], [3, "$3.00"],
    ];
    for (const [v, want] of cases) assert.equal(cost(v), want, String(v));
  });
  test("a cost above zero that rounds to nothing shows <$0.01", () => {
    for (const v of [0.0001, 0.0049, "0.0004", 0.0031, 1e-7]) assert.equal(cost(v), "<$0.01", String(v));
  });
  test("nothing spent shows $0.00", () => {
    for (const v of [0, "0", "0.0000", null]) assert.equal(cost(v), "$0.00", String(v));
  });
});

describe("timeSpent (PBI 189)", () => {
  const at = (iso: string) => new Date(iso);
  const start = at("2026-11-09T10:00:00Z");
  test("under an hour shows minutes and seconds", () => {
    assert.equal(timeSpent(start, at("2026-11-09T10:00:42Z")), "0m 42s");
    assert.equal(timeSpent(start, at("2026-11-09T10:04:07Z")), "4m 7s");
    assert.equal(timeSpent(start, at("2026-11-09T10:59:59Z")), "59m 59s");
  });
  test("an hour or more shows hours and minutes", () => {
    assert.equal(timeSpent(start, at("2026-11-09T11:00:00Z")), "1h 0m");
    assert.equal(timeSpent(start, at("2026-11-09T11:12:20Z")), "1h 12m");
    assert.equal(timeSpent(start, at("2026-11-10T12:05:00Z")), "26h 5m");
  });
  test("an end before the start shows no time spent", () => {
    assert.equal(timeSpent(start, at("2026-11-09T09:59:00Z")), "0m 0s");
  });
});

describe("localTime (PBI 189)", () => {
  test("shows the time to the minute in the zone, with summer time and the zone's own date", () => {
    assert.equal(localTime(new Date("2026-11-09T10:15:00Z"), "UTC"), "2026-11-09 10:15");
    assert.equal(localTime(new Date("2026-11-09T10:15:00Z"), "Europe/Berlin"), "2026-11-09 11:15");
    assert.equal(localTime(new Date("2026-11-09T23:30:00Z"), "Asia/Tokyo"), "2026-11-10 08:30");
    assert.equal(localTime(new Date("2026-07-15T14:00:00Z"), "America/New_York"), "2026-07-15 10:00");
    assert.equal(localTime(new Date("2026-12-15T14:00:00Z"), "America/New_York"), "2026-12-15 09:00");
    assert.equal(localTime(new Date("2026-11-09T10:15:00Z"), "Asia/Kolkata"), "2026-11-09 15:45");
    assert.equal(localTime(new Date("2026-11-09T00:05:00Z"), "UTC"), "2026-11-09 00:05");
  });
});

describe("zoneFrom (PBI 189)", () => {
  test("reads the tz cookie's IANA zone", () => {
    assert.equal(zoneFrom("a=1; tz=Europe%2FBerlin; b=2"), "Europe/Berlin");
    assert.equal(zoneFrom("tz=Asia/Tokyo"), "Asia/Tokyo");
  });
  test("no cookie, or a zone that isn't one, is UTC", () => {
    for (const h of [undefined, "", "tz=", "tz=Not%2FAZone", "tz=%E0%A4%A", "other=Europe/Berlin"]) assert.equal(zoneFrom(h), "UTC", String(h));
  });
});

test("the line for a re-queued merged item whose feature files are gone from main names them and says it stays Accepted (PBI 440)", () => {
  const line = featuresMissingLine("main", ["features/pbi-482-orders.feature"]);
  assert.match(line, /^Its feature files are no longer on main: features\/pbi-482-orders\.feature\. /);
  assert.match(line, /stays Accepted until CI passes on a main commit that has them again\.$/);
  assert.match(featuresMissingLine("main", ["a.feature", "b.feature"]), /on main: a\.feature and b\.feature\./);
});

describe("failedLine (PBI 337)", () => {
  const at = new Date("2026-11-26T09:00:00Z");
  test("a stage that ran out of retries says so, with when it failed in the viewer's zone", () => {
    assert.equal(failedLine("retries_exhausted", at, "UTC"), "Failed at 2026-11-26 09:00: a stage ran out of retries (retries_exhausted).");
    assert.equal(failedLine("retries_exhausted", at, "Europe/Berlin"), "Failed at 2026-11-26 10:00: a stage ran out of retries (retries_exhausted).");
  });
  test("a merge that failed CI on main says so", () => {
    assert.equal(failedLine("dod_failed", at, "UTC"), "Failed at 2026-11-26 09:00: CI failed on its merge to main (dod_failed).");
  });
  test("a cell that died three times in a row at one stage names the stage (PBI 549)", () => {
    assert.equal(failedLine("cell_died", at, "UTC", "green"),
      "Failed at 2026-11-26 09:00: its cell died three times in a row at the stage green (cell_died).");
    assert.equal(failedLine("cell_died", at, "UTC", null), "Failed at 2026-11-26 09:00: its cell died three times in a row at one stage (cell_died).");
  });
  test("any other way names its event, and an unknown time or event is left out", () => {
    assert.equal(failedLine("moved", at, "UTC"), "Failed at 2026-11-26 09:00 after the event moved.");
    assert.equal(failedLine(null, null, "UTC"), "Failed.");
  });
});
