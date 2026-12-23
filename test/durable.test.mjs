// Node 24, beside the original office.mjs and durable.mjs. No PostgreSQL or sockets.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Ledger, phrases, ttl, processingLimit, reviewLimit } from "../office.mjs";
import { openDurable } from "../durable.mjs";

const base=Date.UTC(2026,11,22,9), day=86400000;
function clock(t) {
  let time=base;
  t.mock.method(Date,"now",()=>time);
  return delta=>{time=base+delta;};
}

// A small transactional pg.Pool double. A lock waits for the previous transaction.
// Documents are opaque here, with object keys reordered as jsonb is free to do.
function reorder(value) {
  if(Array.isArray(value)) return value.map(reorder);
  if(value&&typeof value==="object")
    return Object.fromEntries(Object.entries(value).reverse().map(([k,v])=>[k,reorder(v)]));
  return value;
}
class Pool {
  // undefined means uninitialized, null means a missing singleton row.
  document=undefined;
  tail=Promise.resolve();
  clients=0; discarded=0; writes=0; creates=0;
  fail="";
  async connect() {
    if(this.fail==="connect") throw Error("connect failed");
    const pool=this;
    pool.clients++;
    let held, local, touched=false, released=false;
    async function lock() {
      if(held) return;
      const wait=pool.tail;
      pool.tail=new Promise(resolve=>{held=resolve;});
      await wait;
      local=structuredClone(pool.document);
    }
    return {
      async query(sql,args) {
        assert.ok(!released);
        const op=sql.trim().split(/\s+/)[0];
        if(pool.fail===op) throw Error(op+" failed");
        if(op==="BEGIN") return {command:"BEGIN"};
        if(sql.includes("pg_advisory_xact_lock")) {await lock();return {rows:[{}]};}
        if(sql.includes("to_regclass")) {
          assert.ok(held);return {rows:[{missing:local===undefined}]};
        }
        if(op==="CREATE") {assert.ok(held);assert.equal(local,undefined);pool.creates++;local=null;return {};}
        if(op==="SELECT") {
          assert.match(sql,/FOR UPDATE/i);await lock();
          return {rows:local==null?[]:[{document:structuredClone(local)}]};
        }
        if(op==="INSERT"||op==="UPDATE") {
          assert.ok(held);
          if(op==="INSERT") assert.equal(local,null);
          if(op==="UPDATE"&&pool.fail==="gone") return {rowCount:0};
          local=reorder(JSON.parse(args[0]));
          touched=true;
          return {rowCount:1};
        }
        if(op==="COMMIT") {
          if(pool.beforeCommit) await pool.beforeCommit();
          if(pool.fail==="aborted") return {command:"ROLLBACK"};
          if(touched){pool.document=local;pool.writes++;}
          if(pool.fail==="lost acknowledgement") throw Error("commit reply lost");
          return {command:"COMMIT"};
        }
        if(op==="ROLLBACK") return {command:"ROLLBACK"};
        assert.fail("Unexpected SQL: "+sql);
      },
      release(discard) {
        assert.ok(!released);released=true;
        if(discard) pool.discarded++;
        pool.clients--;
        held?.();
      }
    };
  }
}

test("Concurrent open, stable identity, complete public method surface and no blank fallback",async()=>{
  const pool=new Pool();
  const books=await Promise.all(Array.from({length:5},()=>openDurable(pool)));
  const b=books[0];
  assert.equal(new Set(books.map(o=>o.storeId)).size,1);
  assert.equal(pool.creates,1);assert.equal(pool.writes,1);
  for(const name of Object.getOwnPropertyNames(Ledger.prototype).slice(1))
    assert.equal(typeof b[name],"function",name);
  assert.equal((await openDurable(pool,b.storeId)).storeId,b.storeId);
  await assert.rejects(openDurable(pool,randomUUID()));
  const empty=new Pool();
  await assert.rejects(openDurable(empty,b.storeId));
  assert.equal(empty.creates,0);
  const good=structuredClone(pool.document);
  for(const bad of [null,{}, {...good,version:999},{...good,data:{...good.data,admissions:[[base]]}}]){
    pool.document=bad;
    await assert.rejects(openDurable(pool));
    await assert.rejects(b.open("today"));
    assert.deepEqual(pool.document,bad);
  }
  pool.document=(await seeded()).document;
  await assert.rejects(b.pendingDispatches());
  assert.equal(pool.creates,1);assert.equal(pool.writes,1);
  assert.equal(pool.clients,0);
});
async function seeded(){const pool=new Pool();await openDurable(pool);return pool;}

