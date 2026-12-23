// verify.mjs supplies clean copies, a pre-upgrade Ledger and local dependencies.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { Ledger, processingLimit, ttl } from "./office.mjs";
import { Ledger as Previous } from "./pre-dispatch.mjs";
import { buildServer } from "./server.mjs";
import { createOffice, copies } from "./flows.mjs";

const baseline = process.env.DISPATCH_BASELINE === "1";
const count = (book, table) => book.db.prepare("SELECT count(*) AS n FROM " + table).get().n;
function seed(file, setup, Type = Ledger) {
  const book = new Type(file);
  try { return setup(book); } finally { book.db.close(); }
}
function fixture(t, file, onSend) {
  const book = new Ledger(file), sends = [];
  t.after(() => book.db.close());
  const office = createOffice(book);
  assert.equal(office.functions.length, 5);
  office.client.send = async event => {
    sends.push(structuredClone(event));
    await onSend?.(book, event);
    return { ids: [] };
  };
  const server = buildServer({ book, ...office, origin: "http://127.0.0.1:18332" });
  async function start() {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      assert.equal(server.address().address, "127.0.0.1");
      if (!baseline) assert.ok(server.recovery instanceof Promise);
      await server.recovery;
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }
  async function call(method, key, choice = "today", id) {
    const body = method === "POST" ? JSON.stringify({ choice }) : "";
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    Object.assign(req, { complete:true, method, url: id ? "/api/case" : "/api/cases",
      headers: { host: "127.0.0.1:18332", "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)), "x-choice": choice,
        "idempotency-key": key, "x-case": id } });
    let status, data;
    await server.listeners("request")[0](req, {
      setHeader() {}, writeHead(n) { status = n; }, end(raw) { data = JSON.parse(raw); }
    });
    return { status, data };
  }
  return { book, sends, server, start, call };
}

test(baseline ? "BASE: 3 committed, 6 retries, 0 batches, 3 timeouts" :
  "Startup sends 3 batches before any request, 9 exact IDs, 6 retries remain reads", async t => {
  const file = baseline ? "base-three.sqlite" : "three.sqlite";
  const cases = seed(file, book => ["today", "inbox", "rest"].map(choice => {
    const key = randomUUID();
    const { id, status } = book.reserve(choice, key);
    assert.equal(status, 202);
    return { id, key, choice };
  }));
  const s = fixture(t, file);
  await s.start();
  assert.equal(s.sends.length, baseline ? 0 : 3);
  if (!baseline) {
    for (const { id, choice } of cases) {
      const batch = s.sends.find(events => events[0].data.id === id);
      assert.deepEqual(batch, [1,2,3].map(copy => ({
        name: "stop/copy.filed", id: id + "-copy-" + copy, data: { id, choice, mark: ",", copy }
      })));
    }
    assert.equal(new Set(s.sends.flat().map(e => e.id)).size, 9);
    assert.equal(count(s.book, "pending_dispatch"), 0);
  }
  await Promise.all([...cases, ...cases].map(async ({ id, key, choice }) => {
    const result = await s.call("POST", key, choice);
    assert.equal(result.status, 200);
    assert.equal(result.data.id, id);
    assert.equal(result.data.status, "pending");
  }));
  assert.equal(count(s.book, "admissions"), 3);
  assert.equal(s.sends.length, baseline ? 0 : 3);
  if (baseline) {
    s.book.prune(Date.now() + processingLimit);
    assert.ok(cases.every(c => s.book.read(c.id).status === "expired"));
  }
});

