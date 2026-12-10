import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// PBI 486: a process in the cell whose parent exits first is handed to the cell's first process. tini, as that first
// process, collects it once it exits, so no `<defunct>` entry stays behind, and it runs the cell's own program.
const dockerfile = readFileSync(join(import.meta.dirname, "..", "..", "cell", "Dockerfile"), "utf8");
const instruction = (word: string) =>
  [...dockerfile.matchAll(new RegExp(`^${word}\\s+(.+)$`, "gm"))].map((m) => JSON.parse(m[1]) as string[]).at(-1);

test("the cell image's first process is tini, which collects every process handed to it", () => {
  assert.deepEqual(instruction("ENTRYPOINT"), ["/usr/bin/tini", "--"]);
  assert.match(dockerfile, /apt-get install[^\n]*\btini\b/);
});

// #764: the repo's PowerShell scripts, and the scenarios that run them, need pwsh in the cell as on CI's runner.
test("the cell image installs PowerShell 7 as pwsh", () => {
  assert.match(dockerfile, /ln -s \/opt\/microsoft\/powershell\/7\/pwsh \/usr\/bin\/pwsh/);
});

test("the PowerShell archive must match its pinned SHA-256 before it is unpacked", () => {
  const check = dockerfile.indexOf("sha256sum -c -");
  assert.ok(check > 0, "the Dockerfile checks the archive's SHA-256");
  assert.ok(check < dockerfile.indexOf("tar zxf /tmp/powershell.tar.gz"), "the check comes before the unpack");
});

test("tini runs the cell's own program", () => {
  assert.deepEqual(instruction("CMD"), ["node", "src/cell/main.ts"]);
});
