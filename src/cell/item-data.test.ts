import { test } from "node:test";
import assert from "node:assert/strict";
import { itemData } from "./item-data.ts";
import { TESTS_PER_CHECK } from "../scheduler/main-break.ts";

test("an item that isn't a red main's bug item gets only its title and tagged criteria (#996)", () => {
  assert.deepEqual(itemData({ title: "Totals", acceptanceCriteria: ["a", "b"] }), {
    title: "Totals", acceptanceCriteria: [{ tag: "@ac-1", text: "a" }, { tag: "@ac-2", text: "b" }],
  });
});

test("an empty list of failed checks adds nothing (#996)", () => {
  assert.deepEqual(itemData({ title: "T", acceptanceCriteria: ["a"], redMainChecks: [] }), { title: "T", acceptanceCriteria: [{ tag: "@ac-1", text: "a" }] });
});

test("a red main's bug item's data holds each failed check's name, URL and failing tests after its criteria (#996)", () => {
  const data = itemData({ title: "T", acceptanceCriteria: ["every check below passes"], redMainChecks: [
    { name: "test", url: "https://github.com/acme/widgets/runs/901", tests: ["parses the config"] },
    { name: "lint", url: "https://github.com/acme/widgets/runs/903", tests: [] },
  ] });
  assert.deepEqual(Object.keys(data), ["title", "acceptanceCriteria", "failedChecks"]);
  assert.deepEqual(data.failedChecks, [
    { name: "test", url: "https://github.com/acme/widgets/runs/901", failingTests: ["parses the config"] },
    { name: "lint", url: "https://github.com/acme/widgets/runs/903", failingTests: [] },
  ]);
});

test("a check with more than TESTS_PER_CHECK failing tests lists the first ones and counts the rest, as the item's body does (#996)", () => {
  const tests = Array.from({ length: 21 }, (_, i) => `test ${i + 1}`);
  const data = itemData({ title: "T", acceptanceCriteria: ["a"], redMainChecks: [{ name: "test", url: "https://github.com/acme/widgets/runs/901", tests }] });
  assert.equal(TESTS_PER_CHECK, 20);
  assert.deepEqual(data.failedChecks, [{ name: "test", url: "https://github.com/acme/widgets/runs/901", failingTests: tests.slice(0, 20), moreFailingTests: 1 }]);
});

test("a check with exactly TESTS_PER_CHECK failing tests lists them all and counts none (#996)", () => {
  const tests = Array.from({ length: 20 }, (_, i) => `test ${i + 1}`);
  const data = itemData({ title: "T", acceptanceCriteria: ["a"], redMainChecks: [{ name: "test", url: "u", tests }] });
  assert.deepEqual(data.failedChecks, [{ name: "test", url: "u", failingTests: tests }]);
});
