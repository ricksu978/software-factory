// The migrate entry point: the `migrate` resource locally and the migrate job in Azure (plan Task 4).
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type pg from "pg";
import { parse } from "yaml";
import { seedOwner } from "../../scripts/seed-owner.ts";
import { createPool, migrate } from "./db.ts";
import { localIssuer, readRealm, realmTestOwner } from "./keycloak-owner.ts";

type Source = { repo: string; installationId: number; owner: { type: "user" | "org"; login: string }; projectNumber: number; fieldMap: unknown; trustedBot?: string };

async function upsertSources(pool: pg.Pool, file: string): Promise<void> {
  const sources = (parse(readFileSync(file, "utf8")) ?? []) as Source[];
  for (const s of sources) {
    const repo = await pool.query<{ id: string }>(
      // trustedBot names the App's bot login. An entry without one keeps whatever trusted_bot the row already holds.
      `insert into repo (host_adapter, url, installation_id, trusted_bot) values ('github', $1, $2, $3)
       on conflict (url) do update set installation_id = excluded.installation_id,
         trusted_bot = coalesce(excluded.trusted_bot, repo.trusted_bot) returning id`,
      [`https://github.com/${s.repo}`, s.installationId, s.trustedBot || null],
    );
    const projectUrl = `https://github.com/${s.owner.type === "org" ? "orgs" : "users"}/${s.owner.login}/projects/${s.projectNumber}`;
    await pool.query(
      `insert into backlog_source (adapter, url, owner_type, owner_login, project_number, field_map, repo_map)
       values ('github', $1, $2, $3, $4, $5, $6)
       on conflict (url) do update set field_map = excluded.field_map, repo_map = backlog_source.repo_map || excluded.repo_map`,
      [projectUrl, s.owner.type, s.owner.login, s.projectNumber, JSON.stringify(s.fieldMap ?? {}), JSON.stringify({ [s.repo]: repo.rows[0].id })],
    );
  }
}

/** Each service's principal setting and the role its principal gets (redesign §08). */
const SERVICE_PRINCIPALS = [
  ["FACTORY_BFF_PRINCIPAL", "factory_bff"],
  ["FACTORY_API_PRINCIPAL", "factory_app"],
  ["FACTORY_WORKER_PRINCIPAL", "factory_app"],
  ["FACTORY_CELL_API_PRINCIPAL", "factory_app"],
] as const;

export type PrincipalGrant = { principal: string; role: "factory_app" | "factory_bff" };

/**
 * The principals migrate makes members of a factory role. Each service's own setting maps onto its role. With none of
 * them set, today's single FACTORY_APP_PRINCIPAL maps onto factory_app, so a deploy that hasn't split its identities
 * keeps working.
 */
export function principalGrants(env: NodeJS.ProcessEnv): PrincipalGrant[] {
  const grants: PrincipalGrant[] = SERVICE_PRINCIPALS.filter(([key]) => env[key]).map(([key, role]) => ({ principal: env[key]!, role }));
  if (grants.length === 0 && env.FACTORY_APP_PRINCIPAL) grants.push({ principal: env.FACTORY_APP_PRINCIPAL, role: "factory_app" });
  return grants;
}

/**
 * Azure only: makes a service's Entra principal a member of its role, so that role's grants apply to the service. It
 * runs as the database's Entra admin, the migrate job's identity. pgaadauth_create_principal exists only on Azure
 * Postgres, so it's called only when the role is missing, and only the Azure job sets the principal settings.
 * https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/how-to-manage-azure-ad-users
 */
async function ensurePrincipal(pool: pg.Pool, { principal, role }: PrincipalGrant): Promise<void> {
  const exists = await pool.query("select 1 from pg_roles where rolname = $1", [principal]);
  if (exists.rowCount === 0) await pool.query("select * from pg_catalog.pgaadauth_create_principal($1, false, false)", [principal]);
  await pool.query(`grant ${role} to "${principal.replaceAll('"', '""')}"`);
}

/** The local Keycloak realm's test owner: the realm's issuer and the subject the realm import gives it. */
async function localOwner(env: NodeJS.ProcessEnv): Promise<{ issuer: string; subject: string }> {
  const owner = realmTestOwner(readRealm());
  return { issuer: await localIssuer(env, owner.realm), subject: owner.subject };
}

/**
 * The seed-owner words for the local realm's test owner. It is always a product owner, with or without a dev login, so
 * whoever signs in to a local factory can sign off scenarios (PBI 485). With FACTORY_DEV_LOGIN it also holds that login
 * as its GitHub login, so its /approve comments and reviews count (step 9). Only a local run calls this, so a published
 * migrate makes no one a product owner.
 */
export function localOwnerSeed(owner: { issuer: string; subject: string }, env: NodeJS.ProcessEnv): string[] {
  const login = env.FACTORY_DEV_LOGIN ? [`github-login=${env.FACTORY_DEV_LOGIN}`] : [];
  return [`issuer=${owner.issuer}`, `subject=${owner.subject}`, ...login, "product-owner"];
}

export async function main(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (args[0] === "seed-owner") {
    const pool = createPool(env.FACTORY_DB_URI);
    try {
      // The seed goes in before 025 and commits, so its replaces= can give a user known only by a provider an issuer
      // that 025 needs to find before it drops provider. Then the rest of the migrations run.
      await migrate(pool, {}, "025");
      await seedOwner(pool, args.slice(1));
      await migrate(pool);
      return 0;
    } catch (e) {
      console.error((e as Error).message);
      return 1;
    } finally {
      await pool.end();
    }
  }
  if (args.length > 0) {
    console.error(`unknown argument: ${args[0]}`);
    return 1;
  }
  const pool = createPool(env.FACTORY_DB_URI);
  try {
    // Locally the realm's test owner is the owner (redesign step 5), keyed by issuer and subject, so someone can sign
    // in through Keycloak as an owner. The issuer comes first: under floating ports a Keycloak that doesn't answer
    // fails migrate before it changes anything.
    const local = env.FACTORY_ENV === "local" ? await localOwner(env) : undefined;
    // Migration 025 moves the dev owner of earlier versions onto this owner, in the transaction that drops provider.
    await migrate(pool, local ? { "factory.owner_issuer": local.issuer, "factory.owner_subject": local.subject } : {});
    for (const g of principalGrants(env)) await ensurePrincipal(pool, g);
    const sources = env.FACTORY_SOURCES ?? "config/sources.yml";
    if (existsSync(sources)) await upsertSources(pool, sources);
    if (local) {
      await seedOwner(pool, localOwnerSeed(local, env));
      // Keeps PBI 2's restart scenario working: each local run adds one probe row.
      await pool.query("create table if not exists probe_runs (id serial primary key, at timestamptz not null default now())");
      await pool.query("insert into probe_runs default values");
    }
    return 0;
  } catch (e) {
    // The stack too: this catches every step of migrate, not just the Keycloak lookup.
    console.error((e as Error).stack ?? String(e));
    return 1;
  } finally {
    await pool.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
