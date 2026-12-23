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
export const reviewLimit = 135_000;
export const recallLimit = 3;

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
    );
    CREATE TABLE IF NOT EXISTS pending_recalls (
      case_id TEXT PRIMARY KEY, created INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS office_store (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL
    );`);
    // Public database identity, stable across restarts of this SQLite file.
    this.db.prepare("INSERT OR IGNORE INTO office_store VALUES (1,?)").run(randomUUID());
    this.storeId = this.db.prepare("SELECT id FROM office_store WHERE singleton=1").get().id;
    if (!validID(this.storeId)) throw Error("Invalid office store identity.");
  }
  prune(now = Date.now()) {
    this.db.prepare("DELETE FROM cases WHERE created <= ?").run(now - ttl);
    this.db.prepare("DELETE FROM pending_recalls WHERE created <= ?").run(now - ttl);
    this.db.prepare("DELETE FROM pending_dispatch WHERE created <= ?").run(now - processingLimit);
    this.db.prepare("DELETE FROM admissions WHERE at <= ?").run(now - 86400000);
    // Keep a one-day tombstone so late retries cannot silently refile a purged case.
    this.db.prepare("DELETE FROM filings WHERE created <= ?").run(now - 86400000);
    const overdue = this.db.prepare("SELECT id FROM cases WHERE created <= ? AND json_extract(body,'$.status')='pending'");
    for (const {id} of overdue.all(now - processingLimit)) this.read(id, now);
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
        result = this.#admit(choice, now);
        if (result.id && digest) this.db.prepare("INSERT INTO filings VALUES (?,?,?)").run(digest, result.id, now);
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
    // The Nth newest admission must leave each rolling window before we can admit.
    const recent = this.db.prepare("SELECT at FROM admissions ORDER BY at DESC LIMIT 40").all();
    const minute = recent.length >= 6 ? recent[5].at + 60_000 - now : 0;
    const day = recent.length >= 40 ? recent[39].at + 86_400_000 - now : 0;
    if (minute > 0 || day > 0) return {
      status: 429, retryAfter: Math.ceil(Math.max(minute, day) / 1000),
      minuteFull: minute > 0, dayFull: day > 0
    };
    const id = randomUUID();
    const body = { id, choice, created: now, status: "pending", log: [] };
    this.db.prepare("INSERT INTO admissions VALUES (?)").run(now);
    this.db.prepare("INSERT INTO cases VALUES (?,?,?)").run(id, now, JSON.stringify(body));
    this.write(id, "filed", "Three carbon copies sent to the same tray.", {}, now);
    this.db.prepare("INSERT INTO pending_dispatch VALUES (?,?,?)").run(id, now, choice);
    return { status: 202, id };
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
  withdraw(id) {
    // Only a new withdrawal creates intent. Never backfill old terminal rows.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.write(id, "withdrawn", "Application withdrawn. The comma keeps its tail."))
        this.db.prepare("INSERT INTO pending_recalls(case_id,created) SELECT id,created FROM cases WHERE id=?").run(id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  pendingRecalls() {
    return this.db.prepare("SELECT case_id FROM pending_recalls WHERE attempts < ?").all(recallLimit);
  }
  claimRecall(id, now = Date.now()) {
    const intent = this.db.prepare("SELECT created,attempts FROM pending_recalls WHERE case_id=?").get(id);
    if (!intent) return null;
    const row = this.read(id);
    if (!validID(id) || row?.id !== id || row.status !== "withdrawn" || row.created !== intent.created ||
        now < row.created || now - row.created >= ttl || intent.attempts >= recallLimit) return 0;
    // Spend the shared budget before I/O, including attempts interrupted by a restart.
    return this.db.prepare("UPDATE pending_recalls SET attempts=attempts+1 WHERE case_id=? AND attempts<? RETURNING attempts")
      .get(id, recallLimit)?.attempts ?? 0;
  }
  confirmRecall(id) {
    this.db.prepare("DELETE FROM pending_recalls WHERE case_id=?").run(id);
  }
  read(id, now) {
    const stored = this.db.prepare("SELECT body FROM cases WHERE id=?").get(id);
    if (!stored) return;
    const row = JSON.parse(stored.body);
    // Pruning and workflow callbacks enforce the same deadline, even between polls.
    if (now !== undefined && row.status === "pending" && now - row.created >= processingLimit) {
      const started = row.log.some(item => item.key === "folder" &&
        item.at >= row.created && item.at - row.created < processingLimit);
      if (!started || now - row.created >= reviewLimit)
        this.#append(row, "expired", "The office timed out. Your comma is safe. Please try again.", {}, now);
    }
    return row;
  }
  write(id, key, text, detail = {}, now = Date.now()) {
    const row = this.read(id, now);
    if (!row || terminal.has(row.status) || row.log.some(item => item.key === key)) return false;
    this.#append(row, key, text, detail, now);
    return true;
  }
  stamp(id, { choice, runId, sentence, note, variant, fits }, now = Date.now()) {
    const row = this.read(id, now);
    if (!row || row.id !== id || row.choice !== choice || typeof runId !== "string" || !runId.trim() ||
        row.log.find(item => item.key === "folder")?.runId !== runId) return false;
    const saved = row.log.find(item => item.key === "eval");
    if (saved && (saved.variant !== variant || saved.fits !== fits || saved.length !== note.length)) return false;
    if (row.status === "retired") return Boolean(saved) && row.log.at(-1).runId === runId;
    if (row.status !== "pending" || row.log.some(item => item.key === "retired")) return false;
    // Stage a missing evaluation in memory. #append persists both entries in one UPDATE.
    if (!saved) row.log.push({ key: "eval", at: now, variant, fits, length: note.length,
      text: fits ? "Farewell fits the postcard." : "Farewell folded onto two lines." });
    this.#append(row, "retired", sentence + ".", { note, variant, runId }, now);
    const final = this.read(id);
    return final?.status === "retired" && final.log.at(-1).runId === runId;
  }
  #append(row, key, text, detail, now) {
    const { id } = row;
    row.log.push({ key, text, at: now, ...detail });
    if (terminal.has(key)) row.status = key;
    this.db.prepare("UPDATE cases SET body=? WHERE id=?").run(JSON.stringify(row), id);
    if (key !== "filed") this.forgetDispatch(id);
  }
}
