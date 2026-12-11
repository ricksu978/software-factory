import assert from "node:assert/strict";
import { test } from "node:test";
import { startOnPort, type Started } from "./start-on-port.ts";

/**
 * A fake process: what it has written, whether it has exited, how many pieces of its output are still to arrive, and
 * the port it says it listens on.
 */
type Fake = Started & { port: number; out: string; exit?: number; pending: number; says?: number };

function fake(port: number, behave: (f: Fake) => void): Fake {
  const f: Fake = {
    port,
    out: "",
    pending: 0,
    output: () => f.out,
    exited: () => f.exit !== undefined,
    outputComplete: () => f.exit !== undefined && f.pending === 0,
    listeningOn: () => f.says,
  };
  behave(f);
  return f;
}

/** Makes `f` exit at once, its output `texts` reaching startOnPort one by one, `ms` milliseconds apart, after the exit. */
function exitBeforeOutput(f: Fake, texts: string[], ms = 50): void {
  f.exit = 1;
  f.pending = texts.length;
  texts.forEach((text, n) => setTimeout(() => { f.out += text; f.pending--; }, ms * (n + 1)));
}

const opts = { name: "the BFF", wait: 300, poll: 5 };

test("a program that says it listens on its port, and the port answers, is up on that port", async () => {
  const r = await startOnPort({
    ...opts,
    pick: async () => 21_001,
    start: (port) => fake(port, (f) => (f.says = port)),
    answers: async () => true,
  });
  assert.equal(r.port, 21_001);
  assert.equal(r.started.port, 21_001);
});

test("a program that exits because its port is taken is started again on another picked port", async () => {
  const ports = [21_001, 21_002, 21_003];
  const starts: number[] = [];
  const r = await startOnPort({
    ...opts,
    pick: async () => ports.shift()!,
    start: (port) => {
      starts.push(port);
      return fake(port, (f) => {
        if (port === 21_003) f.says = port;
        else { f.out = `Error: listen EADDRINUSE: address already in use :::${port}`; f.exit = 1; }
      });
    },
    answers: async () => true,
  });
  assert.deepEqual(starts, [21_001, 21_002, 21_003]);
  assert.equal(r.port, 21_003);
});

test("an answer on the port from another program doesn't count while the program started hasn't said it listens", async () => {
  await assert.rejects(
    startOnPort({ ...opts, pick: async () => 21_001, start: (port) => fake(port, () => {}), answers: async () => true }),
    /the BFF never answered on port 21001/,
  );
});

test("a program that says it listens on another port than the one it was given isn't up", async () => {
  await assert.rejects(
    startOnPort({ ...opts, pick: async () => 21_001, start: (port) => fake(port, (f) => (f.says = 7403)), answers: async () => true }),
    /never answered on port 21001/,
  );
});

test("a program that exits for another reason fails with its output, and isn't started again", async () => {
  let starts = 0;
  await assert.rejects(
    startOnPort({
      ...opts,
      pick: async () => 21_001,
      start: (port) => {
        starts++;
        return fake(port, (f) => { f.out = "the BFF can't start: BFF_SESSION_KEY is missing"; f.exit = 1; });
      },
      answers: async () => true,
    }),
    (e: Error) => /exited before it answered/.test(e.message) && /BFF_SESSION_KEY is missing/.test(e.message),
  );
  assert.equal(starts, 1);
});

test("a program whose ports are taken on every try fails, naming the ports", async () => {
  let n = 21_000;
  await assert.rejects(
    startOnPort({
      ...opts,
      tries: 3,
      pick: async () => ++n,
      start: (port) => fake(port, (f) => { f.out = "listen EADDRINUSE"; f.exit = 1; }),
      answers: async () => true,
    }),
    /21001, 21002, 21003/,
  );
});

test("a program that says it listens but its port doesn't answer isn't up", async () => {
  await assert.rejects(
    startOnPort({ ...opts, pick: async () => 21_001, start: (port) => fake(port, (f) => (f.says = port)), answers: async () => false }),
    /never answered on port 21001/,
  );
});

test("a program that exits before its output arrives, which says its port is taken, is started again on another port", async () => {
  const ports = [21_001, 21_002];
  const starts: number[] = [];
  const r = await startOnPort({
    ...opts,
    pick: async () => ports.shift()!,
    start: (port) => {
      starts.push(port);
      return fake(port, (f) => {
        if (port === 21_002) f.says = port;
        else exitBeforeOutput(f, ["Error: listen ", `EADDRINUSE: address already in use :::${port}`]);
      });
    },
    answers: async () => true,
  });
  assert.deepEqual(starts, [21_001, 21_002]);
  assert.equal(r.port, 21_002);
});

test("a program that exits before its output arrives, for another reason, fails with all of its output", async () => {
  let starts = 0;
  await assert.rejects(
    startOnPort({
      ...opts,
      pick: async () => 21_001,
      start: (port) => {
        starts++;
        return fake(port, (f) => exitBeforeOutput(f, ["reading the settings; ", "the settings can't be read"]));
      },
      answers: async () => true,
    }),
    (e: Error) => /exited before it answered: reading the settings; the settings can't be read$/.test(e.message),
  );
  assert.equal(starts, 1);
});

test("a program that exits and never says its output has all arrived fails once the drain runs out, with what it wrote", async () => {
  await assert.rejects(
    startOnPort({
      ...opts,
      drain: 50,
      pick: async () => 21_001,
      start: (port) => fake(port, (f) => { f.out = "half of it"; f.exit = 1; f.pending = 1; }),
      answers: async () => true,
    }),
    /exited before it answered: half of it$/,
  );
});
