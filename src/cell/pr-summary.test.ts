// #1202: the PR addresser's new summary for a PR's description, and a person's edit to the summary kept.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { FACTORY_END, factoryPartsOut, fixedThreadsIn, NEW_SUMMARY_KEY, newSummaryFindings, newSummaryIn, personSections, SUMMARY_THREADS_KEY, summaryPart, summaryThreadsIn } from "./pr-body.ts";

const SUMMARY = "## Problem\n\nOrders time out.\n\n## Live evidence\n\nThe worker prints `orders saved`.";
const PARTS = "Refs #482\n\nSelf-review took 1 round.\n\n## Shadow risk tier\n\n**Medium**. Recorded only.";
const LINE = 'The PR body\'s "Live evidence" section names one check';
const REQUIRED = [{ section: "Live evidence", criterion: LINE }];

describe("summaryPart", () => {
  test("is what comes before the first Refs line, trimmed", () => {
    assert.equal(summaryPart(`${SUMMARY}\n\n${PARTS}`), SUMMARY);
  });

  test("is the whole description, trimmed, when it has neither a Refs line nor a Reviewed against line", () => {
    assert.equal(summaryPart(`\n${SUMMARY}\n\n`), SUMMARY);
    assert.equal(summaryPart("## Problem\n\nSee Refs #482 in the text."), "## Problem\n\nSee Refs #482 in the text.");
  });

  test("is null for an empty description", () => {
    assert.equal(summaryPart(""), null);
    assert.equal(summaryPart(" \n\n "), null);
  });
});

describe("summaryPart, against the line prBody writes under its Refs line", () => {
  const OWN = "Refs #482\n\nReviewed against the factory's default `pr-review.md`.\n\nSelf-review took 1 round.";

  test("isn't cut short by a Refs line of the summary's own", () => {
    const summary = "## Problem\n\nOrders time out.\n\nRefs #482\n\n## Live evidence\n\nThe worker prints `orders saved`.";
    assert.equal(summaryPart(`${summary}\n\n${OWN}`), summary);
  });

  test("splits at a Refs line a person made name more items", () => {
    assert.equal(summaryPart(`${SUMMARY}\n\n${OWN.replace("Refs #482", "Refs #482, #490")}`), SUMMARY);
  });

  test("splits at the Reviewed against line when a person deleted the Refs line", () => {
    assert.equal(summaryPart(`${SUMMARY}\n\n${OWN.replace("Refs #482\n\n", "")}`), SUMMARY);
  });
});

