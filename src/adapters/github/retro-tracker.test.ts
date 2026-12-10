// PBI 452: GitHub as the issue host a Retro files through.
import assert from "node:assert/strict";
import { test } from "node:test";
import { githubRetroTracker } from "./retro-tracker.ts";

type Call = { route: string; params: Record<string, unknown> };

function stub(answer: (route: string, params: Record<string, unknown>) => unknown) {
  const calls: Call[] = [];
  const client = async () => ({
    async request(route: string, params: Record<string, unknown> = {}) {
      calls.push({ route, params });
      return { data: answer(route, params) };
    },
  });
  return { calls, tracker: githubRetroTracker(client) };
}

const failing = (status: number) => Object.assign(new Error(String(status)), { status });

test("lists the issues carrying the label, open and closed, without pull requests", async () => {
  const { tracker, calls } = stub(() => [
    { number: 1, title: "a", body: null, state: "open", labels: [{ name: "retro" }] },
    { number: 2, title: "b", body: "x", state: "closed", labels: ["retro", "factory"] },
    { number: 3, title: "pr", state: "open", labels: [], pull_request: {} },
  ]);
  assert.deepEqual(await tracker.issuesWithLabel("acme/shop", "retro"), [
    { repo: "acme/shop", number: 1, title: "a", body: "", open: true, labels: ["retro"] },
    { repo: "acme/shop", number: 2, title: "b", body: "x", open: false, labels: ["retro", "factory"] },
  ]);
  assert.deepEqual(calls[0].params, { owner: "acme", repo: "shop", labels: "retro", state: "all", per_page: 100, page: 1 });
});

test("lists every open issue whatever its labels, without pull requests (PBI 547)", async () => {
  const { tracker, calls } = stub(() => [
    { number: 1, title: "a", body: null, state: "open", labels: [] },
    { number: 2, title: "b", body: "x", state: "open", labels: [{ name: "enhancement" }] },
    { number: 3, title: "pr", state: "open", labels: [], pull_request: {} },
  ]);
  assert.deepEqual(await tracker.openIssues("acme/shop"), [
    { repo: "acme/shop", number: 1, title: "a", body: "", open: true, labels: [] },
    { repo: "acme/shop", number: 2, title: "b", body: "x", open: true, labels: ["enhancement"] },
  ]);
  assert.deepEqual(calls[0].params, { owner: "acme", repo: "shop", state: "open", per_page: 100, page: 1 });
});

test("files an issue with its labels and answers its number, and comments", async () => {
  const { tracker, calls } = stub((route) => (route.startsWith("POST /repos/{owner}/{repo}/issues") ? { number: 42 } : {}));
  assert.equal(await tracker.fileIssue("acme/shop", { title: "t", body: "b", labels: ["factory", "retro"] }), 42);
  await tracker.comment("acme/shop", 300, "again");
  assert.deepEqual(calls.map((c) => c.params), [
    { owner: "acme", repo: "shop", title: "t", body: "b", labels: ["factory", "retro"] },
    { owner: "acme", repo: "shop", issue_number: 300, body: "again" },
  ]);
});

test("a missing label or file reads as null, and a label made meanwhile isn't an error", async () => {
  const { tracker } = stub((route) => {
    throw failing(route.startsWith("POST") ? 422 : 404);
  });
  assert.equal(await tracker.label("acme/shop", "retro"), null);
  assert.equal(await tracker.readFile("acme/shop", ".factory/dor.md"), null);
  await tracker.createLabel("acme/shop", { name: "retro", color: "c5def5", description: "" });
});

test("reads a label and a file at the default branch's head", async () => {
  const { tracker, calls } = stub((route) => route.includes("labels")
    ? { name: "retro", color: "c5def5", description: null }
    : { type: "file", content: Buffer.from("- [ ] x\n").toString("base64") });
  assert.deepEqual(await tracker.label("acme/shop", "retro"), { name: "retro", color: "c5def5", description: "" });
  assert.equal(await tracker.readFile("acme/shop", ".factory/dor.md"), "- [ ] x\n");
  assert.equal("ref" in calls[1].params, false);
});

test("any other failure is thrown, so the filing is tried again", async () => {
  const { tracker } = stub(() => {
    throw failing(502);
  });
  await assert.rejects(tracker.label("acme/shop", "retro"));
  await assert.rejects(tracker.createLabel("acme/shop", { name: "retro", color: "c5def5", description: "" }));
});
