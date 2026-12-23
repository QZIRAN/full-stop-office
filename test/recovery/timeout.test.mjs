import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import vm from "node:vm";
import { Ledger, processingLimit, ttl, recallLimit } from "./office.mjs";
import { createOffice, copies, names } from "./flows.mjs";
import { Ledger as Previous } from "./pre-timeout.mjs";

const old = process.env.TIMEOUT_BASELINE === "1";
function setup(t, file = ":memory:") {
  const book = new Ledger(file);
  t.after(() => book.db.close());
  return book;
}
function time(t) {
  const start = Date.now();
  let elapsed = 0;
  t.mock.method(Date, "now", () => start + elapsed);
  return ms => { elapsed = ms; };
}
const run = (_, operation) => operation();

test(old ? "BASE: a folder is expired at 45s" : "A folder before 45s lasts to 134999ms; 135000ms closes it from admission", t => {
  const b = setup(t), id = b.open("rest", 0);
  assert.equal(b.write(id, "folder", "file", {}, 44999), true);
  b.prune(45000);
  assert.equal(b.read(id).status, old ? "expired" : "pending");
  if (old) return;
  b.prune(134999);
  assert.equal(b.read(id).status, "pending");
  b.prune(135000);
  assert.equal(b.read(id).status, "expired");
  assert.equal(b.write(id, "retired", "too late", {}, 135001), false);
  assert.equal(b.read(id).log.filter(e => e.key === "expired").length, 1);
});

test(old ? "BASE: SDK handlers request 18s panel wait and 30s overtime" :
  "SDK handlers request 75s matching clearance and 95s cancellable clock, no quorum expires", async t => {
  const b = setup(t), id = b.open("today"), other = b.open("rest");
  const { functions } = createOffice(b);
  assert.equal(functions.length, 5);
  assert.ok(functions.every(f => f.opts.retries === 1));
  const [retire,,clock,review,bundle] = functions;
  for (const f of [retire,clock,review])
    assert.ok(f.opts.cancelOn.some(c => c.event === names.recall && c.match === "data.id"));
  assert.ok(clock.opts.cancelOn.some(c => c.event === names.closed));
  assert.equal(bundle.opts.batchEvents.maxSize, 3);
  let wait, sleep, fanout;
  const result = await retire.fn({ event: copies(id, "today")[0], runId: "test",
    step: { run, invoke: async () => "rest", waitForEvent: (_, options) => { wait = options; },
      sendEvent: (_, events) => { fanout = events; } } });
  assert.deepEqual(wait, { event: names.ready, match: "data.id", timeout: old ? "18s" : "75s" });
  assert.equal(fanout.filter(e => e.name === names.review).length, 3);
  assert.equal(fanout.filter(e => e.name === names.clock).length, 1);
  assert.equal(result.expired, true);
  assert.equal(b.read(id).status, "expired");
  await clock.fn({ event: { data: { id: other } }, step: { run, sleep: (_, value) => { sleep = value; } } });
  assert.equal(sleep, old ? "30s" : "95s");
  assert.equal(b.read(other).status, "expired");
});

