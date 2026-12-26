// #1168: no module under src/ makes its own GitHub API client or sends to GitHub's API itself; each takes its client
// from the tracker's module. The test reads the `src/` folder this file sits in, so a scratch copy of src/ is checked
// by running the copy's file.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { ownClients } from "./own-clients.ts";

/** The modules that may name GitHub's API host or the gh CLI anyway, each with its reason; they are still checked for clients made any other way. Keep this list short. */
const EXCEPTIONS: Record<string, string> = {
  "src/adapters/github/own-clients.ts": "this check names the host and the gh CLI to look for them; it sends nothing",
  "src/scheduler/launcher.ts": "its egress allow list names api.github.com so cells may reach it; it sends nothing itself",
};

test("no module under src/ makes its own GitHub API client", () => {
  const found = ownClients(join(import.meta.dirname, "..", ".."), EXCEPTIONS);
  assert.deepEqual(found, [], `these modules make their own GitHub API client; take it from src/adapters/github/rate-limit.ts instead:\n${found.join("\n")}`);
});
