// Step definitions for features/pbi-482-dashboard-client-only-7400.feature. The untagged scenarios read the realm
// import the AppHost hands Keycloak, through PBI 169's "I read the realm import the AppHost gives Keycloak", and check
// the "dashboard" client's redirect URIs, web origins and post-logout redirect URIs. The @local scenarios talk to the
// AppHost's Keycloak on 7430 and the BFF on 7400. The owner runs them.
// Reused steps: "{string} is up" is PBI 6's; "a browser starts sign-in for the {string} client with a redirect back to
// {string}" is PBI 169's; "I open {string} with no session", "I'm sent to Keycloak's sign-in page on port {int}",
// "I sign in there as the test owner", "I'm back on {string} signed in" and "the Floor shows" are PBI 281's.
// Given and When record what they find. Every assertion is in a Then.
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import {
  accepts,
  client,
  ctx as pbi169,
  loadRealm,
  needRealm,
  realmUrl,
} from "./pbi-169.steps.ts";
import {
  browse,
  ctx as pbi281,
  describeOutcome,
  failed,
  follow,
  testOwner,
} from "./pbi-281.steps.ts";

const long = { timeout: 600_000 };

type Json = Record<string, any>;
type Page = { status: number; body: string } | null;

type Ctx = {
  /** Keycloak's answer to the sign-out request. */
  signOut?: Page;
};

function ctx(world: object): Ctx {
  const w = world as { pbi482?: Ctx };
  w.pbi482 ??= {};
  return w.pbi482;
}

