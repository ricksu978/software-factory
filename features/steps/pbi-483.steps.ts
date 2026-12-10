// Step definitions for features/pbi-483-set-local-secrets-aspire-cli-17-path.feature.
//
// Each scenario gets its own temp folder, which holds everything the test makes for it:
// - profile/ and appdata/, the owner's profile and app data folders. The script runs with USERPROFILE and HOME set to
//   the one and APPDATA set to the other.
// - checkout/, the stand-in checkout. Its aspire-apphost/apphost.mts declares the secret parameter "claude-oauth-token"
//   through a secret() helper and the plain parameter "dev-login", the way the real one does. scripts/ holds a copy of
//   the repo's scripts/set-local-secrets.ps1, so the script's default -AppHost, its own folder's parent, is the
//   stand-in checkout.
// - bin/, put first on the script's PATH. It holds the stand-in `aspire`, a node script that appends the arguments of
//   each call to calls.jsonl, one JSON array per line, and answers `aspire secret path` with the scenario's path.
// In a scenario's paths, <profile>, <appdata> and <checkout> stand for those folders and `\` for the platform's path
// separator.
//
// The script runs in PowerShell (`pwsh -NoProfile -NonInteractive -Command`). Read-Host is a function of the test's,
// defined before the script runs, so it takes the cmdlet's place: it answers a prompt that names a parameter the
// scenario types a value for with that value, as a SecureString when the script asks for one, and any other prompt with
// the empty answer Enter gives. The typed values reach it through PBI483_ANSWERS in the script's environment, so none
// is ever in a file or on a command line. When pwsh can't start, the run's result says so and has no exit code, so the
// scenario's Thens fail with that reason.
import { After, Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { ctx as p376 } from "./pbi-376.steps.ts";

const repo = process.cwd();
const SCRIPT = join(repo, "scripts", "set-local-secrets.ps1");
/** pwsh takes a few seconds to start, more on a busy runner. */
const RUN = { timeout: 120_000 };

type Json = Record<string, unknown>;
type Ctx = {
  root: string;
  profile: string;
  appdata: string;
  checkout: string;
  bin: string;
  calls: string;
  /** The path the stand-in answers `aspire secret path` with, with the placeholders filled in. */
  answer?: string;
  /** Before the script ran: each checkout file's hash, each secrets file's keys, the folders under UserSecrets. */
  checkoutBefore?: Map<string, string>;
  keysBefore?: Map<string, string[]>;
  foldersBefore?: string[];
  result?: { code: number | null; signal: NodeJS.Signals | null; out: string };
};

const APPHOST = `// The stand-in checkout's AppHost (PBI 483's scenarios).
const secret = (name: string) => builder.addParameter(name, { secret: true });
const claudeToken = await secret('claude-oauth-token');
const devLogin = await builder.addParameter('dev-login');
`;

function ctx(world: object): Ctx {
  const w = world as { pbi483?: Ctx };
  if (!w.pbi483) {
    const root = mkdtempSync(join(tmpdir(), "pbi483-"));
    const c: Ctx = {
      root,
      profile: join(root, "profile"),
      appdata: join(root, "appdata"),
      checkout: join(root, "checkout"),
      bin: join(root, "bin"),
      calls: join(root, "calls.jsonl"),
    };
    mkdirSync(c.profile);
    mkdirSync(c.appdata);
    mkdirSync(join(c.checkout, "aspire-apphost"), { recursive: true });
    mkdirSync(join(c.checkout, "scripts"));
    writeFileSync(join(c.checkout, "aspire-apphost", "apphost.mts"), APPHOST);
    copyFileSync(SCRIPT, join(c.checkout, "scripts", "set-local-secrets.ps1"));
    mkdirSync(c.bin);
    w.pbi483 = c;
  }
  return w.pbi483;
}

After({ tags: "@pbi-483" }, function () {
  const c = (this as { pbi483?: Ctx }).pbi483;
  if (c) rmSync(c.root, { recursive: true, force: true });
});

/** A scenario's path, with <profile>, <appdata> and <checkout> filled in and `\` as the platform's separator. */
function path(c: Ctx, text: string): string {
  const filled = text.replace(/<(profile|appdata|checkout)>/g, (_, k: "profile" | "appdata" | "checkout") => c[k]);
  return filled.replace(/\\/g, sep);
}

/** Every file under `dir`, relative to it. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => statSync(join(dir, f)).isFile());
}

function hashes(dir: string): Map<string, string> {
  return new Map(files(dir).map((f) => [f, createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")]));
}

function folders(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
}

function userSecrets(c: Ctx): string {
  return join(c.appdata, "Microsoft", "UserSecrets");
}

/** The JSON object `file` holds. `said`, the script's output, goes into the failure when there is no such file. */
function readJson(file: string, said?: string): Json {
  assert.ok(existsSync(file), `there is no ${file}${said === undefined ? "" : `. The script said:\n${said}`}`);
  const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const parsed = JSON.parse(text) as unknown;
  assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed), `${file} doesn't hold a JSON object:\n${text}`);
  return parsed as Json;
}

