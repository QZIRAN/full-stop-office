import { createHash } from "node:crypto";
import { Ledger, validID } from "./office.mjs";

// Fixed column order, including all duplicate admission timestamps and tombstones.
const schema = {
  office_store: ["singleton", "id"],
  cases: ["id", "created", "body"],
  admissions: ["at"],
  filings: ["digest", "case_id", "created"],
  pending_dispatch: ["case_id", "created", "choice"],
  pending_recalls: ["case_id", "created", "attempts"]
};
const tables = Object.keys(schema);
const methods = [
  "prune", "reserve", "open", "pendingDispatches", "forgetDispatch", "claimRecovery",
  "withdraw", "pendingRecalls", "claimRecall", "confirmRecall", "read", "write", "stamp"
];
const table = "public.full_stop_ledger";

function check(ok) {
  if (!ok) throw new Error("Durable office state is unavailable or inconsistent");
}

// jsonb can reorder object keys. The checksum input uses ordered arrays only.
// This checksum detects accidental damage; it does not authenticate the database.
function checksum(data) {
  const ordered = tables.map(name => [name, data[name]]);
  return createHash("sha256").update(JSON.stringify([1, ordered])).digest("hex");
}
function snapshot(book) {
  const data = {};
  for (const name of tables) {
    const cols = schema[name];
    const rows = book.db.prepare(`SELECT ${cols.join(",")} FROM ${name} ORDER BY rowid`).all();
    data[name] = rows.map(row => cols.map(col => row[col]));
  }
  return { version: 1, data, checksum: checksum(data) };
}
function restore(book, doc, expected) {
  check(doc?.version === 1 && doc.data && Object.keys(doc.data).length === tables.length &&
    tables.every(name => Array.isArray(doc.data[name])) && doc.checksum === checksum(doc.data));
  const [[slot, id] = []] = doc.data.office_store;
  check(doc.data.office_store.length === 1 && slot === 1 && validID(id) &&
    (expected === undefined || expected === id));
  book.db.exec("DELETE FROM office_store");
  for (const name of tables) {
    const cols = schema[name];
    const insert = book.db.prepare(`INSERT INTO ${name} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`);
    for (const row of doc.data[name]) {
      check(Array.isArray(row) && row.length === cols.length &&
        row.every(v => typeof v === "string" || Number.isSafeInteger(v)));
      insert.run(...row);
    }
  }
  book.storeId = id;
}

async function transaction(pool, work) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await work(client);
    const commit = await client.query("COMMIT");
    check(commit.command === "COMMIT");
    return result;
  } catch (error) {
    discard = true;
    try { await client.query("ROLLBACK"); } catch { /* Connection is discarded below. */ }
    throw error;
  } finally {
    client.release(discard);
  }
}

async function locked(client, expected, fn) {
  const { rows } = await client.query(`SELECT document FROM ${table} WHERE slot = 1 FOR UPDATE`);
  check(rows.length === 1);
  const local = new Ledger();
  try {
    restore(local, rows[0].document, expected);
    if (fn === undefined) return local.storeId;
    const changes = local.db.prepare("SELECT total_changes() AS n");
    const before = changes.get().n;
    const result = fn(local);
    if (typeof result?.then === "function") {
      // Reject async callbacks before persisting anything, including their synchronous prefix.
      Promise.resolve(result).catch(() => {});
      throw new TypeError("atomic requires a synchronous callback");
    }
    if (changes.get().n !== before) {
      const update = await client.query(`UPDATE ${table} SET document = $1::jsonb WHERE slot = 1`,
        [JSON.stringify(snapshot(local))]);
      check(update.rowCount === 1);
    }
    return result;
  } finally {
    local.db.close();
  }
}

async function seed(client) {
  await client.query(`CREATE TABLE ${table} (
    slot smallint PRIMARY KEY CHECK (slot = 1), document jsonb NOT NULL
  )`);
  const fresh = new Ledger();
  try {
    const inserted = await client.query(`INSERT INTO ${table} (slot, document) VALUES (1, $1::jsonb)`,
      [JSON.stringify(snapshot(fresh))]);
    check(inserted.rowCount === 1);
  } finally {
    fresh.db.close();
  }
}

// Only a dedicated, empty database can enter this path. Reusing the command
// after a commit must never reseed the office, even if just the ledger is lost.
export async function initializeEmpty(pool, database, until) {
  return transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(1739014021, 2028)");
    const {rows} = await client.query(`
      SELECT current_database() AS db, NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
        WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
          AND c.relkind IN ('r','p','m','S','v','f')
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
            WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid
              AND d.deptype = 'e')
      ) AS empty`);
    check(rows.length === 1 && rows[0].db === database && rows[0].empty === true &&
      Number.isSafeInteger(until) && Date.now() < until);
    await client.query("CREATE TABLE public.full_stop_prepared (id uuid PRIMARY KEY)");
    await seed(client);
    const id = await locked(client);
    await client.query("INSERT INTO public.full_stop_prepared (id) VALUES ($1)", [id]);
    return id;
  });
}

// Call once per application start. The caller owns the injected pg.Pool.
// Supplying a pinned store ID forbids bootstrapping a different or empty database.
export async function openDurable(pool, expectedStoreId = undefined) {
  const storeId = await transaction(pool, async client => {
    // An absent row cannot be locked. Serialize first-time DDL and seeding together.
    await client.query("SELECT pg_advisory_xact_lock(1739014021, 2028)");
    const probe = await client.query(`SELECT to_regclass('${table}') IS NULL AS missing`);
    check(probe.rows.length === 1 && typeof probe.rows[0].missing === "boolean");
    if (probe.rows[0].missing) {
      check(expectedStoreId === undefined);
      await seed(client);
    }
    return locked(client, expectedStoreId);
  });
  const book = {
    storeId,
    async atomic(fn) {
      if (typeof fn !== "function") throw new TypeError("atomic requires a synchronous callback");
      return transaction(pool, client => locked(client, storeId, fn));
    }
  };
  for (const method of methods) {
    book[method] = async (...args) => book.atomic(local => {
      // Ledger's default clock runs after locking. read(id) remains a plain lookup.
      if (method === "read" && typeof args[1] === "function") args[1] = args[1]();
      return local[method](...args);
    });
  }
  return Object.freeze(book);
}