test("Two books share one reservation, one restart claim and a non-reusable tombstone",async t=>{
  const advance=clock(t),pool=new Pool(),a=await openDurable(pool),b=await openDurable(pool);
  const key=randomUUID();
  const results=await Promise.all([a.reserve("rest",key),b.reserve("rest",key)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,202]);
  const id=results.find(r=>r.status===202).id;
  assert.equal(results.find(r=>r.status===200).row.id,id);
  assert.equal(JSON.stringify(pool.document).includes(key),false);
  assert.equal((await a.reserve("today",key)).status,409);
  assert.equal((await a.reserve("today",randomUUID(),true)).status,404);
  assert.deepEqual((await b.pendingDispatches()).map(r=>r.case_id),[id]);
  assert.deepEqual(await Promise.all([a.claimRecovery(id),b.claimRecovery(id)]),["rest",undefined]);
  const after=await openDurable(pool);
  assert.equal(await after.claimRecovery(id),undefined);
  advance(ttl);
  assert.equal((await after.reserve("rest",key)).status,410);
  advance(day);
  assert.equal((await after.reserve("rest",key,true)).status,404);
  assert.equal(pool.clients,0);
});

test("Duplicate admission times survive restart, 6 per minute and 40 per day",async t=>{
  const at=clock(t),pool=new Pool(),a=await openDurable(pool);
  for(let i=0;i<40;i++){
    at(Math.floor(i/6)*60000);
    assert.ok(await a.open("today"));
    if(i===5) {
      const r=await (await openDurable(pool)).reserve("rest",randomUUID());
      assert.equal(r.status,429);assert.equal(r.retryAfter,60);
    }
  }
  const b=await openDurable(pool);
  const limited=await b.reserve("today",randomUUID());
  assert.equal(limited.status,429);assert.equal(limited.dayFull,true);
  assert.equal(limited.retryAfter,86040);
  at(day-1);assert.equal(await b.open("rest"),null);
  at(day);assert.ok(await b.open("rest"));
});

test("atomic combines steps into one document write, closes SQLite, read-only checks do not write",async t=>{
  clock(t);
  const pool=new Pool(),b=await openDurable(pool),n=pool.writes;
  let db;
  const id=await b.atomic(local=>{
    db=local.db;
    assert.equal(local.storeId,b.storeId);
    const id=local.open("today");
    assert.equal(local.write(id,"folder","Opened",{runId:"A"}),true);
    assert.equal(local.read(id).log.length,2);
    return id;
  });
  assert.equal(db.isOpen,false);
  assert.equal(pool.writes,n+1);
  assert.equal((await b.read(id)).status,"pending");
  assert.equal(await b.write(id,"folder","Replay",{runId:"B"}),false);
  await b.prune();await b.forgetDispatch(id);
  assert.equal(pool.writes,n+1);
  const more=await openDurable(pool);
  const note="No more clauses. Just waves.";
  const data={choice:"today",sentence:phrases.today,runId:"A",note,variant:"seaside",fits:true};
  assert.equal(await more.stamp(id,{...data,runId:"B"}),false);
  assert.equal(await more.stamp(id,data),true);
  assert.equal(await b.stamp(id,data),true);
  await b.withdraw(id);
  const row=await b.read(id);
  assert.equal(row.status,"retired");
  assert.deepEqual(row.log.slice(-2).map(e=>e.key),["eval","retired"]);
  assert.equal(row.log.at(-2).at,row.log.at(-1).at);
  assert.equal(pool.writes,n+2);
});

