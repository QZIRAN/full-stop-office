import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { NonRetriableError } from "inngest";

export const phrases = Object.freeze({
  today: "You’ve done enough for today",
  inbox: "The inbox can wait",
  rest: "It’s okay to rest"
});
export const panel = Object.freeze([
  { desk: "tail", priority: 0, vote: "Tail donated to a very small hammock." },
  { desk: "breath", priority: 45, vote: "One long exhale approved." },
  { desk: "word", priority: 15, vote: "Next word agrees to start fresh." }
]);
export const validID = id => typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);
export const isChoice = key => typeof key === "string" && Object.hasOwn(phrases, key);
export const terminal = new Set(["retired", "withdrawn", "expired", "failed"]);
export const ttl = 15 * 60_000;
export const processingLimit = 45_000;

export function inspect({ id, choice, mark }) {
  if (!validID(id) || !isChoice(choice) || mark !== ",")
    throw new NonRetriableError("Only an employed comma may apply.");
  return phrases[choice];
}

export function tally(id, ballots) {
  const unique = new Set(ballots.map(b => b.desk));
  return ballots.every(b => b.id === id) && panel.every(d => unique.has(d.desk)) &&
    unique.size === panel.length;
}

// One Node process owns this short-lived projection. Each mutation is synchronous,
// so a withdrawal and a final stamp cannot both win. The engine owns orchestration.
export class Ledger {
  constructor(filename = ":memory:") {
    this.db = new DatabaseSync(filename);
    this.db.exec(`CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY, created INTEGER, body TEXT
    ); CREATE TABLE IF NOT EXISTS admissions (at INTEGER);
    CREATE TABLE IF NOT EXISTS filings (
      digest TEXT PRIMARY KEY, case_id TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pending_dispatch (
      case_id TEXT PRIMARY KEY, created INTEGER NOT NULL, choice TEXT NOT NULL
    );`);
  }
  prune(now = Date.now()) {
    this.db.prepare("DELETE FROM cases WHERE created <= ?").run(now - ttl);
    this.db.prepare("DELETE FROM pending_dispatch WHERE created <= ?").run(now - processingLimit);
    this.db.prepare("DELETE FROM admissions WHERE at <= ?").run(now - 86400000);
    // Keep a one-day tombstone so late retries cannot silently refile a purged case.
    this.db.prepare("DELETE FROM filings WHERE created <= ?").run(now - 86400000);
    const overdue = this.db.prepare("SELECT id FROM cases WHERE created <= ? AND json_extract(body,'$.status')='pending'");
    for (const {id} of overdue.all(now - processingLimit))
      this.write(id, "expired", "The office timed out. Your comma is safe. Please try again.", {}, now);
  }
  reserve(choice, key, lookupOnly = false, now = Date.now()) {
    const digest = key && createHash("sha256").update(key).digest("hex");
    // Commit the send intent, admission, case and optional key together.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.prune(now);
      const prior = digest && this.db.prepare("SELECT case_id FROM filings WHERE digest=?").get(digest);
      let result;
      if (prior) {
        const row = this.read(prior.case_id);
        result = !row ? { status: 410 } : row.choice !== choice ? { status: 409 } : { status: 200, row };
      } else if (lookupOnly) {
        result = { status: 404 };
      } else {
        const id = this.#admit(choice, now);
        if (id && digest) this.db.prepare("INSERT INTO filings VALUES (?,?,?)").run(digest, id, now);
        result = id ? { status: 202, id } : { status: 429 };
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  open(choice, now = Date.now()) {
    return this.reserve(choice, undefined, false, now).id ?? null;
  }
  #admit(choice, now) {
    const count = span => this.db.prepare("SELECT count(*) AS n FROM admissions WHERE at > ?")
      .get(now - span).n;
    if (count(60_000) >= 6 || count(86400000) >= 40) return null;
    const id = randomUUID();
    const body = { id, choice, created: now, status: "pending", log: [] };
    this.db.prepare("INSERT INTO admissions VALUES (?)").run(now);
    this.db.prepare("INSERT INTO cases VALUES (?,?,?)").run(id, now, JSON.stringify(body));
    this.write(id, "filed", "Three carbon copies sent to the same tray.", {}, now);
    this.db.prepare("INSERT INTO pending_dispatch VALUES (?,?,?)").run(id, now, choice);
    return id;
  }
  pendingDispatches() {
    this.prune();
    return this.db.prepare("SELECT case_id FROM pending_dispatch ORDER BY created, case_id").all();
  }
  forgetDispatch(id) {
    this.db.prepare("DELETE FROM pending_dispatch WHERE case_id=?").run(id);
  }
  claimRecovery(id, now = Date.now()) {
    // Consume the sole restart attempt before I/O. Never infer intent from old cases.
    const intent = this.db.prepare("DELETE FROM pending_dispatch WHERE case_id=? RETURNING created, choice").get(id);
    if (!intent || !validID(id) || !isChoice(intent.choice) ||
        !Number.isSafeInteger(intent.created) || intent.created > now || now - intent.created >= processingLimit) return;
    const row = this.read(id);
    if (row?.id === id && row.created === intent.created && row.choice === intent.choice &&
        row.status === "pending" && row.log?.length === 1 && row.log[0]?.key === "filed")
      return row.choice;
  }
  read(id) {
    const row = this.db.prepare("SELECT body FROM cases WHERE id=?").get(id);
    return row && JSON.parse(row.body);
  }
  write(id, key, text, detail = {}, now = Date.now()) {
    const row = this.read(id);
    if (!row || terminal.has(row.status) || row.log.some(item => item.key === key)) return false;
    row.log.push({ key, text, at: now, ...detail });
    if (terminal.has(key)) row.status = key;
    this.db.prepare("UPDATE cases SET body=? WHERE id=?").run(JSON.stringify(row), id);
    if (key !== "filed") this.forgetDispatch(id);
    return true;
  }
}
