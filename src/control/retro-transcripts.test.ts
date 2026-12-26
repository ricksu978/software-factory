// #1052: the Retro reads each stage attempt's stored transcript as a digest, and the commits the branch gained.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { branchCommitLine } from "../adapters/github/repo-host.ts";
import { BRIEF_TYPE } from "../agent/brief.ts";
import { removeCredentials, REMOVED } from "../core/credentials.ts";
import { gitBranchCommits } from "./retro-commits.ts";
import {
  digestLimits, digestSize, retroPrompt, transcriptDigest, transcriptEntries, trimDigest, RETRO_DIGESTS_LIMIT, TRANSCRIPT_DIGEST_LIMIT,
} from "./retro.ts";

const assistant = (content: object[], timestamp?: string) => JSON.stringify({ type: "assistant", ...(timestamp ? { timestamp } : {}), message: { id: "m", content } });

describe("removeCredentials", () => {
  test("takes each known credential shape out, and leaves ordinary text and a commit sha alone", () => {
    const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const hex = "ab".repeat(32);
    const cases = [
      `ghs_${"A1b2".repeat(9)}`, `ghp_${"x".repeat(36)}`, `github_pat_${"A_1".repeat(20)}`, `sk-ant-api03-${"k".repeat(40)}`,
      `${uuid}.3.${hex}`, hex,
    ];
    for (const c of cases) assert.equal(removeCredentials(`token=${c} next`), `token=${REMOVED} next`, c);
    assert.equal(removeCredentials("DefaultEndpointsProtocol=https;AccountName=a;AccountKey=abc+/=xyz==;EndpointSuffix=x"), `DefaultEndpointsProtocol=https;AccountName=a;AccountKey=${REMOVED};EndpointSuffix=x`);
    assert.equal(removeCredentials('curl -H "Authorization: token abcdef123456" x'), `curl -H "Authorization: token ${REMOVED}" x`);
    assert.equal(removeCredentials("Bearer eyJhbGciOi.payload.sig"), `Bearer ${REMOVED}`);
    assert.equal(removeCredentials("git clone https://x-access-token:s3cret@github.com/o/r"), `git clone https://${REMOVED}@github.com/o/r`);
    const plain = `Ran the token generation tests on ${"a".repeat(40)} at https://github.com/o/r`;
    assert.equal(removeCredentials(plain), plain);
  });

  test("a token in a command stays out of the Retro's prompt", () => {
    const token = `ghs_${"A1b2".repeat(9)}`;
    const line = assistant([{ type: "tool_use", id: "t", name: "Bash", input: { command: `curl -H "Authorization: Bearer ${token}" https://api.github.com/user` } }], "2026-12-20T10:00:00Z");
    const prompt = retroPrompt("Checkout", [{ stage: "green", record: "green attempt 1 transcript", digest: transcriptDigest(line).entries }]);
    assert.ok(!prompt.includes(token), prompt.split("\n").find((l) => l.includes(token)) ?? "");
    assert.match(prompt, /Never quote a credential/);
  });

  test("a stateless installation token, ghs_<app id>_<JWT>, is removed whole", () => {
    const long = `ghs_123456_eyJhbGciOiJSUzI1NiJ9.${"aB3-_".repeat(20)}.${"Zz9_-".repeat(20)}`;
    assert.equal(removeCredentials(`GH_TOKEN=${long} gh api user`), `GH_TOKEN=${REMOVED} gh api user`);
  });

  test("a token on its own line of another tool's input is removed", () => {
    const token = `ghs_${"A1b2".repeat(9)}`;
    const hex = "cd".repeat(32);
    const [e] = transcriptEntries(assistant([{ type: "tool_use", id: "t", name: "Write", input: { file_path: "a.txt", content: `token:\n${token}\n${hex}\n` } }]));
    assert.ok(!e.text.includes(token), e.text);
    assert.ok(!e.text.includes(hex), e.text);
    assert.equal(e.text, `Write {"file_path":"a.txt","content":"token:\\n${REMOVED}\\n${REMOVED}\\n"}`);
  });
});

describe("transcriptDigest", () => {
  test("holds each agent message's text and each tool call's command, in order, each with its time", () => {
    const jsonl = [
      JSON.stringify({ type: BRIEF_TYPE, prompt: "Do it" }),
      JSON.stringify({ type: "system", subtype: "init" }),
      assistant([{ type: "text", text: "Running the tests." }], "2026-12-20T10:00:00Z"),
      assistant([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }], "2026-12-20T10:00:05Z"),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }),
      assistant([{ type: "tool_use", id: "t2", name: "Read", input: { file_path: "a.ts" } }]),
      "not json",
      "",
    ].join("\n");
    assert.deepEqual(transcriptDigest(jsonl), {
      left: 0,
      entries: [
        { kind: "agent message", text: "Running the tests.", at: "2026-12-20T10:00:00.000Z" },
        { kind: "tool call", text: "npm test", at: "2026-12-20T10:00:05.000Z" },
        { kind: "tool call", text: 'Read {"file_path":"a.ts"}', at: null },
      ],
    });
  });

  test("a long transcript is cut to the limit and keeps its first and last entries, in order", () => {
    const lines = Array.from({ length: 1000 }, (_, i) => assistant([{ type: "text", text: `${i === 0 ? "FIRST" : i === 999 ? "LAST" : "mid"} ${"x".repeat(500)}` }]));
    const d = transcriptDigest(lines.join("\n"));
    assert.ok(d.entries.reduce((n, e) => n + e.text.length, 0) <= TRANSCRIPT_DIGEST_LIMIT);
    assert.ok(d.entries[0].text.startsWith("FIRST"));
    assert.ok(d.entries.at(-1)!.text.startsWith("LAST"));
    assert.equal(d.entries.length + d.left, 1000);
    assert.ok(d.left > 0);
  });

  test("one long entry is cut, so it can't fill the digest", () => {
    const d = transcriptDigest(assistant([{ type: "text", text: "y".repeat(TRANSCRIPT_DIGEST_LIMIT * 2) }]));
    assert.equal(d.entries.length, 1);
    assert.ok(d.entries[0].text.length < TRANSCRIPT_DIGEST_LIMIT / 2);
  });
});