test("atomic rejects thrown errors, promises and thenables without leaking the sync prefix",async()=>{
  const pool=new Pool(),b=await openDurable(pool),initial=structuredClone(pool.document);
  let db;
  for(const fn of [
    ()=>{throw Error("failed callback");}, async()=>1, ()=>Promise.reject(Error("no")),
    ()=>({then(resolve){resolve(1);}})
  ]){
    await assert.rejects(b.atomic(local=>{db=local.db;local.open("today");return fn();}));
    assert.equal(db.isOpen,false);
    assert.deepEqual(pool.document,initial);
    assert.equal(pool.clients,0);
  }
  await assert.rejects(b.atomic(null));
  assert.equal(pool.writes,1);
  assert.deepEqual(await b.pendingDispatches(),[]);
});

test("Clock sampled after lock, deadline reads persist and never grant a late stamp",async t=>{
  const at=clock(t),pool=new Pool(),b=await openDurable(pool);
  const id=await b.open("rest"),late=await b.open("today"),review=await b.open("inbox");
  await b.write(review,"folder","Opened",{runId:"A"});
  const started=Promise.withResolvers(),go=Promise.withResolvers();
  pool.beforeCommit=async()=>{pool.beforeCommit=null;started.resolve();await go.promise;};
  let returned=false;
  const owner=b.read(id).then(()=>{returned=true;});
  await started.promise;
  const read=b.read(id,Date.now), write=b.write(late,"folder","Too late",{runId:"B"});
  await Promise.resolve();assert.equal(returned,false);
  at(processingLimit);go.resolve();await owner;
  assert.equal((await read).status,"expired");
  assert.equal(await write,false);
  const resumed=await openDurable(pool);
  assert.equal((await resumed.read(id)).status,"expired");
  assert.equal((await resumed.read(late)).status,"expired");
  assert.equal((await resumed.read(review,base+reviewLimit-1)).status,"pending");
  at(reviewLimit);
  assert.equal((await resumed.read(review)).status,"pending");
  assert.equal((await resumed.read(review,Date.now)).status,"expired");
  assert.equal((await b.read(review)).status,"expired");
});

test("Serialized atomic callbacks prevent conflicting owners; cancellation claims survive restarts",async t=>{
  clock(t);
  const pool=new Pool(), a=await openDurable(pool), b=await openDurable(pool);
  const id=await a.open("rest");
  const own=(book,runId)=>book.atomic(local=>{
    const seen=local.read(id,Date.now()).log.find(x=>x.key==="folder");
    return seen ? seen.runId===runId : local.write(id,"folder","Opened",{runId});
  });
  assert.deepEqual(await Promise.all([own(a,"A"),own(b,"B")]),[true,false]);
  assert.equal(await own(b,"A"),true);
  await Promise.all([a.withdraw(id),b.withdraw(id)]);
  const c=await openDurable(pool);
  assert.equal((await c.read(id)).status,"withdrawn");
  assert.deepEqual((await c.pendingRecalls()).map(x=>x.case_id),[id]);
  assert.deepEqual(await Promise.all([a.claimRecall(id),b.claimRecall(id),c.claimRecall(id)]),[1,2,3]);
  assert.equal(await (await openDurable(pool)).claimRecall(id),0);
  assert.deepEqual(await a.pendingRecalls(),[]);
  await b.confirmRecall(id);
  assert.equal(await c.claimRecall(id),null);
  assert.equal(await b.write(id,"failed","Late"),false);
});

test("Connect, lock, update, row loss, commit and unknown commit outcome fail closed",async()=>{
  const pool=new Pool(),book=await openDurable(pool),key=randomUUID();
  const original=structuredClone(pool.document);
  for(const failure of ["connect","BEGIN","SELECT","UPDATE","gone","COMMIT","aborted"]){
    pool.fail=failure;
    await assert.rejects(book.reserve("today",key));
    assert.equal(pool.clients,0);assert.deepEqual(pool.document,original);
  }
  assert.equal(pool.discarded,6);
  pool.fail="lost acknowledgement";
  await assert.rejects(book.reserve("today",key),/commit reply lost/);
  assert.equal(pool.clients,0);
  pool.fail="";
  const next=await openDurable(pool,book.storeId);
  const row=await next.reserve("today",key,true);
  assert.equal(row.status,200);
  assert.equal((await next.reserve("today",key)).row.id,row.row.id);
  assert.equal((await next.pendingDispatches()).length,1);
  assert.equal(pool.writes,2);
});