if (!old) {
test("Old SQLite folders only qualify when recorded before 45s, expired records stay closed", t => {
  const file = "legacy-timeout.sqlite", previous = new Previous(file);
  const good = previous.open("today",0), late = previous.open("today",0), closed = previous.open("today",0);
  previous.write(good,"folder","opened",{},44999);
  previous.write(late,"folder","opened too late",{},45000);
  previous.write(closed,"folder","opened",{},5000);
  previous.write(closed,"expired","closed",{},30000);
  previous.db.close();
  const current = setup(t,file);
  current.prune(45001);
  assert.equal(current.read(good).status,"pending");
  assert.equal(current.read(late).status,"expired");
  assert.equal(current.read(closed).log.at(-1).text,"closed");
});
test("Late SDK callbacks cannot open a folder at 45s or cast a ballot at 135s without polling", async t => {
  const at=time(t), b=setup(t), {functions:[retire,,,review]}=createOffice(b);
  const unopened=b.open("today"), active=b.open("rest");
  b.write(active,"folder","opened");
  at(45000);
  const result=await retire.fn({event:copies(unopened,"today")[0],step:{run},runId:"late"});
  assert.deepEqual(result,{skipped:true});
  assert.equal(b.read(unopened).status,"expired");
  const votes=[];
  const stamp=desk=>review.fn({event:{data:{id:active,desk}},runId:desk,step:{run,sendEvent:(_,e)=>votes.push(e)}});
  at(134999);await stamp("tail");
  at(135000);await stamp("word");
  assert.deepEqual(votes.map(e=>e.data.desk),["tail"]);
  assert.equal(b.read(active).status,"expired");
});
test("A delayed overtime ring cannot overwrite either retirement or withdrawal", async t => {
  const at=time(t), b=setup(t), {functions:[,,clock]}=createOffice(b);
  const a=b.open("today"), c=b.open("rest");
  for (const id of [a,c]) b.write(id,"folder","opened");
  const gate=Promise.withResolvers();
  const jobs=[a,c].map(id=>clock.fn({event:{data:{id}},step:{run,sleep:()=>gate.promise}}));
  await Promise.resolve();
  at(55000);
  b.write(a,"retired","done"); b.withdraw(c);
  at(95000);gate.resolve();
  await Promise.all(jobs);
  assert.equal(b.read(a).status,"retired");
  assert.equal(b.read(c).status,"withdrawn");
  assert.equal(b.pendingRecalls().length,1);
});
test("Unstarted, checked, clock and partial votes never extend the 45s window", t => {
  const b = setup(t);
  for (const key of [null, "checked", "clock", "tail", "batch-partial"]) {
    const id = b.open("rest", 0);
    if (key) b.write(id, key, "not a folder", {}, 1);
    b.prune(44999);
    assert.equal(b.read(id).status, "pending");
    b.prune(45000);
    assert.equal(b.read(id).status, "expired");
  }
});
test("No poll needed: late first folder and late final stamp are rejected exactly at cutoff", t => {
  const b = setup(t);
  const a = b.open("today", 0), b1 = b.open("today", 0), c = b.open("today", 0);
  assert.equal(b.write(a, "folder", "late", {}, 45000), false);
  assert.equal(b.read(a).status, "expired");
  for (const id of [b1,c]) b.write(id, "folder", "opened", {}, 1000);
  assert.equal(b.write(b1, "retired", "just in", {}, 134999), true);
  assert.equal(b.write(c, "retired", "too late", {}, 135000), false);
  assert.equal(b.read(c).status, "expired");
  assert.equal(b.read(b1).status, "retired");
});
test("Startup replay remains once and strictly below 45s; TTL and admission tombstones unchanged", t => {
  assert.equal(processingLimit,45000);
  assert.equal(ttl,900000);
  assert.equal(recallLimit,3);
  const b = setup(t), key = randomUUID();
  const a = b.open("today", 0), late = b.open("rest", 0);
  const {id} = b.reserve("inbox", key, false, 0);
  b.write(id, "folder", "opened", {}, 500);
  assert.equal(b.claimRecovery(a,44999),"today");
  assert.equal(b.claimRecovery(a,44999),undefined);
  assert.equal(b.claimRecovery(late,45000),undefined);
  assert.equal(b.claimRecovery(id,5000),undefined);
  assert.equal(b.reserve("inbox",key,false,100000).row.status,"pending");
  assert.equal(b.reserve("inbox",key,false,135000).row.status,"expired");
  assert.equal(b.reserve("inbox",key,false,ttl - 1).row.id,id);
  assert.equal(b.reserve("inbox",key,false,ttl).status,410);
  assert.equal(b.reserve("inbox",key,true,86400000).status,404);
});
test("Restart preserves the original deadline and a withdrawal wins during extended review", t => {
  const at = time(t), file = "extended.sqlite";
  const b = new Ledger(file), id = b.open("inbox"), next = b.open("rest");
  at(1000);
  for (const key of [id,next]) b.write(key, "folder", "opened");
  b.db.close();
  at(65000);
  const restored = setup(t,file);
  assert.equal(restored.pendingDispatches().length,0);
  restored.withdraw(id);
  assert.equal(restored.claimRecall(id),1);
  assert.equal(restored.read(id).status,"withdrawn");
  assert.equal(restored.write(id,"retired","stamp"),false);
  at(135000);
  restored.prune();
  assert.equal(restored.read(id).status,"withdrawn");
  assert.equal(restored.read(next).status,"expired");
});

for (const arrival of [4000, 51000]) test("Three actual handler votes in two batches at " + arrival + "ms add only the original 2s pause", async t => {
  const at = time(t), b = setup(t), id = b.open("today");
  const { client, functions: [retire,clerk,,review,bundle] } = createOffice(b);
  const votes = [], sleeps = [], closed = [], scores = [];
  const gate = Promise.withResolvers();
  Object.defineProperty(client, "score", {value:{ experiment: async score => scores.push(score) }});
  const group = { experiment: async (_, options) => ({variant:"formal", experimentRef:"synthetic",
    result:await options.variants.formal()}) };
  const step = { run, invoke: (_, opts) => clerk.fn({event:{data:opts.data},step:{run}}),
    waitForEvent: () => gate.promise,
    sleep: (_, duration) => { sleeps.push(duration); at(arrival + 2000); },
    sendEvent: async (name, payload) => {
      if (name === "cancel-overtime") return closed.push(payload);
      assert.equal(name,"call-the-panel");
      at(arrival);
      b.prune();
      for (const event of payload.filter(e=>e.name===names.review))
        await review.fn({event,runId:event.id,step:{run,sendEvent:(_, vote)=>votes.push(vote)}});
      assert.deepEqual(votes.map(e=>e.data.desk),["tail","breath","word"]);
      const bind = (events,runId) => bundle.fn({events,runId,step:{run,sendEvent:(_,event)=>gate.resolve(event)}});
      assert.deepEqual(await bind(votes.slice(0,2),"partial"),[]);
      assert.equal(b.read(id).status,"pending");
      assert.equal((await bind(votes.slice(2),"last")).length,3);
    }
  };
  const result = await retire.fn({event:copies(id,"today")[0],runId:"test",step,group});
  assert.equal(result.stamped,true);
  assert.equal(b.read(id).status,"retired");
  assert.deepEqual(sleeps,["2s"]);
  assert.equal(scores.length,1);
  assert.deepEqual(closed.map(e=>e.name),[names.closed]);
});
test("Partial, duplicate and other-case clearances never grant retirement",async t=>{
  const b=setup(t), {functions:[retire]}=createOffice(b);
  for (const desks of [["breath","word"],["tail","tail","word"],["tail","breath","word"]]) {
    const id=b.open("rest");
    await retire.fn({event:copies(id,"rest")[0],runId:"test",step:{run,invoke:()=>"rest",
      waitForEvent:()=>({data:{id:desks[1]==="breath"?randomUUID():id,desks}}),sendEvent:()=>{}}});
    assert.equal(b.read(id).status,"expired");
  }
});
test("Slow screen and live region distinguish startup and review at 15s; withdrawal stays available",t=>{
  const at=time(t), b=setup(t), id=b.open("rest");
  const nodes=new Map();
  function el(key){
    if(!nodes.has(key))nodes.set(key,{labels:[{}],value:"rest",innerHTML:"",textContent:"",append(){},replaceChildren(){},setAttribute(){}});
    return nodes.get(key);
  }
  const ctx=vm.createContext({Date,document:{body:{dataset:{}},getElementById:el,createElement:()=>el(Symbol()),querySelector:el},
    sessionStorage:{getItem:()=>null}});
  vm.runInContext(readFileSync("public/app.js","utf8"),ctx);
  at(14999);ctx.screen(b.read(id));
  assert.equal(el("story").textContent,b.read(id).log.at(-1).text);
  at(15000);ctx.screen(b.read(id));
  assert.match(el("notice").textContent,/45 seconds/);
  b.write(id,"folder","opened");
  at(65000);ctx.screen(b.read(id));
  assert.match(el("story").textContent,/2 min 15 sec from filing/);
  assert.equal(el("story").textContent,el("notice").textContent);
  assert.equal(el("withdraw").hidden,false);
  assert.equal(el("file").disabled,true);
  at(135000);b.prune();ctx.screen(b.read(id));
  assert.match(el("story").textContent,/timed out/);
  assert.equal(el("withdraw").hidden,true);
});
}