function result(c: Ctx): NonNullable<Ctx["result"]> {
  assert.ok(c.result, "the script never ran");
  return c.result;
}

function calls(c: Ctx): string[][] {
  if (!existsSync(c.calls)) return [];
  return readFileSync(c.calls, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
}

// ---- Given ----

Given(/^the stand-in aspire answers "aspire secret path" with "([^"]*)"(?:, as CLI 17\.0\.0 does)?$/, function (answer: string) {
  const c = ctx(this);
  c.answer = path(c, answer);
  const standIn = join(c.bin, "aspire.mjs");
  writeFileSync(
    standIn,
    `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(c.calls)}, JSON.stringify(args) + "\\n");
if (args[0] === "secret" && args[1] === "path") process.stdout.write(${JSON.stringify(c.answer)} + "\\n");
`,
  );
  if (process.platform === "win32") {
    writeFileSync(join(c.bin, "aspire.cmd"), `@"${process.execPath}" "%~dp0aspire.mjs" %*\r\n`);
  } else {
    const sh = join(c.bin, "aspire");
    writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${standIn}" "$@"\n`);
    chmodSync(sh, 0o755);
  }
});

function writeSecrets(c: Ctx, file: string, json: Json): void {
  const f = path(c, file);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(json, null, 2));
}

Given("{string} holds {string} as {string} and {string} as {string}", function (file: string, k1: string, v1: string, k2: string, v2: string) {
  writeSecrets(ctx(this), file, { [k1]: v1, [k2]: v2 });
});

Given(
  "{string} holds {string} as {string}, {string} as {string}, and a nested entry {string} whose {string} is {string}",
  function (file: string, k1: string, v1: string, k2: string, v2: string, nested: string, inner: string, v3: string) {
    writeSecrets(ctx(this), file, { [k1]: v1, [k2]: v2, [nested]: { [inner]: v3 } });
  },
);

// ---- When ----

const READ_HOST = String.raw`
function global:Read-Host {
  param([Parameter(Position = 0)] $Prompt, [switch] $AsSecureString, [switch] $MaskInput)
  $answers = $env:PBI483_ANSWERS | ConvertFrom-Json -AsHashtable
  $name = @($answers.Keys | Where-Object { "$Prompt" -match "(^|[^\w-])$([regex]::Escape($_))([^\w-]|$)" }) | Select-Object -First 1
  $value = if ($name) { $answers[$name] } else { '' }
  if ($AsSecureString) {
    $s = [securestring]::new()
    foreach ($ch in $value.ToCharArray()) { $s.AppendChar($ch) }
    return $s
  }
  return $value
}
& $env:PBI483_SCRIPT
`;

When(/^the owner runs set-local-secrets\.ps1, (.+) and presses Enter for every other parameter$/, RUN, async function (typed: string) {
  const c = ctx(this);
  const answers: Record<string, string> = {};
  for (const m of typed.matchAll(/types "([^"]*)" for ([\w-]+)/g)) answers[m[2]] = m[1];
  assert.ok(Object.keys(answers).length, `no typed value in "${typed}"`);

  c.checkoutBefore = hashes(c.checkout);
  c.keysBefore = new Map(files(userSecrets(c)).map((f) => {
    const file = join(userSecrets(c), f);
    return [file, Object.keys(readJson(file)).sort()];
  }));
  c.foldersBefore = folders(userSecrets(c));

  const env = {
    ...process.env,
    PATH: `${c.bin}${delimiter}${process.env.PATH ?? ""}`,
    USERPROFILE: c.profile,
    HOME: c.profile,
    APPDATA: c.appdata,
    PBI483_ANSWERS: JSON.stringify(answers),
    PBI483_SCRIPT: join(c.checkout, "scripts", "set-local-secrets.ps1"),
  };
  c.result = await new Promise((resolve) => {
    let out = "";
    const child = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-Command", READ_HOST], { cwd: c.root, env, stdio: ["ignore", "pipe", "pipe"] });
    const kill = setTimeout(() => child.kill("SIGKILL"), RUN.timeout - 10_000);
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", (e) => {
      clearTimeout(kill);
      resolve({ code: null, signal: null, out: `${out}pwsh didn't start, so the script never ran: ${e.message}` });
    });
    child.on("close", (code, signal) => {
      clearTimeout(kill);
      resolve({ code, signal, out });
    });
  });
  // pbi-376.steps.ts holds "the script exits with code {int}", which reads its own context.
  p376(this).result = c.result;
});

