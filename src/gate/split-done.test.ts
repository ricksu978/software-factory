import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SPLIT_CLOSED_HEADING, SPLIT_DONE_HEADING, splitDoneComment, splitDoneKey } from "./split-done.ts";

describe("splitDoneComment", () => {
  const children = [
    { title: "Card payments", url: "https://github.com/o/r/issues/7", prNumber: 61, prUrl: "https://github.com/o/r/pull/61" },
    { title: "Bank transfers", url: "https://github.com/o/r/issues/8", prNumber: 62, prUrl: "https://github.com/o/r/pull/62" },
  ];

  test("opens with the heading and gives each child its own line with the PR that closed it", () => {
    const body = splitDoneComment(children);
    assert.ok(body.startsWith(`${SPLIT_DONE_HEADING}\n`));
    const lines = body.split("\n");
    for (const c of children) {
      const mine = lines.filter((l) => l.includes(c.title));
      assert.equal(mine.length, 1, c.title);
      assert.ok(mine[0].includes(c.url) && mine[0].includes(c.prUrl!) && mine[0].includes(`#${c.prNumber}`), mine[0]);
    }
    assert.match(body, /closes this item as completed/);
  });

  test("a Done child with no PR on record says so", () => {
    const body = splitDoneComment([{ title: "Gift cards", url: "u/9", prNumber: null, prUrl: null }]);
    assert.match(body, /\[Gift cards\]\(u\/9\), with no PR on record/);
  });

  test("its key is the parent's, so a retried poll posts no second comment", () => {
    assert.equal(splitDoneKey("12"), "split-done:12");
  });

  test("a parent with a child closed as Not Done says which, and closes as Partially Done or stays open as Not Done (PBI 451)", () => {
    const mixed = splitDoneComment([children[0], { ...children[1], final: "Not Done" }]);
    assert.ok(mixed.startsWith(`${SPLIT_CLOSED_HEADING}\n`));
    assert.match(mixed, /\[Card payments\]\(.*\), closed by \[PR #61\]/);
    assert.match(mixed, /\[Bank transfers\]\(.*\), closed as Not Done/);
    assert.match(mixed, /Partially Done, and the factory closes it as completed/);
    const none = splitDoneComment(children.map((c) => ({ ...c, final: "Not Done" as const })));
    assert.match(none, /This item is Not Done\. The factory leaves it open/);
  });

  test("a child closed by hand as completed is listed as closed by hand, with no PR link, and leaves the parent Done (PBI 426)", () => {
    const body = splitDoneComment([children[0], { title: "Payment receipts", url: "https://github.com/o/r/issues/9", prNumber: null, prUrl: null, byHand: true }]);
    assert.ok(body.startsWith(`${SPLIT_DONE_HEADING}\n`));
    const line = body.split("\n").find((l) => l.includes("Payment receipts"))!;
    assert.equal(line, "- [Payment receipts](https://github.com/o/r/issues/9), closed by hand");
    assert.doesNotMatch(body, /Not Done|Partially Done/);
    assert.match(body, /closes this item as completed/);
  });
});
