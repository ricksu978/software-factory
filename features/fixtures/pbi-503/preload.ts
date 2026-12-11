// PBI 503: loaded with `node --import` into the cell's own process, src/cell/main.ts, run as Docker runs it. It swaps
// the two imports of main.ts that reach outside the machine, the agent and the GitHub repo host, for this directory's
// stand-ins, and nothing else: the cell's engine, its cell API client and its git run as they are. Then it leaves in
// the cell's process what the scenario's Given names, from PBI503_HOLD:
//   timer        a repeating timer nothing ever stops;
//   connect      a connection to PBI503_CONNECT (host:port), whose server never closes it;
//   slow-close   a server with a connection open to itself, which ends 60 seconds after the server is asked to close.
import { registerHooks } from "node:module";
import { createConnection, createServer, type Server, type Socket } from "node:net";

const here = new URL("./", import.meta.url);
const swaps: Record<string, string> = {
  "../agent/run.ts": new URL("agent.ts", here).href,
  "../adapters/github/repo-host.ts": new URL("repo-host.ts", here).href,
};

registerHooks({
  resolve(specifier, context, next) {
    const swap = context.parentURL?.endsWith("/src/cell/main.ts") ? swaps[specifier] : undefined;
    return swap ? { url: swap, shortCircuit: true } : next(specifier, context);
  },
});

const hold = new Set((process.env.PBI503_HOLD ?? "").split(",").filter(Boolean));

if (hold.has("timer")) setInterval(() => {}, 1_000);

if (hold.has("connect")) {
  const [host, port] = (process.env.PBI503_CONNECT ?? "").split(":");
  const s = createConnection({ host, port: Number(port) });
  s.on("error", () => {});
}

if (hold.has("slow-close")) {
  const open = new Set<Socket>();
  const server: Server = createServer((s) => {
    open.add(s);
    s.on("error", () => {});
  });
  const close = server.close.bind(server);
  // Asked to close, the server stops listening at once, but its connection ends only 60 seconds later.
  server.close = ((cb?: (e?: Error) => void) => {
    setTimeout(() => { for (const s of open) s.destroy(); }, 60_000);
    return close(cb);
  }) as Server["close"];
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    if (addr && typeof addr === "object") createConnection({ host: "127.0.0.1", port: addr.port }).on("error", () => {});
  });
  (globalThis as { pbi503SlowServer?: Server }).pbi503SlowServer = server;
}
