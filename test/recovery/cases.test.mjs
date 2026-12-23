// Copy beside the application. Use an isolated SQLite file on every test run.
import { mkdtempSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import vm from "node:vm";
import { Ledger, ttl, processingLimit } from "./office.mjs";
import { buildServer } from "./server.mjs";
import { createOffice } from "./flows.mjs";

const baseline = process.env.RECOVERY_BASELINE === "1";
const source=readFileSync("public/app.js","utf8");
function fixture(t,book=new Ledger()){
  t.after(()=>book.db.close());
  const office=createOffice(book);
  const sends=[];
  const state={book,sends,hold:null};
  office.client.send=async event=>{ sends.push(event); if(state.hold)await state.hold();return {ids:[]}; };
  const server=buildServer({book,...office,origin:"http://127.0.0.1:18332"});
  const handle=server.listeners("request")[0];
  state.call=async(url,init={})=>{
    const req=Readable.from(init.body?[Buffer.from(init.body)]:[]);
    Object.assign(req,{complete:init.complete ?? true,url,method:init.method||"GET",headers:{host:"127.0.0.1:18332",
      "content-length":String(Buffer.byteLength(init.body||"")),...init.headers}});
    let status,raw;
    await handle(req,{setHeader(){},writeHead(n){status=n;},end(s){raw=s;}});
    return {status,ok:status>=200&&status<300,raw,json:async()=>JSON.parse(raw)};
  };
  state.post=(key,choice="today",data={choice})=>state.call("/api/cases",{method:"POST",
    headers:{"content-type":"application/json",...(key===undefined?{}:{"idempotency-key":key})},
    body:JSON.stringify(data)});
  state.lookup=(key,choice="today")=>state.call("/api/cases",{headers:{"x-choice":choice,"idempotency-key":key}});
  state.count=table=>book.db.prepare("SELECT COUNT(*) AS n FROM "+table).get().n;
  return state;
}

function tab(office,store=new Map(),fault=""){
  const fields=new Map();
  const el=id=>{
    if(!fields.has(id))fields.set(id,{textContent:"",innerHTML:"",value:"today",selectedIndex:0,
      labels:[{}],focus(){},setAttribute(){},append(){},replaceChildren(){}});
    return fields.get(id);
  };
  el("withdraw").textContent="Withdraw application";
  const sessionStorage={getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
  const document={body:{dataset:{store:office.book.storeId}},getElementById:el,createElement:()=>el(Symbol()),querySelector:el};
  const calls=[], scheduled=[];
  const fetch=async(url,init)=>{
    calls.push({url,...init,before:store.get("case")});
    const failure=fault; fault="";
    if(failure==="before")throw Error("Never reached office");
    const result=await office.call(url,init);
    if(failure==="after")throw Error("Receipt lost after admission");
    if(failure==="wrong")return {...result,json:async()=>({...await result.json(),choice:"rest"})};
    return result;
  };
  const ctx=vm.createContext({document,sessionStorage,fetch,crypto:{randomUUID},
    AbortSignal:{timeout:()=>undefined},setTimeout:fn=>scheduled.push(fn),clearTimeout:()=>{}});
  vm.runInContext(source,ctx);
  return {calls,store,el,scheduled,click:()=>el("file").onclick(),withdraw:()=>el("withdraw").onclick(),
    change:choice=>{el("choice").value=choice;el("choice").onchange();},
    async settled(){
      // Yield to the in-process stream, not to wall-clock timers.
      for(let n=0;n<80;n++){
        if(!vm.runInContext("busy",ctx)&&!el("file").disabled || scheduled.length)return;
        await Promise.resolve();
      }
      assert.fail("Unexpected UI state");
    }};
}

test(baseline?"BASE: lost receipt and retry admit two cases and dispatch twice":
  "Lost receipt and explicit same-tab retry admit once and dispatch once",async t=>{
  const s=fixture(t),ui=tab(s,new Map(),"after");
  await ui.click();
  assert.equal(s.sends.length,1);
  await ui.click();
  assert.equal(s.count("admissions"),baseline?2:1);
  assert.equal(s.count("cases"),baseline?2:1);
  assert.equal(s.sends.length,baseline?2:1);
  if(!baseline){
    const key=ui.calls[0].headers["idempotency-key"];
    assert.ok(key && JSON.parse(ui.calls[0].before).key===key);
    assert.ok(ui.calls[1].headers["idempotency-key"]===key);
    assert.ok(ui.calls.every(c=>c.url==="/api/cases" && c.body==='{"choice":"today"}'));
    assert.ok(ui.store.get("case")===s.sends[0][0].data.id);
    assert.equal(s.sends[0].length,3);
  }
});

if (!baseline) {
test("Reload recovers a lost response by one GET and preserves the chosen option",async t=>{
  const s=fixture(t),first=tab(s,new Map(),"after");
  first.change("inbox"); await first.click();
  const next=tab(s,first.store); await next.settled();
  assert.equal(next.calls.length,1);
  assert.equal(next.calls[0].method,"GET");
  assert.ok(next.calls[0].headers["idempotency-key"]===first.calls[0].headers["idempotency-key"]);
  assert.equal(next.el("choice").value,"inbox");
  assert.ok(next.store.get("case")===s.sends[0][0].data.id);
  const confirmed=tab(s,next.store); await confirmed.settled();
  assert.equal(confirmed.calls[0].url,"/api/case");
  assert.equal(confirmed.calls[0].method,"GET");
  assert.equal(s.sends.length,1);
});
test("A pre-admission failure stays unfiled after refresh until manual retry",async t=>{
  const s=fixture(t),first=tab(s,new Map(),"before");await first.click();
  const next=tab(s,first.store); await next.settled();
  assert.equal(next.calls.length,1);
  assert.equal(next.calls[0].method,"GET");
  assert.equal(s.count("admissions"),0);
  await next.click();
  assert.ok(next.calls[1].headers["idempotency-key"]===first.calls[0].headers["idempotency-key"]);
  assert.equal(s.sends.length,1);
});
test("Choice changes, explicit start over and terminal cases rotate the key",async t=>{
  for(const scenario of ["change","start","withdrawn","retired"]){
    const s=fixture(t),ui=tab(s,new Map(),"after");await ui.click();
    const id=s.sends[0][0].data.id;
    if(scenario==="change")ui.change("rest");
    if(scenario==="start")await ui.withdraw();
    if(scenario==="withdrawn"){await ui.click();await ui.withdraw();assert.equal(s.book.read(id).status,"withdrawn");}
    if(scenario==="retired"){
      s.book.write(id,"retired","Done.",{note:"test"});
      await ui.click(); await ui.click();
    }
    assert.equal(s.count("admissions"),1);
    await ui.click();
    assert.equal(s.count("admissions"),2);
    assert.ok(ui.calls.at(-1).headers["idempotency-key"]!==ui.calls[0].headers["idempotency-key"]);
    assert.ok(ui.store.get("case")!==id);
    if(scenario==="change")assert.equal(s.sends[1][0].data.choice,"rest");
  }
});
test("A wrong-choice response is never accepted as the active case",async t=>{
  const s=fixture(t),ui=tab(s,new Map(),"wrong");await ui.click();
  assert.ok(ui.store.get("case").startsWith("{"));
  assert.equal(ui.el("choice").value,"today");
  await ui.click();
  assert.equal(s.count("admissions"),1);
});
test("Twelve concurrent duplicates during a held send and one withdrawal do not resend",async t=>{
  const s=fixture(t),key=randomUUID();
  const gate=Promise.withResolvers(),entered=Promise.withResolvers();
  s.hold=()=>{entered.resolve();return gate.promise;};
  const original=s.post(key);
  await entered.promise;
  const duplicates=await Promise.all(Array.from({length:12},()=>s.post(key)));
  assert.equal(s.count("admissions"),1);
  assert.equal(s.sends.length,1);
  const id=s.sends[0][0].data.id;
  assert.ok(duplicates.every(r=>r.status===200&&JSON.parse(r.raw).id===id));
  assert.equal((await s.post(key,"rest")).status,409);
  assert.equal((await s.lookup(key,"rest")).status,409);
  s.hold=null;
  await s.call("/api/case",{method:"DELETE",headers:{"x-case":id}});
  gate.resolve();
  assert.equal((await (await original).json()).status,"withdrawn");
  assert.equal((await (await s.post(key)).json()).status,"withdrawn");
  assert.equal(s.sends.length,2);
  assert.equal(s.sends[1].name,"stop/case.withdrawn");
});
test("Malformed headers, injected server ID and body keys are rejected, no-key API unchanged",async t=>{
  const s=fixture(t),key=randomUUID();
  for(const bad of ["","unknown",key+","+key,"a".repeat(400),key.toUpperCase()])
    assert.equal((await s.post(bad)).status,400);
  // Simulate an interrupted delivery despite complete-looking JSON.
  if (!baseline) {
    const partial = await s.call("/api/cases",{method:"POST",complete:false,
      headers:{"content-type":"application/json","idempotency-key":key},body:'{"choice":"today"}'});
    assert.equal(partial.status,400);
    assert.equal(s.sends.length,0);
  }
  assert.equal((await s.post(key,"today",{choice:"today",id:key})).status,422);
  assert.equal((await s.post(key,"today",{choice:"today",key:"x"})).status,422);
  assert.equal(s.sends.length,0);
  const answer=await s.post(key);
  assert.equal(answer.status,202);
  assert.ok((await answer.json()).id!==key);
  assert.ok(!answer.raw.includes(key)&&!JSON.stringify(s.sends).includes(key));
  assert.ok(!JSON.stringify(s.book.db.prepare("SELECT * FROM filings").all()).includes(key));
  assert.ok(!s.book.db.prepare("SELECT body FROM cases").get().body.includes(key));
  assert.equal((await s.post()).status,202);
  assert.equal((await s.post()).status,202);
  assert.equal(s.count("admissions"),3);
});
test("A replay bypasses a full minute quota, new keys remain limited",async t=>{
  const s=fixture(t),key=randomUUID();await s.post(key);
  for(let n=0;n<5;n++)await s.post(randomUUID());
  assert.equal((await s.post(randomUUID())).status,429);
  assert.equal((await s.post(key)).status,200);
  assert.equal(s.count("filings"),6);
  assert.equal(s.sends.length,6);
});
test("Forty rolling daily admissions allow recovery but block new cases",t=>{
  const s=fixture(t),key=randomUUID();
  for(let n=0;n<39;n++)assert.equal(s.book.reserve("rest",randomUUID(),false,n*61000).status,202);
  const now=39*61000;
  const final=s.book.reserve("today",key,false,now);
  assert.equal(final.status,202);
  assert.equal(s.book.reserve("today",randomUUID(),false,now+1).status,429);
  assert.equal(s.book.reserve("today",key,false,now+2).row.id,final.id);
  assert.equal(s.count("admissions"),40);
  assert.equal(s.count("filings"),40);
});
test("Lost callback, 15 minute purge and one-day bounded tombstones",async t=>{
  const s=fixture(t),key=randomUUID(),b=s.book;
  const {id}=b.reserve("inbox",key,false,0);
  assert.equal(b.reserve("inbox",key,false,processingLimit).row.status,"expired");
  assert.equal(b.reserve("inbox",key,false,processingLimit).row.id,id);
  assert.equal(b.reserve("inbox",key,false,ttl).status,410);
  assert.equal(s.count("cases"),0);
  assert.equal(s.count("admissions"),1);
  b.prune(86400000);assert.equal(s.count("filings"),0);
  assert.equal(b.reserve("inbox",key,true,86400000).status,404);
});
test("Stale client intent and server purges never silently resubmit",async t=>{
  const s=fixture(t),ui=tab(s,new Map(),"after");await ui.click();
  const saved=JSON.parse(ui.store.get("case"));
  s.book.prune(Date.now()+ttl);
  assert.equal((await s.post(saved.key)).status,410);
  const reload=tab(s,ui.store);await reload.settled();
  assert.equal(reload.calls[0].method,"GET");
  assert.equal(reload.store.size,0);
  saved.at-=ttl+1;
  const stale=tab(s,new Map([["case",JSON.stringify(saved)]]));await stale.settled();
  assert.equal(stale.calls.length,0);
  assert.equal(s.sends.length,1);
});
test("Dispatcher error is terminal for that key",async t=>{
  const s=fixture(t),key=randomUUID();
  s.hold=()=>{throw Error("Synthetic failure");};
  assert.equal((await s.post(key)).status,503);
  assert.equal((await (await s.post(key)).json()).status,"failed");
  assert.equal(s.sends.length,1);
});
test("Mapping survives SQLite reopen and failed insert rolls back all writes",async t=>{
  const key=randomUUID(),dir=mkdtempSync(join(tmpdir(),"office-case-")),file=join(dir,"synthetic.sqlite");
  const first=new Ledger(file);
  const {id}=first.reserve("rest",key);first.db.close();
  const s=fixture(t,new Ledger(file));
  t.after(()=>{unlinkSync(file);rmdirSync(dir)});
  assert.equal((await (await s.post(key,"rest")).json()).id,id);
  assert.equal(s.sends.length,0);
  s.book.db.exec("CREATE TRIGGER fail_map BEFORE INSERT ON filings BEGIN SELECT RAISE(ABORT,'synthetic'); END;");
  assert.equal((await s.post(randomUUID())).status,500);
  assert.equal(s.count("admissions"),1);
  assert.equal(s.count("cases"),1);
  assert.equal(s.count("filings"),1);
  assert.equal(s.sends.length,0);
});
}
