// Adds the factory's first owner (plan Task 15). It runs only through `migrate-cli.ts seed-owner`, which in Azure is
// the migrate job, the one identity the database's firewall admits. The words carry no leading dashes, because az
// would read a dash-prefixed word after --args as its own option.
import type pg from "pg";

const WORDS = ["issuer", "subject", "email", "github-login", "replaces"];

/** An issuer is an http or https URL, such as a Keycloak realm (redesign §08, step 5). */
function isIssuerUrl(issuer: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(issuer).protocol);
  } catch {
    return false;
  }
}

/**
 * Inserts or promotes one owner from `issuer=<url> subject=<id> [email=<e>] [github-login=<login>] [product-owner]`.
 * A user is known only by issuer and subject (redesign step 9).
 *
 * `replaces=<kind>:<subject>` names a user added before step 9 and known only by that sign-in kind and subject, such
 * as `google:1234`. That user takes the issuer and subject in place, so all it did stays its own. Its role stays as it
 * was, so a viewer or operator named in 025's error isn't made an owner. If a user with that issuer and subject
 * already exists, the old user is folded into it instead, keeping the higher of the two roles. It works only until
 * migration 025, which refuses to run while such a user remains.
 */
export async function seedOwner(pool: pg.Pool, words: string[]): Promise<void> {
  const v: Record<string, string> = {};
  let productOwner = false;
  for (const w of words) {
    const [key, ...rest] = w.split("=");
    if (w === "product-owner") productOwner = true;
    else if (rest.length && WORDS.includes(key)) v[key] = rest.join("=");
    else throw new Error(`seed-owner doesn't know the word ${w}; it takes issuer=<the sign-in issuer URL> and subject=<id>`);
  }
  if (v.issuer === undefined) throw new Error("seed-owner needs issuer=<the sign-in issuer URL>");
  if (!isIssuerUrl(v.issuer)) throw new Error(`seed-owner's issuer= must be a URL, such as https://id.example.com/realms/factory`);
  if (!v.subject) throw new Error("seed-owner needs subject=<the sign-in subject id>");
  const c = await pool.connect();
  try {
    await c.query("begin");
    if (v.replaces !== undefined) {
      const rekey = await c.query<{ fn: string | null }>("select to_regprocedure('factory_rekey_user(text, text, text)')::text as fn");
      if (!rekey.rows[0].fn) throw new Error("seed-owner's replaces= has nothing to replace: every user already has an issuer");
      await c.query("select factory_rekey_user($1, $2, $3)", [v.replaces, v.issuer, v.subject]);
    }
    await upsert(c, v, productOwner, v.replaces !== undefined);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}

/** With `keepRole`, an existing user keeps its role, as one named by `replaces=` does. */
async function upsert(c: pg.PoolClient, v: Record<string, string>, productOwner: boolean, keepRole: boolean): Promise<void> {
  await c.query(
    `insert into "user" (issuer, subject, email, github_login, role, product_owner) values ($1, $2, $3, $4, 'owner', $5)
     on conflict (issuer, subject) do update set email = coalesce(excluded.email, "user".email),
       github_login = coalesce(excluded.github_login, "user".github_login),
       role = case when $6 then "user".role else 'owner' end,
       product_owner = "user".product_owner or excluded.product_owner`,
    [v.issuer, v.subject, v.email ?? null, v["github-login"] ?? null, productOwner, keepRole],
  );
}