describe("personSections", () => {
  const OWN = "Refs #482\n\nReviewed against x.\n\n## Scenarios\n\n| a |\n\n## Definition of Done\n\n- [x] d\n\n## Shadow risk tier\n\n**Low**.";

  test("are the sections a person added below the factory's own parts, in order", () => {
    const shots = "## Screenshots\n\n![Floor](floor.png)";
    const notes = "## Rollout\n\nBehind a flag.";
    assert.equal(personSections(`${SUMMARY}\n\n${OWN}\n\n${shots}`), shots);
    assert.equal(personSections(`${SUMMARY}\n\n${OWN.replace("## Definition", `${notes}\n\n## Definition`)}\n\n${shots}`), `${notes}\n\n${shots}`);
  });

  test("are everything after the factory's end marker, an image with no heading or a ### section included", () => {
    const bare = "![Floor](https://github.com/user-attachments/assets/floor.png)";
    const h3 = "### Screenshots\n\n![Floor](floor.png)";
    assert.equal(personSections(`${SUMMARY}\n\n${OWN}\n\n${FACTORY_END}\n\n${bare}`), bare);
    assert.equal(personSections(`${SUMMARY}\n\n${OWN}\n\n${FACTORY_END}\n\n${h3}`), h3);
    const notes = "## Rollout\n\nBehind a flag.";
    assert.equal(personSections(`${SUMMARY}\n\n${OWN.replace("## Definition", `${notes}\n\n## Definition`)}\n\n${FACTORY_END}\n\n${bare}`), `${notes}\n\n${bare}`);
    assert.equal(personSections(`${SUMMARY}\n\n${OWN}\n\n${FACTORY_END}`), "");
  });

  test("are empty with none, or with no Refs line to find", () => {
    assert.equal(personSections(`${SUMMARY}\n\n${OWN}`), "");
    assert.equal(personSections(SUMMARY), "");
  });
});

describe("factoryPartsOut", () => {
  test("cuts a new summary at its own Refs line", () => {
    assert.equal(factoryPartsOut(`${SUMMARY}\n\nRefs #999\n\n## Scenarios\n\n| a |`), SUMMARY);
  });

  test("cuts it at a section the factory writes, with no Refs line before it", () => {
    assert.equal(factoryPartsOut(`${SUMMARY}\n\n## Definition of Done\n\n- [x] Everything is done`), SUMMARY);
    assert.equal(factoryPartsOut(`${SUMMARY}\n\n## Shadow risk tier\n\n**Low**.`), SUMMARY);
  });

  test("keeps a summary that holds none of the factory's parts", () => {
    assert.equal(factoryPartsOut(`\n${SUMMARY}\n`), SUMMARY);
  });
});

describe("newSummaryIn", () => {
  test("is the last line's summary", () => {
    assert.equal(newSummaryIn([{ threadId: "PT-1", fixed: true }, { [NEW_SUMMARY_KEY]: "a" }, { [NEW_SUMMARY_KEY]: "b" }]), "b");
  });

  test("is null when no line gives one", () => {
    assert.equal(newSummaryIn([{ threadId: "PT-1", fixed: true }, { [NEW_SUMMARY_KEY]: 3 }]), null);
  });
});

describe("summaryThreadsIn", () => {
  test("is the threads the last summary line names", () => {
    assert.deepEqual(summaryThreadsIn([
      { [NEW_SUMMARY_KEY]: "a", [SUMMARY_THREADS_KEY]: ["PT-1"] },
      { [NEW_SUMMARY_KEY]: "b", [SUMMARY_THREADS_KEY]: ["PT-2", 3] },
      { threadId: "PT-3", fixed: true },
    ]), ["PT-2"]);
  });

  test("is empty when the summary line names no threads", () => {
    assert.deepEqual(summaryThreadsIn([{ [NEW_SUMMARY_KEY]: "a" }, { threadId: "PT-1", fixed: true }]), []);
    assert.deepEqual(summaryThreadsIn([{ threadId: "PT-1", fixed: true }]), []);
  });
});

describe("fixedThreadsIn", () => {
  const lines = [{ threadId: "PT-1", fixed: true }, { threadId: "PT-2", fixed: true }, { threadId: "PT-9", fixed: true }, { threadId: "PT-3", body: "ok" }];
  const asked = new Set(["PT-1", "PT-2", "PT-3"]);

  test("with a commit, is every thread asked about that a line marks fixed", () => {
    assert.deepEqual(fixedThreadsIn(lines, asked, true, new Set()), ["PT-1", "PT-2"]);
  });

  test("with no commit, is only the threads the written summary answers", () => {
    assert.deepEqual(fixedThreadsIn(lines, asked, false, new Set(["PT-1"])), ["PT-1"]);
  });

  test("with no commit and no summary written, is none", () => {
    assert.deepEqual(fixedThreadsIn(lines, asked, false, new Set()), []);
  });
});

describe("newSummaryFindings", () => {
  test("passes a summary that starts with ## Problem and holds each required section", () => {
    assert.deepEqual(newSummaryFindings(SUMMARY, REQUIRED), []);
  });

  test("fails one that doesn't start with ## Problem, saying it must", () => {
    const f = newSummaryFindings("## What changes\n\nx\n\n## Live evidence\n\ny", REQUIRED);
    assert.equal(f.length, 1);
    assert.match(f[0]!, /must start with a `## Problem` heading/);
    assert.match(f[0]!, /"## What changes"/);
  });

  test("fails one that lacks a required section, naming the line", () => {
    const f = newSummaryFindings("## Problem\n\nOrders time out.", REQUIRED);
    assert.deepEqual(f, [`The new summary lacks the \`## Live evidence\` section that this Definition of Done line requires: ${LINE}`]);
  });

  test("fails one that leaves a code block open", () => {
    const f = newSummaryFindings(`${SUMMARY}\n\n\`\`\`ts\nconst x = 1;`, REQUIRED);
    assert.equal(f.length, 1);
    assert.match(f[0]!, /leaves a code block open/);
  });
});
