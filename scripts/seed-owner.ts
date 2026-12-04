// Adds the factory's first owner (plan Task 15). It runs only through `migrate-cli.ts seed-owner`, which in Azure is
// the migrate job, the one identity the database's firewall admits. The words carry no leading dashes, because az
// would read a dash-prefixed word after --args as its own option.
import type pg from "pg";

const WORDS = ["issuer", "subject", "email", "github-login"];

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
  await pool.query(
    `insert into "user" (issuer, subject, email, github_login, role, product_owner) values ($1, $2, $3, $4, 'owner', $5)
     on conflict (issuer, subject) do update set email = coalesce(excluded.email, "user".email),
       github_login = coalesce(excluded.github_login, "user".github_login), role = 'owner',
       product_owner = "user".product_owner or excluded.product_owner`,
    [v.issuer, v.subject, v.email ?? null, v["github-login"] ?? null, productOwner],
  );
}
