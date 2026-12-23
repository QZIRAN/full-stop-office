import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Ledger, ttl, processingLimit } from "./office.mjs";
import { Ledger as Previous } from "./pre-withdraw.mjs";
import { buildServer } from "./server.mjs";
import { createOffice } from "./flows.mjs";

const baseline = process.env.WITHDRAW_BASELINE === "1";
const signal = id => ({ name: "stop/case.withdrawn", id: id + "-withdraw", data: { id } });
test.beforeEach(t => t.mock.timers.enable({ apis: ["setTimeout"] }));
async function advance(t, ms) {
  t.mock.timers.tick(ms);
  for (let n = 0; n < 16; n++) await Promise.resolve();
}
function fixture(t, file = ":memory:", transport = () => {}) {
  const book = new Ledger(file);
  const office = createOffice(book);
  assert.equal(office.functions.length, 5);
  const sends = [];
  office.client.send = event => {
    sends.push(structuredClone(event));
    return transport(event, sends.length, book);
  };
  const server = buildServer({ book, ...office, origin: "http://127.0.0.1" });
  function close() {
    if (book.db.isOpen) { server.emit("close"); book.db.close(); }
  }
  t.after(close);
  async function call(id, method = "DELETE") {
    let status, body;
    const req = { method, url: "/api/case", headers: { host: "127.0.0.1", "x-case": id } };
    await server.listeners("request")[0](req, {
      setHeader() {}, writeHead(n) { status = n; }, end(data) { body = JSON.parse(data); }
    });
    return { status, body };
  }
  return { book, sends, call, close,
    start() { server.emit("listening"); return server.recovery; },
    attempts(id) { return book.db.prepare("SELECT attempts FROM pending_recalls WHERE case_id=?").get(id)?.attempts; }
  };
}

test(baseline ? "BASE: failed DELETE then 200 without a second attempt" :
  "A repeated DELETE advances a retry, reuses the ID and cancels the delayed attempt", async t => {
  const s = fixture(t, ":memory:", (_, n) => { if (n === 1) throw Error("before send"); });
  const id = s.book.open("today");
  assert.equal((await s.call(id)).status, 503);
  assert.equal(s.book.read(id).status, "withdrawn");
  assert.equal((await s.call(id)).status, 200);
  assert.deepEqual(s.sends, baseline ? [signal(id)] : [signal(id), signal(id)]);
  await advance(t, 60000);
  assert.equal((await s.call(id)).status, 200);
  assert.equal(s.sends.length, baseline ? 1 : 2);
  assert.equal(s.book.read(id).log.filter(item => item.key === "withdrawn").length, 1);
});

if (!baseline) {
test("Automatic recovery from pre-send outage then lost receipt uses one stable event ID", async t => {
  const remote = new Set();
  const s = fixture(t, ":memory:", async (event, n) => {
    if (n === 1) throw Error("disconnected");
    remote.add(event.id);
    if (n === 2) throw Error("receipt lost");
    return { ids: [event.id] };
  });
  const id = s.book.open("rest");
  assert.equal((await s.call(id)).status, 503);
  assert.equal(s.attempts(id), 1);
  await advance(t, 749);
  assert.equal(s.sends.length, 1);
  await advance(t, 1);
  assert.equal(s.attempts(id), 2);
  await advance(t, 1500);
  assert.equal(s.attempts(id), undefined);
  assert.deepEqual(s.sends, Array(3).fill(signal(id)));
  assert.deepEqual([...remote], [id + "-withdraw"]);
  assert.equal((await s.call(id)).status, 200);
  assert.equal(s.sends.length, 3);
});

test("Concurrent DELETEs join one in-flight failure and one in-flight success", async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const s = fixture(t, ":memory:", (_, n) => gates[n-1].promise);
  const id = s.book.open("inbox");
  for (const n of [0,1]) {
    const requests = Array.from({length: 12}, () => s.call(id));
    await advance(t, 5000);
    assert.equal(s.sends.length, n + 1);
    assert.equal(s.book.write(id, "retired", "late"), false);
    if (!n) gates[n].reject(Error("synthetic failure")); else gates[n].resolve({ids:[]});
    const replies = await Promise.all(requests);
    assert.ok(replies.every(r => r.status === (n ? 200 : 503)));
  }
  await advance(t, 60000);
  assert.deepEqual(s.sends, [signal(id), signal(id)]);
  assert.equal(s.book.db.prepare("SELECT COUNT(*) n FROM admissions").get().n, 1);
});