function dashboard(world: object, id: string): Json {
  const cl = client(needRealm(pbi169(world)), id);
  assert.ok(cl, `no client "${id}" in the realm import`);
  return cl;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function redirectUris(cl: Json): string[] {
  return strings(cl.redirectUris);
}

function webOrigins(cl: Json): string[] {
  return strings(cl.webOrigins);
}

/** Keycloak keeps post-logout redirect URIs in one attribute, split by "##". "+" means "the same as the redirect URIs". */
function postLogoutUris(cl: Json): string[] {
  const raw = cl.attributes?.["post.logout.redirect.uris"];
  if (typeof raw !== "string" || raw.trim() === "") return [];
  return raw.split("##").map((u) => u.trim()).filter(Boolean).flatMap((u) => (u === "+" ? redirectUris(cl) : [u]));
}

/** True when `uri` is `origin` itself, or a path under it. A wildcard straight after the port isn't "on" it. */
function isOn(uri: string, origin: string): boolean {
  return uri === origin || uri.startsWith(`${origin}/`);
}

/** Every address a person could be sent to on `origin`: the root, the BFF's callback, and any path. */
function addressesOn(origin: string): string[] {
  return [origin, `${origin}/`, `${origin}/auth/callback`, `${origin}/anything`];
}

/** A wildcard that doesn't pin a scheme, host and port before a "/": it lets in any host or any port. */
function isOpenWildcard(uri: string): boolean {
  const star = uri.indexOf("*");
  if (star < 0) return false;
  return !/^[a-z][a-z0-9+.-]*:\/\/[^/*]+\//i.test(uri.slice(0, star));
}

// ---- Sign-in redirects ----

Then("the {string} client has at least one sign-in redirect address", function (id: string) {
  const uris = redirectUris(dashboard(this, id));
  assert.ok(uris.length > 0, `"${id}" has no redirect URIs`);
});

Then("every sign-in redirect address of the {string} client is on {string}", function (id: string, origin: string) {
  const uris = redirectUris(dashboard(this, id));
  const off = uris.filter((u) => !isOn(u, origin));
  assert.deepEqual(off, [], `"${id}" has redirect URIs that aren't on ${origin}`);
});

Then("the {string} client doesn't accept sign-in redirects to {string}", function (id: string, origin: string) {
  const uris = redirectUris(dashboard(this, id));
  const let_in = addressesOn(origin).filter((a) => accepts(uris, a));
  assert.deepEqual(let_in, [], `"${id}" redirect URIs ${JSON.stringify(uris)} accept these addresses`);
});

Then("no sign-in redirect address of the {string} client is a wildcard that matches any host or port", function (id: string) {
  const open = redirectUris(dashboard(this, id)).filter(isOpenWildcard);
  assert.deepEqual(open, [], `"${id}" has redirect URIs that match any host or port`);
});

Then("the {string} client accepts sign-in redirects to {string}", function (id: string, url: string) {
  const uris = redirectUris(dashboard(this, id));
  assert.ok(accepts(uris, url), `"${id}" redirect URIs ${JSON.stringify(uris)} don't cover ${url}`);
});

// ---- Web origins ----

Then("the {string} client has at least one web origin", function (id: string) {
  const origins = webOrigins(dashboard(this, id));
  assert.ok(origins.length > 0, `"${id}" has no web origins`);
});

Then("every web origin of the {string} client is {string}", function (id: string, origin: string) {
  const origins = webOrigins(dashboard(this, id));
  const others = origins.filter((o) => o !== origin);
  assert.deepEqual(others, [], `"${id}" has web origins other than ${origin}`);
});

Then("no web origin of the {string} client is {string}", function (id: string, origin: string) {
  const origins = webOrigins(dashboard(this, id));
  assert.ok(!origins.some((o) => o === origin || o === `${origin}/`), `"${id}" trusts ${origin} as a web origin: ${JSON.stringify(origins)}`);
});

Then("no web origin of the {string} client is a wildcard that trusts every origin", function (id: string) {
  const origins = webOrigins(dashboard(this, id));
  const open = origins.filter((o) => o.includes("*"));
  assert.deepEqual(open, [], `"${id}" has web origins that trust every origin`);
});

// ---- Post-logout redirects ----

Then("the {string} client has at least one post-logout redirect address", function (id: string) {
  const uris = postLogoutUris(dashboard(this, id));
  assert.ok(uris.length > 0, `"${id}" has no post-logout redirect URIs`);
});

Then("every post-logout redirect address of the {string} client is on {string}", function (id: string, origin: string) {
  const uris = postLogoutUris(dashboard(this, id));
  const off = uris.filter((u) => !isOn(u, origin));
  assert.deepEqual(off, [], `"${id}" has post-logout redirect URIs that aren't on ${origin}`);
});

Then("the {string} client doesn't accept post-logout redirects to {string}", function (id: string, origin: string) {
  const uris = postLogoutUris(dashboard(this, id));
  const let_in = addressesOn(origin).filter((a) => accepts(uris, a));
  assert.deepEqual(let_in, [], `"${id}" post-logout redirect URIs ${JSON.stringify(uris)} accept these addresses`);
});

Then("the {string} client accepts post-logout redirects to {string}", function (id: string, url: string) {
  const uris = postLogoutUris(dashboard(this, id));
  assert.ok(accepts(uris, url), `"${id}" post-logout redirect URIs ${JSON.stringify(uris)} don't cover ${url}`);
});

// ---- Keycloak live on 7430 (@local) ----

const INVALID_REDIRECT = /invalid[^<]{0,40}redirect|redirect_uri/i;
const SIGN_IN_FORM = /id="kc-form-login"|name="password"/;

Given("the test owner is signed in through the {string} client", long, async function (_id: string) {
  // The BFF on 7400 is the dashboard client: signing in there leaves Keycloak's session cookies in the browser's jar.
  const c = pbi281(this);
  c.jar.clear();
  const page = await follow(c, "http://localhost:7400/auth/login");
  if (failed(page.reply)) return;
  const html = page.reply.body.toString("utf8");
  const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
  if (!action) return;
  const owner = testOwner();
  const to = new URL(action, page.url).href;
  const posted = await browse(c, to, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: Buffer.from(new URLSearchParams({ username: owner.username, password: owner.password, credentialId: "" }).toString()),
  });
  await follow(c, to, posted);
});

When("the browser asks Keycloak to sign the test owner out and send them back to {string}", long, async function (url: string) {
  const c169 = pbi169(this);
  loadRealm(c169);
  const q = new URLSearchParams({ client_id: "dashboard", post_logout_redirect_uri: `${url}/` });
  const r = await browse(pbi281(this), `${realmUrl(c169.realm ?? null)}/protocol/openid-connect/logout?${q}`);
  ctx(this).signOut = failed(r) ? null : { status: r.status, body: r.body.toString("utf8") };
});

Then("Keycloak refuses with an invalid redirect error", function () {
  // Sign-out's answer if the scenario asked to sign out, else PBI 169's sign-in answer.
  const answer = ctx(this).signOut !== undefined ? ctx(this).signOut : pbi169(this).signIn;
  assert.ok(answer, "Keycloak never answered");
  assert.equal(answer.status, 400, `Keycloak answered ${answer.status}`);
  assert.match(answer.body, INVALID_REDIRECT, "Keycloak's answer isn't an invalid redirect error");
});

Then("Keycloak shows its sign-in page rather than an invalid redirect error", function () {
  const answer = pbi169(this).signIn;
  assert.ok(answer, "Keycloak never answered");
  assert.equal(answer.status, 200, `Keycloak answered ${answer.status}`);
  assert.match(answer.body, SIGN_IN_FORM, "Keycloak's answer isn't its sign-in form");
});

When("I sign in on Keycloak's sign-in page as the test owner with a wrong password", long, async function () {
  const c = pbi281(this);
  if (!c.page || failed(c.page.reply)) return;
  const html = c.page.reply.body.toString("utf8");
  const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
  if (!action) return;
  const owner = testOwner();
  const to = new URL(action, c.page.url).href;
  const posted = await browse(c, to, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: Buffer.from(new URLSearchParams({ username: owner.username, password: `${owner.password}-wrong`, credentialId: "" }).toString()),
  });
  c.backOn = await follow(c, to, posted);
});

Then("Keycloak shows its sign-in page again with an error", function () {
  const c = pbi281(this);
  assert.ok(c.backOn, "nobody tried to sign in");
  assert.ok(!failed(c.backOn.reply), `${c.backOn.url}: ${describeOutcome(c.backOn.reply)}`);
  assert.equal(new URL(c.backOn.url).port, "7430", `the browser ended on ${c.backOn.url}`);
  const body = c.backOn.reply.body.toString("utf8");
  assert.match(body, SIGN_IN_FORM, "the page isn't Keycloak's sign-in form");
  assert.match(body, /Invalid username or password|input-error|kc-feedback/i, "the sign-in page shows no error");
});

Then("{string} holds no session for the browser", long, async function (url: string) {
  const c = pbi281(this);
  const floor = await browse(c, new URL("/bff/v1/floor", url).href);
  assert.ok(!failed(floor), `/bff/v1/floor: ${describeOutcome(floor)}`);
  assert.equal(floor.status, 401, "the browser is signed in");
});
