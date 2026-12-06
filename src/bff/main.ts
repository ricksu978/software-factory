// The BFF (redesign step 7a, 2026-11-07 design §04, §09, §10 and §12): the one service the browser talks to.
// It signs people in at OIDC_ISSUER with the authorization code flow and PKCE, keeps sessions in Postgres as
// factory_bff, and answers on PORT, or 7400, the factory's address since the cut-over (step 9a).
// Settings: FACTORY_DB_URI, OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_SCOPES, BFF_SESSION_KEY, PORT,
// BFF_ORIGIN, the address the browser reaches it on, and API_URL, the API's base address. It refuses to start without a
// usable BFF_SESSION_KEY.
// Routes: GET /auth/login, GET /auth/callback, POST /auth/logout, GET /auth/session, and, since step 7b, /bff/v1/*,
// which it forwards to the API's /v1/*, streaming /bff/v1/events, and, since step 7c, POST /webhooks/github, which it
// passes to the API's /webhooks/github byte for byte (src/bff/app.ts). Since step 8a it serves the SPA that
// `npm run build` writes to web/dist on every other GET (src/bff/spa.ts).
import { serve } from "@hono/node-server";
import { join } from "node:path";
import { createBff } from "./app.ts";
import { pgSessions, rolePool } from "./session.ts";
import { readSettings, type BffSettings } from "./settings.ts";

export { BFF_PORT } from "./settings.ts";
export { BFF_DB_ROLE } from "./session.ts";

/**
 * Reads the BFF's settings from `env` (src/bff/settings.ts) and serves it on PORT, or BFF_PORT when PORT isn't set.
 * Throws, naming the setting, when one is missing or malformed.
 */
export async function main(env: Record<string, string | undefined>): Promise<{ stop(): Promise<void> }> {
  let settings: BffSettings;
  try {
    settings = readSettings(env);
  } catch (e) {
    throw new Error(`the BFF can't start: ${(e as Error).message}`);
  }

  // Whatever login FACTORY_DB_URI or the managed identity carries, every connection switches to factory_bff before its
  // first query. A connection that can't switch is closed, and the query that wanted it fails (rolePool).
  const pool = rolePool(settings.dbUri);

  const app = createBff({
    issuer: settings.issuer,
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    scopes: settings.scopes,
    origin: settings.origin,
    key: settings.key,
    sessions: pgSessions(pool),
    apiUrl: settings.apiUrl,
    spaDir: join(import.meta.dirname, "..", "..", "web", "dist"),
  });

  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, port: settings.port }, (info) => {
      console.log(`the BFF is listening on port ${info.port}, for ${settings.origin}, signing in at ${settings.issuer}`);
      resolve(s);
    });
    s.once("error", reject);
  });

  let stopping: Promise<void> | undefined;
  return {
    stop() {
      // close() only calls back once every connection has ended, and the Floor holds an event stream open for up to
      // five minutes, so drop the open connections rather than wait for them.
      stopping ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ("closeAllConnections" in server) server.closeAllConnections();
      }).then(() => pool.end());
      return stopping;
    },
  };
}

if (import.meta.main) {
  main(process.env).then(
    (bff) => {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.once(signal, () => void bff.stop().finally(() => process.exit(0)));
      }
    },
    (e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