test("Withdrawal and intent commit together before sending, then restart delivers only the recall", async t => {
  const file = "withdraw-before.sqlite", initial = fixture(t, file);
  const id = initial.book.open("today");
  initial.book.withdraw(id);
  assert.equal(initial.attempts(id), 0);
  assert.equal(initial.book.pendingDispatches().length, 0);
  initial.close();
  const after = fixture(t, file);
  await after.start();
  assert.deepEqual(after.sends, [signal(id)]);
  after.close();
  const final = fixture(t, file);
  await final.start();
  assert.equal((await final.call(id)).status, 200);
  assert.equal(final.sends.length, 0);
});

test("Lost confirmation at crash preserves spent budget; startup and DELETE share the retry", async t => {
  const first = fixture(t, ":memory:", (_, n, b) => {
    b.db.exec("VACUUM INTO 'withdraw-inflight.sqlite'");
    throw Error("receipt lost");
  });
  const id = first.book.open("today");
  assert.equal((await first.call(id)).status, 503);
  first.close();
  const gate = Promise.withResolvers();
  const next = fixture(t, "withdraw-inflight.sqlite", () => gate.promise);
  assert.equal(next.attempts(id), 1);
  const startup = next.start();
  const requests = [next.call(id),next.call(id)];
  await advance(t, 5000);
  assert.equal(next.attempts(id), 2);
  assert.deepEqual(next.sends, first.sends);
  gate.resolve({ids:[]});
  await startup;
  assert.ok((await Promise.all(requests)).every(r => r.status === 200));
  assert.equal(next.attempts(id), undefined);
});

test("Offline retries stay capped across restarts and manual nudges; exhausted DELETE stays 503", async t => {
  const file = "withdraw-offline.sqlite", offline = async () => { throw Error("offline"); };
  const s = fixture(t, file, offline), id = s.book.open("rest");
  assert.equal((await s.call(id)).status, 503);
  assert.equal((await s.call(id, "GET")).body.status, "withdrawn");
  assert.equal(s.sends.length, 1);
  s.close();
  const r = fixture(t, file, offline);
  await r.start();
  assert.equal(r.attempts(id), 2);
  await advance(t, 1500);
  assert.equal(r.attempts(id), 3);
  for (let i=0; i<10; i++) assert.equal((await r.call(id)).status, 503);
  await advance(t, 60000);
  assert.deepEqual([...s.sends, ...r.sends], Array(3).fill(signal(id)));
  r.close();
  const final = fixture(t, file);
  await final.start();
  assert.equal((await final.call(id)).status, 503);
  assert.equal(final.sends.length, 0);
  final.book.prune(final.book.read(id).created + ttl);
  assert.equal(final.attempts(id), undefined);
  assert.equal((await final.call(id)).status, 404);
});

test("Legacy withdrawn records are not replayed; an old pending case can still withdraw", async t => {
  const file = "withdraw-legacy.sqlite", b = new Previous(file);
  const old = b.open("rest"), active = b.open("inbox");
  b.write(old, "withdrawn", "legacy");
  b.forgetDispatch(active);
  b.db.close();
  const s = fixture(t, file);
  await s.start();
  assert.equal((await s.call(old)).body.status, "withdrawn");
  assert.equal(s.sends.length, 0);
  assert.equal((await s.call(active)).body.status, "withdrawn");
  assert.deepEqual(s.sends, [signal(active)]);
});

test("Completed, failed, expired and missing cases never emit a cancellation", async t => {
  const s = fixture(t);
  for (const status of ["retired", "failed", "expired"]) {
    const id = s.book.open("today");
    s.book.write(id, status, "terminal");
    assert.equal((await s.call(id)).body.status, status);
    assert.equal(s.attempts(id), undefined);
  }
  const stale = s.book.open("today", Date.now() - processingLimit);
  assert.equal((await s.call(stale)).body.status, "expired");
  assert.equal((await s.call(randomUUID())).status, 404);
  assert.equal(s.sends.length, 0);
});

test("A failed intent insert rolls back withdrawal and pending application dispatch", async t => {
  const s = fixture(t), id = s.book.open("today");
  s.book.db.exec("CREATE TRIGGER reject_recall BEFORE INSERT ON pending_recalls BEGIN SELECT RAISE(ABORT,'synthetic'); END;");
  assert.equal((await s.call(id)).status, 500);
  assert.equal(s.book.read(id).status, "pending");
  assert.equal(s.book.pendingDispatches()[0].case_id, id);
  assert.equal(s.attempts(id), undefined);
  assert.equal(s.sends.length, 0);
});
}
