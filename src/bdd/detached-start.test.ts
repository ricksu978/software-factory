// #1409: the detached-start unit test, and the unit tests of the check it makes. The setting is written `ON` here, since
// the check reads this file too.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { detachedStarts, startsIn } from "./detached-start.ts";

const KEY = "detached";
const ON = `${KEY}: true`;

test("no file under src/ or features/ starts a program detached on Windows without saying why", () => {
  const r = detachedStarts(join(import.meta.dirname, "..", ".."));
  assert.ok(r.ok, r.report);
});

test("a start is found however the setting is spaced or quoted, at the line that holds it", () => {
  assert.deepEqual(startsIn(`spawn("a", { ${ON} });\nspawn("b", {\n  "${KEY}" :true,\n});\nspawn("c", { '${KEY}': /* */ true });\n`), [1, 3, 5]);
});

test("another setting, a comment, and a value that isn't `true` are no starts", () => {
  assert.deepEqual(startsIn(`// { ${ON} }\n/* { ${ON} } */\nf({ un${ON}, a: detached });\nf({ detached: GROUPS });\nf({ detached: trueish });\nconst re = /${ON}/;\n`), []);
});

test("a comment with words in it on the same line excuses a start, before or after it, and an empty one doesn't", () => {
  assert.deepEqual(startsIn(`f({ ${ON} }); // Linux only\nf({ /* Linux only */ ${ON} });\nf({ ${ON} }); // --\nf({ ${ON} }); /**/\n`), [3, 4]);
  // Only the lines of a longer comment that hold words.
  assert.deepEqual(startsIn(`f({ ${ON} }); /*\n why */ f({ ${ON} });\n`), [1]);
});

test("a URL in a string is no comment, in the file's own code or in a program's text", () => {
  assert.deepEqual(startsIn(`spawn("curl", ["http://a.test/x"], { ${ON} });\n`), [1]);
  assert.deepEqual(startsIn(`const p = \`\nspawn("curl", ["http://a.test/x"], { ${ON} });\n\`;\n`), [2]);
});

test("a start in a program's text is found at the file's own line, in a template or a string", () => {
  assert.deepEqual(startsIn(`const p = \`\nconst n = "\\\\n";\nspawn("sleep", { ${ON} });\n\`;\n`), [3]);
  assert.deepEqual(startsIn(`const p =\n  "spawn(\\"sleep\\", { ${ON} })\\n" +\n  'x';\n`), [2]);
});

test("a comment in a program's text excuses its own start, and one after the text excuses it too", () => {
  assert.deepEqual(startsIn(`const p = \`\nspawn("sleep", { ${ON} }); // Linux only\n\`;\n`), []);
  assert.deepEqual(startsIn(`const p = 'spawn("sleep", { ${ON} })'; // Linux only\n`), []);
  // The text's comment says nothing of a start outside it.
  assert.deepEqual(startsIn(`f("// words", { ${ON} });\n`), [1]);
});

test("a template's hole is read as code, and the text after it as text", () => {
  assert.deepEqual(startsIn(`const p = \`a \${f({ ${ON} }, \`}\`)} // words\nspawn("b", { ${ON} });\n\`;\nf({ ${ON} });\n`), [1, 2, 4]);
});

test("a quote, a backtick or a slash in a regex literal opens nothing, and a division is no regex", () => {
  assert.deepEqual(startsIn("const a = x.replace(/[`'\"/]/g, '');\n" + `const b = c / 2; f({ ${ON} }); const d = c / 2;\n`), [2]);
  assert.deepEqual(startsIn(`const a = /\\/\\//; f({ ${ON} });\n`), [1]);
});

test("it reads .ts, .mjs and .js files under src/ and features/, and nothing else", () => {
  const root = mkdtempSync(join(tmpdir(), "detached-start-"));
  const files = ["src/a.ts", "features/b/c.mjs", "features/d.js", "src/e.md", "scripts/f.ts", "src/node_modules/g/h.js"];
  try {
    for (const f of files) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), `\nspawn("a", { ${ON} });\n`);
    }
    const r = detachedStarts(root);
    assert.equal(r.ok, false);
    assert.deepEqual(r.findings, [{ file: "features/b/c.mjs", line: 2 }, { file: "features/d.js", line: 2 }, { file: "src/a.ts", line: 2 }]);
    for (const f of r.findings) assert.ok(r.report.includes(`${f.file}:${f.line}`), r.report);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repo with nothing to find passes with an empty report", () => {
  const root = mkdtempSync(join(tmpdir(), "detached-start-"));
  try {
    assert.deepEqual(detachedStarts(root), { ok: true, findings: [], report: "" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
