// Step definitions for features/pbi-341-readme-bff-session-key.feature.
// - The parameters the AppHost declares under `aspire run` come from running the real apphost.mts, copied to a temp
//   directory, against a stand-in for Aspire's generated module that reports run mode and records every
//   addParameter() name, as pbi-84.steps.ts and src/apphost/apphost-graph.test.ts do.
// - The README's table is the one under "### The secrets it asks for": each row's first cell is the parameter in
//   backticks, its second what to enter. `\|` inside a cell is a pipe in a command, not a cell break.
// - The @local scenario runs the row's command in the owner's PowerShell (`pwsh`), with any trailing
//   `| Set-Clipboard` taken off so the key is printed rather than copied.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = process.cwd();

type Row = { name: string; text: string };
type Ctx = {
  declared?: string[];
  rows?: Row[];
  row?: Row | null;
  command?: string | null;
  outputs?: string[];
};

function ctx(world: object): Ctx {
  const w = world as { pbi341?: Ctx };
  w.pbi341 ??= {};
  return w.pbi341;
}

// ---- The AppHost's parameters, read against a stand-in for Aspire ----

const FAKE_ASPIRE = String.raw`
import { writeFileSync } from 'node:fs';
const parameters = [];
function stub() {
  const target = function () {};
  const p = new Proxy(target, {
    get(_t, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return (...args) => {
        if (prop === 'build') return { run: async () => writeFileSync(process.env.PARAMS_OUT, JSON.stringify(parameters)) };
        if (prop === 'isRunMode') return true;
        if (prop === 'isPublishMode') return false;
        if (/^addParameter/.test(prop) && typeof args[0] === 'string') parameters.push(args[0]);
        return p;
      };
    },
  });
  return p;
}
export async function createBuilder() { return stub(); }
export const EndpointProperty = new Proxy({}, { get: (_t, k) => k });
export const refExpr = (strings, ..._values) => strings.join('');
`;

const FAKE_NODE_START = `export async function runAppHostStart(_repo, startResources) { await startResources(); }\n`;

