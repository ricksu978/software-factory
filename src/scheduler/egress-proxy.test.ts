import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, request, type Server } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";

// Runs the real proxy script against an upstream on 127.0.0.1, which stands in for host.docker.internal. The live
// egress checks in docs/superpowers/spikes/2026-11-local-platform.md cover the network side.
const script = fileURLToPath(new URL("./egress-proxy.mjs", import.meta.url));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createTcpServer().listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/** Answers whether the server on `port` is an egress proxy: only the proxy answers a bare `/` with 400, because that
 * path is no absolute URL it could forward. */
const isProxy = (port: number) =>
  new Promise<boolean>((resolve) => {
    const req = request({ host: "127.0.0.1", port, method: "GET", path: "/", timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 400);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });

/** Starts the proxy script with `env` on a free port, and resolves once it listens. Under the whole suite another
 * process can take the free port before the proxy binds it, so the proxy exits with EADDRINUSE while the other
 * process answers in its place. So this checks that the proxy itself answers, and tries another port if it exited. */
async function startProxy(env: Record<string, string>): Promise<[ChildProcess, number]> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await freePort();
    // Drop any inherited EGRESS_REFUSED_PORTS, so a test that leaves it unset sees the script's default.
    const { EGRESS_REFUSED_PORTS: _inherited, ...inherited } = process.env;
    const proxy = spawn(process.execPath, [script], { env: { ...inherited, EGRESS_PORT: String(port), ...env }, stdio: "ignore" });
    // A busy machine running the whole suite in parallel can take seconds to start a node process, so allow 30
    // seconds and fail here, not in every test, if it never comes up.
    for (let i = 0; i < 300 && proxy.exitCode === null; i++) {
      if ((await isProxy(port)) && proxy.exitCode === null) return [proxy, port];
      await new Promise((r) => setTimeout(r, 100));
    }
    proxy.kill();
    if (proxy.exitCode === null) throw new Error(`the egress proxy never listened on ${port}`);
  }
  throw new Error("the egress proxy exited on every free port it was given");
}

describe("egress proxy", () => {
  let upstream: Server;
  let upPort: number;
  let sasPort: number;
  let proxyPort: number;
  let proxy: ChildProcess;

  before(async () => {
    upstream = createServer((_req, res) => res.writeHead(201).end());
    upPort = await new Promise((resolve) => upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as { port: number }).port)));
    const sas = createServer((_req, res) => res.writeHead(201).end());
    sasPort = await new Promise((resolve) => sas.listen(0, "127.0.0.1", () => resolve((sas.address() as { port: number }).port)));
    upstream.on("close", () => sas.close());
    [proxy, proxyPort] = await startProxy({ EGRESS_ALLOW: `http:127.0.0.1:${upPort},sas:127.0.0.1:${sasPort}` });
  });
  after(() => {
    proxy?.kill();
    upstream?.close();
  });

  const viaProxy = (url: string, method = "PUT", headers: Record<string, string> = {}, port = proxyPort) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path: url, headers, timeout: 10_000 }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      // A test that waits on an answer that never comes fails, not hangs the suite.
      req.on("timeout", () => req.destroy(new Error(`no answer from the proxy on ${port} for ${method} ${url}`)));
      req.on("error", reject).end();
    });
  const tunnel = (target: string, port = proxyPort) =>
    new Promise<string>((resolve, reject) => {
      const s = connect(port, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
      s.setTimeout(10_000, () => s.destroy(new Error(`no answer from the proxy on ${port} to CONNECT ${target}`)));
      s.on("error", reject);
      s.once("data", (b) => {
        resolve(b.toString().split("\r\n")[0]);
        s.destroy();
      });
    });

  test("plain HTTP to an http entry is forwarded", async () => {
    assert.equal(await viaProxy(`http://127.0.0.1:${upPort}/internal/cells/ping`, "POST"), 201);
  });

  test("a SAS-signed PUT to the blob port is forwarded", async () => {
    assert.equal(await viaProxy(`http://127.0.0.1:${sasPort}/devstoreaccount1/runs/x?sv=1&sig=abc`), 201);
  });

  test("a blob request without a SAS, or with its own Authorization, is refused", async () => {
    assert.equal(await viaProxy(`http://127.0.0.1:${sasPort}/devstoreaccount1/runs/x`), 403);
    assert.equal(await viaProxy(`http://127.0.0.1:${sasPort}/devstoreaccount1/runs/x?sig=abc`, "GET", { authorization: "SharedKey devstoreaccount1:forged" }), 403);
  });

  test("no tunnel opens to the control plane or the blob port", async () => {
    assert.match(await tunnel(`127.0.0.1:${upPort}`), /403/);
    assert.match(await tunnel(`127.0.0.1:${sasPort}`), /403/);
  });

  test("a host outside the list is refused", async () => {
    assert.equal(await viaProxy("http://example.com/", "GET"), 403);
    assert.match(await tunnel("example.com:443"), /403/);
  });

  test("a refused port gets 403, plain or tunnelled, even when the allowlist names it", async () => {
    const [refusing, port] = await startProxy({
      EGRESS_ALLOW: `http:127.0.0.1:${upPort},tls:localhost:${upPort},sas:127.0.0.1:${sasPort}`, EGRESS_REFUSED_PORTS: `${upPort},1`,
    });
    try {
      assert.equal(await viaProxy(`http://127.0.0.1:${upPort}/`, "GET", {}, port), 403);
      assert.match(await tunnel(`localhost:${upPort}`, port), /403/);
      // A port outside the list is still forwarded.
      assert.equal(await viaProxy(`http://127.0.0.1:${sasPort}/devstoreaccount1/runs/x?sv=1&sig=abc`, "PUT", {}, port), 201);
    } finally {
      refusing.kill();
    }
  });

  // A real cell's proxy runs without EGRESS_REFUSED_PORTS, so the default is the whole of AC 1's refusal. The proxy
  // answers 403 before it connects, so this never touches whatever listens on 7400 or 7402.
  test("unset, the refused ports are 7400 and 7402", async () => {
    const [defaults, port] = await startProxy({
      EGRESS_ALLOW: "http:127.0.0.1:7400,http:127.0.0.1:7402,tls:localhost:7400,tls:localhost:7402",
    });
    try {
      assert.equal(await viaProxy("http://127.0.0.1:7400/", "GET", {}, port), 403);
      assert.equal(await viaProxy("http://127.0.0.1:7402/", "GET", {}, port), 403);
      assert.match(await tunnel("localhost:7400", port), /403/);
      assert.match(await tunnel("localhost:7402", port), /403/);
    } finally {
      defaults.kill();
    }
  });
  // The BDD step that starts a scenario's proxy (PBI 466) counts it up only once the proxy it started says it listens
  // on the port it was given, so another program answering on that port can't pass for the proxy.
  test("once it listens, the proxy says which port it listens on", async () => {
    // Another process can take the free port before the proxy binds it, as startProxy notes, so try another then.
    for (let attempt = 0; attempt < 5; attempt++) {
      const port = await freePort();
      const child = spawn(process.execPath, [script], { env: { ...process.env, EGRESS_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout?.on("data", (d) => (out += String(d)));
      child.stderr?.on("data", (d) => (out += String(d)));
      try {
        for (let i = 0; i < 300 && child.exitCode === null && !/listening on port/.test(out); i++) await new Promise((r) => setTimeout(r, 100));
        if (/EADDRINUSE/.test(out)) continue;
        assert.match(out, new RegExp(`the egress proxy is listening on port ${port}\\b`));
        return;
      } finally {
        child.kill();
      }
    }
    assert.fail("every free port the proxy was given was taken");
  });
});
