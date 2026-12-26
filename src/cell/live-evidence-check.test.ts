import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { readStartLines } from "../worker/start-lines.ts";
import { checkLiveEvidenceFindable, LIVE_EVIDENCE_FINDABLE_LINE, templateEmits } from "./live-evidence-check.ts";

/** A git checkout holding `files`, committed. */
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "live-evidence-check-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "files");
  return dir;
}

const body = (section: string) => `## Problem\n\nIt asked.\n\n## Live evidence\n\n${section}`;

describe("checkLiveEvidenceFindable (#1139)", () => {
  test("only a log line no code file prints is marked unprinted, so only a change to the branch can meet it (#1322)", async () => {
    const dir = repo({ "a.ts": 'console.log("orders: worker is ready"); main();', "a.test.ts": 'console.log("orders: saved in batches");' });
    const unprinted = async (section: string) => (await checkLiveEvidenceFindable({ dir, body: body(section) })).unprinted;
    assert.equal(await unprinted("`orders: saved in batches`"), true);
    for (const section of ["`orders: worker is ready`", "The line prints as `main()` starts.", "`GET /v1/items/<id>` holds `startNowFrom`.", "None."]) {
      assert.equal(await unprinted(section), undefined, section);
    }
  });

  test("a section naming nothing in backticks has no evidence and no problem", async () => {
    const r = await checkLiveEvidenceFindable({ dir: repo({ "a.ts": "" }), body: body("None. The change touches only docs and tests.") });
    assert.deepEqual(r, { evidence: null, printedBy: [], problem: null });
  });

  test("code under three words read as the log line is a problem, naming what the factory would look for", async () => {
    const dir = repo({ "src/a.ts": "main();\nconsole.log(\"worker: X\");\n" });
    const r = await checkLiveEvidenceFindable({ dir, body: body("The worker prints a line once as `main()` starts. Check that the worker log holds `worker: X`.") });
    assert.deepEqual(r.evidence, { kind: "log", line: "main()" });
    assert.match(r.problem ?? "", /would look for the log line `main\(\)`/);
    assert.match(r.problem ?? "", /at least three words/);
  });

  test("a log line a code file on the branch prints as written passes, naming the file", async () => {
    const dir = repo({ "src/a.ts": "console.log(\"live evidence: checked 3 items\");\n" });
    const r = await checkLiveEvidenceFindable({ dir, body: body("The worker prints:\n\n`live evidence: checked 3 items`") });
    assert.deepEqual(r.evidence, { kind: "log", line: "live evidence: checked 3 items" });
    assert.deepEqual(r.printedBy, ["src/a.ts"]);
    assert.equal(r.problem, null);
  });

  test("a log line no file prints is a problem; a feature, doc or test file holding it doesn't print it", async () => {
    const dir = repo({
      "features/x.feature": "live evidence: checked 3 items\n",
      "docs/x.md": "live evidence: checked 3 items\n",
      "src/a.test.ts": "\"live evidence: checked 3 items\"\n",
    });
    const r = await checkLiveEvidenceFindable({ dir, body: body("`live evidence: checked 3 items`") });
    assert.deepEqual(r.printedBy, []);
    assert.match(r.problem ?? "", /would look for the log line `live evidence: checked 3 items`/);
    assert.match(r.problem ?? "", /no file on the branch prints it/);
  });

  test("a log line a template string builds passes", async () => {
    const dir = repo({ "src/a.ts": "export const say = (minutes: number) => console.log(`gives each command ${minutes} minutes`);\n" });
    const r = await checkLiveEvidenceFindable({ dir, body: body("`gives each command 90 minutes`") });
    assert.deepEqual(r.printedBy, ["src/a.ts"]);
    assert.equal(r.problem, null);
  });

  test("a log line whose string escapes a quote passes", async () => {
    const dir = repo({ "a.ts": "console.log(\"worker: the \\\"Live evidence\\\" check ran\");\n" });
    const r = await checkLiveEvidenceFindable({ dir, body: body('`worker: the "Live evidence" check ran`') });
    assert.deepEqual(r.printedBy, ["a.ts"]);
    assert.equal(r.problem, null);
  });

  test("every line the worker prints as it starts passes on this repo's own checkout", async () => {
    const root = join(import.meta.dirname, "..", "..");
    const lines = (await readStartLines()).flatMap((l) => ("line" in l ? [l.line] : []));
    assert.ok(lines.includes(LIVE_EVIDENCE_FINDABLE_LINE));
    for (const line of lines) {
      const r = await checkLiveEvidenceFindable({ dir: root, body: body(`\`${line}\``) });
      assert.equal(r.problem, null, line);
    }
  });

  test("a placeholder in what a route's answer holds is a problem naming it", async () => {
    const r = await checkLiveEvidenceFindable({ dir: repo({ "a.ts": "" }), body: body("`GET /v1/floor` answers with a body that holds `startNowFrom: [{ id: <A's id> }]`.") });
    assert.equal(r.evidence?.kind, "route");
    assert.match(r.problem ?? "", /placeholder `<A's id>`/);
  });

  test("a placeholder in the route is a problem naming it", async () => {
    const r = await checkLiveEvidenceFindable({ dir: repo({ "a.ts": "" }), body: body("`GET /v1/items/<id>` answers with a body that holds `startNowFrom`.") });
    assert.match(r.problem ?? "", /placeholder `<id>`/);
  });

  test("a route without a placeholder has no problem", async () => {
    const r = await checkLiveEvidenceFindable({ dir: repo({ "a.ts": "" }), body: body("`GET /v1/floor` answers with a body that holds `startNowFrom`.") });
    assert.deepEqual(r.evidence, { kind: "route", route: "/v1/floor", holds: "startNowFrom" });
    assert.equal(r.problem, null);
  });
});

describe("templateEmits (#1139)", () => {
  test("a line that fills in the template's values", () => {
    assert.equal(templateEmits("gives each command ${minutes} minutes", "gives each command 90 minutes"), true);
  });

  test("a line that is part of what the template prints", () => {
    assert.equal(templateEmits("worker: gives each command ${minutes} minutes (#1031)", "gives each command 90 minutes"), true);
  });

  test("a line whose fixed words differ", () => {
    assert.equal(templateEmits("gives each command ${minutes} minutes", "gives each run 90 minutes"), false);
  });

  test("a template of values alone prints no line the check can tell", () => {
    assert.equal(templateEmits("${a} ${b} ${c}", "one two three"), false);
  });

  test("a value of more than one word", () => {
    assert.equal(templateEmits(
      "setup cache: the worker keeps a package cache for ${named}, and refills it when a lockfile changes on main",
      "setup cache: the worker keeps a package cache for RickSuDev/software-factory (~/.npm), and refills it when a lockfile changes on main",
    ), true);
  });

  test("a value whose code holds braces", () => {
    assert.equal(templateEmits("worker: ran ${xs.map((x) => { return x; }).length} checks as it started", "worker: ran 3 checks as it started"), true);
  });

  test("a long template with many values answers quickly", () => {
    const template = Array.from({ length: 300 }, (_, i) => `part ${i} of the prompt says \${v${i}} and more`).join(" ");
    const t0 = performance.now();
    assert.equal(templateEmits(template, "nothing here matches it at all"), false);
    assert.equal(templateEmits(template, "part 7 of the prompt says 42 and more part 8"), true);
    assert.ok(performance.now() - t0 < 1000);
  });
});