/** Runs the real apphost.mts in run mode against the stand-in and returns the parameter names it declares. */
function declaredParameters(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "pbi-341-apphost-"));
  try {
    const source = join(repo, "aspire-apphost");
    const hostDir = join(dir, "aspire-apphost");
    cpSync(source, hostDir, {
      recursive: true,
      filter: (src) => !/[\\/](node_modules|\.aspire|dist)([\\/]|$)/.test(src.slice(source.length)),
    });
    mkdirSync(join(hostDir, ".aspire", "modules"), { recursive: true });
    writeFileSync(join(hostDir, ".aspire", "modules", "aspire.mjs"), FAKE_ASPIRE);
    mkdirSync(join(dir, "src", "apphost"), { recursive: true });
    writeFileSync(join(dir, "src", "apphost", "node-start.ts"), FAKE_NODE_START);
    const out = join(dir, "parameters.json");
    const r = spawnSync(process.execPath, [join(hostDir, "apphost.mts")], {
      cwd: hostDir,
      encoding: "utf8",
      env: { ...process.env, PARAMS_OUT: out, FACTORY_FLOAT_PORTS: "" },
    });
    assert.equal(r.status, 0, `apphost.mts failed against the stand-in for Aspire:\n${r.stderr}${r.stdout}`);
    return JSON.parse(readFileSync(out, "utf8")) as string[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- The README's table ----

/** Splits a markdown table line into its cells, keeping `\|` as a pipe inside a cell. */
function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return inner.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

/** The rows of the table under "### The secrets it asks for". */
function readmeRows(): Row[] {
  const readme = readFileSync(join(repo, "README.md"), "utf8");
  const start = readme.indexOf("### The secrets it asks for");
  assert.ok(start >= 0, "the README has no \"The secrets it asks for\" section");
  const rest = readme.slice(readme.indexOf("\n", start) + 1);
  const next = rest.search(/^#{1,3} /m);
  const section = next >= 0 ? rest.slice(0, next) : rest;
  const lines = section.split(/\r?\n/).filter((l) => l.trim().startsWith("|"));
  assert.ok(lines.length >= 2, "the README's \"The secrets it asks for\" section has no table");
  const rows: Row[] = [];
  for (const line of lines.slice(2)) {
    const [first = "", ...others] = cells(line);
    rows.push({ name: first.replace(/^`|`$/g, ""), text: others.join(" | ") });
  }
  return rows;
}

function rows(c: Ctx): Row[] {
  assert.ok(c.rows, "the README's table wasn't read");
  return c.rows;
}

function row(c: Ctx): Row {
  assert.ok(c.row !== undefined, "the README's row wasn't read");
  assert.ok(c.row, "the README's table has no row for that parameter");
  return c.row;
}

/** The code spans in a row's text. */
function codeSpans(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
}

const POWERSHELL = /\[(?:System\.)?[\w.]+\]::\w+|\bSet-Clipboard\b|\bGet-Random\b|\$\w+\s*=/;

/** The row's PowerShell command: its first code span that reads as PowerShell, or null. */
function powershellCommand(r: Row): string | null {
  return codeSpans(r.text).find((s) => POWERSHELL.test(s)) ?? null;
}

function command(c: Ctx): string {
  const r = row(c);
  const cmd = powershellCommand(r);
  assert.ok(cmd, `the row for "${r.name}" gives no PowerShell command: ${r.text}`);
  return cmd;
}

// ---- Steps ----

Given("the parameters the AppHost declares under `aspire run`", function () {
  ctx(this).declared = declaredParameters();
});

When("the owner reads the README's table of parameters", function () {
  ctx(this).rows = readmeRows();
});

When("the owner reads the README's row for {string}", function (name: string) {
  const c = ctx(this);
  c.rows = readmeRows();
  c.row = c.rows.find((r) => r.name === name) ?? null;
});

Then("every one of those parameters has a row in the table", function () {
  const c = ctx(this);
  assert.ok(c.declared, "the AppHost's parameters weren't read");
  const names = new Set(rows(c).map((r) => r.name));
  const missing = c.declared.filter((p) => !names.has(p));
  assert.deepEqual(missing, [], `the README's table has no row for: ${missing.join(", ")}`);
});

Then("no parameter has more than one row", function () {
  const seen = new Map<string, number>();
  for (const r of rows(ctx(this))) seen.set(r.name, (seen.get(r.name) ?? 0) + 1);
  const twice = [...seen].filter(([, n]) => n > 1).map(([name]) => name);
  assert.deepEqual(twice, [], `the README's table has more than one row for: ${twice.join(", ")}`);
});

Then("the table has a row for {string}", function (name: string) {
  const names = rows(ctx(this)).map((r) => r.name);
  assert.ok(names.includes(name), `the README's table has no row for "${name}". Its rows: ${names.join(", ")}`);
});

Then("the row says to enter 32 random bytes", function () {
  const r = row(ctx(this));
  const prose = r.text.replace(/`[^`]*`/g, " ");
  assert.match(prose, /\b32\b[^.|]*\brandom\b[^.|]*\bbytes\b|\b32\b[^.|]*\bbytes\b[^.|]*\brandom\b|\brandom\b[^.|]*\b32\b[^.|]*\bbytes\b/i,
    `the row for "${r.name}" doesn't say to enter 32 random bytes: ${r.text}`);
});

Then("the row says the bytes go in base64", function () {
  const r = row(ctx(this));
  const prose = r.text.replace(/`[^`]*`/g, " ");
  assert.match(prose, /\bbase-?64\b/i, `the row for "${r.name}" doesn't say the bytes go in base64: ${r.text}`);
});

Then("the row gives a PowerShell command", function () {
  command(ctx(this));
});

Then("the command draws 32 bytes from a cryptographic random number generator", function () {
  const cmd = command(ctx(this));
  const getBytes = /\[(?:System\.)?Security\.Cryptography\.RandomNumberGenerator\]::GetBytes\(\s*32\s*\)/i;
  const fill = /\[(?:System\.)?Security\.Cryptography\.RandomNumberGenerator\]::(?:Fill|Create\(\)\.GetBytes)\(/i;
  const buffer = /(?:\[byte\[\]\]::new\(\s*32\s*\)|New-Object\s+byte\[\]\s+32)/i;
  assert.ok(getBytes.test(cmd) || (fill.test(cmd) && buffer.test(cmd)),
    `the command doesn't draw 32 bytes from RandomNumberGenerator: ${cmd}`);
});

Then("the command encodes those bytes in base64", function () {
  const cmd = command(ctx(this));
  assert.match(cmd, /\[(?:System\.)?Convert\]::ToBase64String\(/i, `the command doesn't encode the bytes in base64: ${cmd}`);
});

// ---- @local: the owner's PowerShell ----

Given("the PowerShell command in the README's row for {string}", function (name: string) {
  const c = ctx(this);
  c.rows = readmeRows();
  c.row = c.rows.find((r) => r.name === name) ?? null;
  c.command = c.row ? powershellCommand(c.row) : null;
});

When("the owner runs it in PowerShell twice", function () {
  const c = ctx(this);
  c.outputs = [];
  if (!c.command) return;
  // The key goes to stdout, not the clipboard, so the scenario can read it.
  const printed = c.command.replace(/\s*\|\s*Set-Clipboard\s*$/i, "");
  for (let i = 0; i < 2; i++) {
    const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", printed], { encoding: "utf8" });
    assert.ok(!r.error, `pwsh didn't start: ${r.error?.message}`);
    assert.equal(r.status, 0, `the command failed in PowerShell:\n${r.stderr}${r.stdout}`);
    c.outputs.push(r.stdout.trim());
  }
});

Then("each run prints a base64 value that decodes to 32 bytes", function () {
  const c = ctx(this);
  assert.ok(c.command, "the README's row gives no PowerShell command to run");
  assert.equal(c.outputs?.length, 2, "the command wasn't run twice");
  for (const out of c.outputs) {
    assert.match(out, /^[A-Za-z0-9+/]+={0,2}$/, `the command printed something other than base64: ${out}`);
    assert.equal(Buffer.from(out, "base64").length, 32, `${out} doesn't decode to 32 bytes`);
  }
});

Then("the two values differ", function () {
  const outs = ctx(this).outputs ?? [];
  assert.equal(outs.length, 2, "the command wasn't run twice");
  assert.notEqual(outs[0], outs[1], "both runs printed the same key");
});