if (!baseline) {
test("A separate process exits after COMMIT without close or send; startup recovers only once", async t => {
  const child = spawnSync(process.execPath, ["--no-global-search-paths", "--input-type=module", "-e",
    'import {Ledger} from "./office.mjs"; const b = new Ledger("exit.sqlite");' +
    'process.exit(b.reserve("inbox").status === 202 ? 73 : 74);'],
    { windowsHide: true, stdio: "ignore" });
  assert.equal(child.status, 73);
  const s = fixture(t, "exit.sqlite");
  await s.start();
  const { id } = s.book.db.prepare("SELECT id FROM cases").get();
  assert.deepEqual(s.sends, [copies(id, "inbox")]);
  const next = fixture(t, "exit.sqlite");
  await next.start();
  assert.equal(next.sends.length, 0);
  assert.equal(count(next.book, "admissions"), 1);
});

test("Pre-upgrade keyed and anonymous cases stay untouched alongside a new anonymous filing", async t => {
  const file = "old.sqlite", key = randomUUID();
  const old = seed(file, b => [b.reserve("rest", key).id, b.open("today")], Previous);
  const fresh = seed(file, b => b.reserve("inbox").id);
  const s = fixture(t, file);
  await s.start();
  assert.deepEqual(s.sends, [copies(fresh, "inbox")]);
  assert.equal((await s.call("POST", key, "rest")).data.id, old[0]);
  assert.ok(old.every(id => s.book.read(id).status === "pending"));
  assert.equal(s.sends.length, 1);
});

test("GET and replay POST never dispatch; a withdrawal before startup stays withdrawn", async t => {
  const key = randomUUID(), s = fixture(t, ":memory:");
  const { id } = s.book.reserve("today", key);
  for (const method of ["GET", "POST"]) assert.equal((await s.call(method, key)).data.id, id);
  assert.equal(s.sends.length, 0);
  assert.equal((await s.call("DELETE", undefined, "today", id)).data.status, "withdrawn");
  await s.start();
  assert.deepEqual(s.sends.map(e => e.id), [id + "-withdraw"]);
  assert.equal(count(s.book, "pending_dispatch"), 0);
});

test("Terminal cases and partial progress block even stale intent left after a write", async t => {
  const file = "closed.sqlite";
  seed(file, b => {
    let stale = 0;
    for (const state of ["retired", "withdrawn", "failed", "expired", "checked"]) {
      const id = b.open("today");
      b.write(id, state, "synthetic");
      assert.equal(count(b, "pending_dispatch"), stale++);
      b.db.prepare("INSERT INTO pending_dispatch VALUES (?,?,?)").run(id, b.read(id).created, "today");
    }
  });
  const s = fixture(t, file);
  await s.start();
  assert.equal(s.sends.length, 0);
  assert.equal(count(s.book, "pending_dispatch"), 0);
});

test("45s boundary, TTL, future date, missing case and mismatched choice cannot send", async t => {
  const file = "time.sqlite", now = Date.now();
  const { stale, purged } = seed(file, b => {
    const wrong = b.open("rest", now);
    b.db.prepare("UPDATE pending_dispatch SET choice='inbox' WHERE case_id=?").run(wrong);
    const changeTime = (id, at) => {
      b.db.prepare("UPDATE pending_dispatch SET created=? WHERE case_id=?").run(at, id);
      b.db.prepare("UPDATE cases SET created=?,body=json_set(body,'$.created',?) WHERE id=?").run(at, at, id);
      return id;
    };
    const ids = [b.open("rest", now), b.open("today", now), b.open("inbox", now)];
    const purged = changeTime(ids[0], now - ttl);
    const stale = changeTime(ids[1], now - processingLimit);
    changeTime(ids[2], now + 60000);
    b.db.prepare("INSERT INTO pending_dispatch VALUES (?,?,?)").run(randomUUID(), now, "today");
    return { stale, purged };
  });
  const s = fixture(t, file);
  await s.start();
  assert.equal(s.sends.length, 0);
  assert.equal(s.book.read(stale).status, "expired");
  assert.equal(s.book.read(purged), undefined);
  assert.equal(count(s.book, "pending_dispatch"), 0);
});

test("Initial 202 and offline 503 remain final for dispatch, same-key replay returns 200", async t => {
  const file = "online.sqlite", a = randomUUID(), b = randomUUID();
  const s = fixture(t, file, (_, events) => {
    if (events[0].data.choice === "rest") throw Error("synthetic offline");
  });
  await s.start();
  const original = await s.call("POST", a);
  assert.equal(original.status, 202);
  assert.equal((await s.call("POST", b, "rest")).status, 503);
  const next = fixture(t, file);
  await next.start();
  const replay = await next.call("POST", a);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.id, original.data.id);
  assert.equal((await next.call("POST", b, "rest")).data.status, "failed");
  assert.equal(s.sends.length, 2);
  assert.equal(next.sends.length, 0);
});

test("A failed recovery is isolated and cannot retry across another restart", async t => {
  const file = "failure.sqlite", key = randomUUID();
  seed(file, b => { b.reserve("today", key); b.open("inbox"); });
  const s = fixture(t, file, (_, batch) => {
    if (batch[0].data.choice === "today") throw Error("offline");
  });
  await s.start();
  assert.equal(s.sends.length, 2);
  const next = fixture(t, file);
  await next.start();
  assert.equal((await next.call("POST", key)).data.status, "failed");
  assert.equal(next.sends.length, 0);
});

test("Unconfirmed send reuses all three IDs; a second interruption has no third attempt", async t => {
  const key = randomUUID();
  const s = fixture(t, ":memory:", b => b.db.exec("VACUUM INTO 'first-crash.sqlite'"));
  await s.start();
  const original = await s.call("POST", key);
  assert.equal(original.status, 202);
  const r = fixture(t, "first-crash.sqlite", b => b.db.exec("VACUUM INTO 'second-crash.sqlite'"));
  await r.start();
  assert.deepEqual(r.sends, s.sends);
  assert.deepEqual(r.sends, [copies(original.data.id, "today")]);
  const last = fixture(t, "second-crash.sqlite");
  await last.start();
  assert.equal(last.sends.length, 0);
  assert.equal(count(last.book, "admissions"), 1);
  last.book.prune(original.data.created + processingLimit);
  assert.equal(last.book.read(original.data.id).status, "expired");
});

test("In-flight startup and concurrent replays share one send, withdrawal wins over later rejection", async t => {
  const file = "race.sqlite", key = randomUUID();
  const { id } = seed(file, b => b.reserve("today", key));
  const gate = Promise.withResolvers();
  const s = fixture(t, file, (_, events) => Array.isArray(events) ? gate.promise : undefined);
  s.server.emit("listening");
  assert.equal(s.sends.length, 1);
  const responses = await Promise.all([s.call("POST", key), s.call("GET", key)]);
  assert.ok(responses.every(r => r.status === 200 && r.data.id === id));
  await s.call("DELETE", undefined, "today", id);
  gate.reject(Error("late rejection"));
  await s.server.recovery;
  assert.equal(s.book.read(id).status, "withdrawn");
  assert.deepEqual(s.sends.map(e => Array.isArray(e) ? "file" : e.name), ["file", "stop/case.withdrawn"]);
});

test("A send-intent insertion failure rolls back admission, case and key", t => {
  const s = fixture(t, ":memory:");
  s.book.db.exec("CREATE TRIGGER reject_intent BEFORE INSERT ON pending_dispatch BEGIN SELECT RAISE(ABORT,'synthetic'); END;");
  assert.throws(() => s.book.reserve("today", randomUUID()), /synthetic/);
  for (const table of ["cases", "admissions", "filings", "pending_dispatch"])
    assert.equal(count(s.book, table), 0);
});
}
