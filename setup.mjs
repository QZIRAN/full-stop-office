// Separate startup command for the first deployment only. No public setup API.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { initializeEmpty, openDurable } from "./durable.mjs";
import { poolFor } from "./database.mjs";

function requireSetup(ok) {
  if (!ok) throw new Error("Check the one-time setup settings.");
}

export function plan(env, now = Date.now()) {
  const until = Number(env.OFFICE_SETUP_UNTIL);
  const port = Number(env.PORT);
  const url = new URL(env.OFFICE_DATABASE_URL);
  requireSetup(env.RENDER === "true" && env.RENDER_SERVICE_TYPE === "web" &&
    env.IS_PULL_REQUEST === "false" && env.OFFICE_MODE === "setup" &&
    !env.OFFICE_STORE_ID &&
    !Object.entries(env).some(([key, value]) => key.startsWith("INNGEST_") && value));
  requireSetup(Number.isInteger(port) && port >= 1 && port <= 65535 &&
    Number.isSafeInteger(until) && until > now && until <= now + 30*60_000);
  // Require the short internal Render host and a separately confirmed target.
  requireSetup(["postgres:", "postgresql:"].includes(url.protocol) &&
    /^dpg-[a-z0-9-]+$/.test(url.hostname) && (!url.port || url.port === "5432") &&
    /^\/[a-z0-9_]+$/.test(url.pathname) && url.username && url.password &&
    !url.hash && !url.search && env.OFFICE_SETUP_TARGET === url.hostname + url.pathname);
  return { port, until, database:url.pathname.slice(1) };
}

export function readyServer() {
  const ready = createServer((req,res) => {
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Content-Type","application/json");
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200);
      res.end('{"mode":"setup","ready":true}');
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  ready.maxConnections = 32;
  return ready;
}

export async function prepare(env, connect = poolFor) {
  const { port, database, until } = plan(env);
  const pool = connect(env);
  try {
    const id = await initializeEmpty(pool, database, until);
    const reopened = await openDurable(pool, id);
    requireSetup(reopened.storeId === id);
    return { port, id };
  } finally {
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length === 3 && process.argv[2] === "--deadline") {
    console.log(Date.now() + 30*60_000);
  } else {
    try {
      requireSetup(process.argv.length === 3 && process.argv[2] === "--first-start");
      const { port, id } = await prepare(process.env);
      // An operator can recover the pin from the private service log even if binding fails.
      console.log("OFFICE_STORE_ID=" + id);
      const service = readyServer();
      service.on("error", () => {
        console.error("Setup listener unavailable. Preserve the existing store.");
        process.exitCode = 1;
      });
      service.listen(port,"0.0.0.0");
    } catch {
      console.error("Setup stopped. Inspect the deployment and database before retrying.");
      process.exitCode = 1;
    }
  }
}