describe("the digests' total budget", () => {
  test("digestLimits keeps a small digest whole and shares the rest equally, within the total and the per-digest limit", () => {
    assert.deepEqual(digestLimits([1_000, 90_000, 90_000], 61_000), [1_000, 30_000, 30_000]);
    assert.deepEqual(digestLimits([1_000, 90_000]), [1_000, TRANSCRIPT_DIGEST_LIMIT]);
    const many = digestLimits(Array.from({ length: 60 }, () => 100_000));
    assert.ok(many.reduce((n, l) => n + l, 0) <= RETRO_DIGESTS_LIMIT);
    assert.deepEqual(digestLimits([]), []);
  });

  test("many long transcripts' digests hold no more than the total between them, and each keeps its first and last entries", () => {
    const lines = Array.from({ length: 400 }, (_, i) => assistant([{ type: "text", text: `${i === 0 ? "FIRST" : i === 399 ? "LAST" : "mid"} ${"x\n".repeat(1500)}` }], "2026-12-20T10:00:00Z"));
    const entries = transcriptEntries(lines.join("\n"));
    const all = Array.from({ length: 60 }, () => entries);
    const limits = digestLimits(all.map(digestSize));
    const digests = all.map((e, i) => trimDigest(e, limits[i]));
    assert.ok(digests.reduce((n, d) => n + digestSize(d.entries), 0) <= RETRO_DIGESTS_LIMIT);
    for (const d of digests) {
      assert.ok(d.entries[0].text.startsWith("FIRST"));
      assert.ok(d.entries.at(-1)!.text.startsWith("LAST"));
      assert.ok(d.shortened);
      assert.equal(d.entries.length + d.left, 400);
    }
    const prompt = retroPrompt("Checkout", digests.map((d, i) => ({ stage: "green", record: `green attempt ${i + 1} transcript`, digest: d.entries })));
    assert.ok(prompt.length < RETRO_DIGESTS_LIMIT + 60 * 200, `${prompt.length}`);
  });
});

describe("retroPrompt with a digest", () => {
  test("lists each digest entry under its record, and asks that a finding agree with the digest", () => {
    const p = retroPrompt("Checkout", [{ stage: "green", record: "green attempt 1 transcript", detail: "passed", digest: [{ kind: "tool call", text: "npm test", at: "2026-12-20T10:00:05.000Z" }] }]);
    assert.ok(p.includes('2026-12-20T10:00:05.000Z, tool call: "npm test"'), p);
    assert.ok(p.split("\n").some((l) => /finding/.test(l) && /agree/.test(l) && /transcript digest/.test(l)), p);
  });
});

describe("gitBranchCommits", () => {
  const git = (dir: string, args: string[], date: string) => execFileSync("git", args, {
    cwd: dir, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.test", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  }).trim();
  const commit = (dir: string, file: string, text: string, subject: string, date: string) => {
    writeFileSync(join(dir, file), text);
    git(dir, ["add", file], date);
    git(dir, ["commit", "-q", "-m", subject], date);
    return git(dir, ["rev-parse", "HEAD"], date);
  };

  test("lists the branch's own commits oldest first, and calls only a merge of the base a base merge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retro-commits-"));
    try {
      git(dir, ["init", "-q", "-b", "main"], "2026-12-20T08:00:00Z");
      commit(dir, "a", "1", "Start", "2026-12-20T08:00:00Z");
      git(dir, ["checkout", "-q", "-b", "item"], "2026-12-20T08:00:00Z");
      const fix = commit(dir, "b", "1", "Fix merge of totals", "2026-12-20T09:00:00Z");
      git(dir, ["checkout", "-q", "main"], "2026-12-20T09:10:00Z");
      commit(dir, "c", "1", "News", "2026-12-20T09:10:00Z");
      git(dir, ["checkout", "-q", "item"], "2026-12-20T09:20:00Z");
      git(dir, ["merge", "-q", "--no-ff", "-m", "Bring in latest", "main"], "2026-12-20T09:20:00Z");
      const merge = git(dir, ["rev-parse", "HEAD"], "2026-12-20T09:20:00Z");
      assert.deepEqual(await gitBranchCommits(dir, "item", "main"), [
        { sha: fix, subject: "Fix merge of totals", at: new Date("2026-12-20T09:00:00Z"), mergedBase: false },
        { sha: merge, subject: "Bring in latest", at: new Date("2026-12-20T09:20:00Z"), mergedBase: true },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("branchCommitLine", () => {
  test("follows the first parents, and calls a merge whose other parent the compare doesn't list a base merge", () => {
    const c = (sha: string, parents: string[], message: string) => ({ sha, parents: parents.map((p) => ({ sha: p })), commit: { message, committer: { date: "2026-12-20T10:00:00Z" } } });
    const line = branchCommitLine([
      c("a1", ["base0"], "Write it\n\nbody"),
      c("s1", ["base0"], "On a side branch"),
      c("m1", ["a1", "s1"], "Merge side"),
      c("m2", ["m1", "base1"], "Merge branch 'main'"),
    ]);
    assert.deepEqual(line.map((k) => [k.sha, k.subject, k.mergedBase]), [
      ["a1", "Write it", false], ["m1", "Merge side", false], ["m2", "Merge branch 'main'", true],
    ]);
    assert.deepEqual(branchCommitLine([]), []);
  });
});
