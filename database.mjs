import { Pool } from "pg";
import { Ledger, validID } from "./office.mjs";
import { openDurable } from "./durable.mjs";
import { fileURLToPath } from "node:url";

export function poolFor(env) {
  const url = new URL(env.OFFICE_DATABASE_URL);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname ||
      !url.username || !url.password || url.pathname.length < 2 || url.search || url.hash)
    throw new Error("Use a dedicated internal database URL.");
  const pool = new Pool({connectionString: env.OFFICE_DATABASE_URL, max: 4,
    connectionTimeoutMillis: 4000, idleTimeoutMillis: 10000,
    statement_timeout: 6000, lock_timeout: 3500, idle_in_transaction_session_timeout: 8000});
  pool.on("error", () => console.error("Office database disconnected."));
  return pool;
}

export async function boot(env, cloud) {
  if (env.OFFICE_MODE === "setup" || env.OFFICE_SETUP_TARGET || env.OFFICE_SETUP_UNTIL)
    throw new Error("Remove all setup settings before normal startup.");
  if (!cloud && !env.OFFICE_DATABASE_URL && !env.OFFICE_STORE_ID)
    return new Ledger("office.sqlite");
  if (!validID(env.OFFICE_STORE_ID)) throw new Error("Pin the provisioned office store.");
  const pool = poolFor(env);
  try { return await openDurable(pool, env.OFFICE_STORE_ID); }
  catch (err) { await pool.end(); throw err; }
}

// This is a separate one-time operator action. Server starts never seed a new store.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] !== "--initialize" || process.env.OFFICE_STORE_ID || process.env.RENDER || process.env.OFFICE_MODE) throw new Error();
    const pool = poolFor(process.env);
    try { console.log((await openDurable(pool)).storeId); }
    finally { await pool.end(); }
  } catch {
    console.error("Office store initialization failed.");
    process.exitCode = 1;
  }
}