// ---- Then ----

Then("the script exits with a code other than 0", function () {
  const r = result(ctx(this));
  assert.ok(r.code !== null && r.code !== 0, `the script exited with code ${r.code}, signal ${r.signal}:\n${r.out}`);
});

Then("{string} holds {string} as {string}", function (file: string, key: string, value: string) {
  const c = ctx(this);
  const f = path(c, file);
  const json = readJson(f, c.result?.out);
  assert.equal(json[key], value, `${f} holds ${key} as ${JSON.stringify(json[key])}. The script said:\n${c.result?.out}`);
});

Then("{string} holds {string} as {string} and no other key", function (file: string, key: string, value: string) {
  const c = ctx(this);
  const f = path(c, file);
  const json = readJson(f, c.result?.out);
  assert.equal(json[key], value, `${f} holds ${key} as ${JSON.stringify(json[key])}. The script said:\n${c.result?.out}`);
  assert.deepEqual(Object.keys(json), [key], `${f} holds more keys than ${key}`);
});

Then("{string} holds the nested entry {string} whose {string} is {string}", function (file: string, nested: string, inner: string, value: string) {
  const c = ctx(this);
  const f = path(c, file);
  const entry = readJson(f)[nested];
  assert.ok(entry && typeof entry === "object", `${f}'s ${nested} is ${JSON.stringify(entry)}, not a nested entry`);
  assert.equal((entry as Json)[inner], value, `${f}'s ${nested} holds ${inner} as ${JSON.stringify((entry as Json)[inner])}`);
});

Then("{string} holds no key it didn't hold before", function (file: string) {
  const c = ctx(this);
  const f = path(c, file);
  const before = c.keysBefore?.get(f) ?? [];
  const added = Object.keys(readJson(f)).filter((k) => !before.includes(k));
  assert.deepEqual(added, [], `${f} gained keys it didn't hold before`);
});

Then("no other folder under {string} was created", function (folder: string) {
  const c = ctx(this);
  const dir = path(c, folder);
  assert.ok(c.answer, "the stand-in aspire gives no answer");
  const own = basename(dirname(c.answer));
  const created = folders(dir).filter((f) => !(c.foldersBefore ?? []).includes(f) && f !== own);
  assert.deepEqual(created, [], `folders other than ${own} were created under ${dir}`);
});

// A Given as well as a Then. As a Given it holds from the start, since the scenario's folders start empty.
Then("there is no {string} folder", function (folder: string) {
  const c = ctx(this);
  const f = path(c, folder);
  assert.ok(!existsSync(f), `${f} exists, holding ${JSON.stringify(files(f))}`);
});

Then("the stand-in aspire was called at least once", function () {
  const c = ctx(this);
  assert.ok(calls(c).length > 0, `the stand-in aspire was never called. The script said:\n${c.result?.out}`);
});

Then("{string} appears in none of the arguments the stand-in aspire was called with", function (value: string) {
  const c = ctx(this);
  const with_ = calls(c).filter((args) => args.some((a) => a.includes(value)));
  assert.deepEqual(with_, [], `the stand-in aspire was called with ${JSON.stringify(value)} among its arguments`);
});

Then("the script's error says the secrets path {string} is inside the checkout", function (answer: string) {
  const c = ctx(this);
  const r = result(c);
  const flat = r.out.replace(/\s+/g, "");
  assert.ok(flat.includes(path(c, answer).replace(/\s+/g, "")), `the script's output doesn't name the path ${path(c, answer)}:\n${r.out}`);
  assert.match(r.out.replace(/\s+/g, " "), /inside the checkout/i, `the script's output doesn't say the path is inside the checkout:\n${r.out}`);
});

Then("no file in the checkout was created or changed", function () {
  const c = ctx(this);
  assert.ok(c.checkoutBefore, "the script never ran");
  const after = hashes(c.checkout);
  const created = [...after.keys()].filter((f) => !c.checkoutBefore!.has(f));
  const changed = [...after.keys()].filter((f) => c.checkoutBefore!.has(f) && c.checkoutBefore!.get(f) !== after.get(f));
  assert.deepEqual({ created, changed }, { created: [], changed: [] }, `the script touched the checkout`);
});

Then("{string} is in no file the test made for the scenario", function (value: string) {
  const c = ctx(this);
  const holding = files(c.root).filter((f) => readFileSync(join(c.root, f)).includes(value));
  assert.deepEqual(holding, [], `${JSON.stringify(value)} is in files under ${c.root}`);
});
