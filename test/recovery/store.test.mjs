// Loaded beside the app by verify.mjs. No browser, accounts or engine.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import vm from "node:vm";
import { Ledger, ttl } from "./office.mjs";
import { Ledger as Previous } from "./pre-store.mjs";
import { createOffice } from "./flows.mjs";
import { buildServer } from "./server.mjs";

const baseline = process.env.STORE_BASELINE === "1";
function office(t, file = ":memory:") {
  const book = new Ledger(file), sends = [], sdk = createOffice(book);
  sdk.client.send = async events => { sends.push(events); return {ids:[]}; };
  const server = buildServer({book,...sdk,origin:"http://127.0.0.1"});
  function close() { if(book.db.isOpen) {server.emit("close");book.db.close();} }
  t.after(close);
  async function call(url, init = {}) {
    const req=Readable.from(init.body?[Buffer.from(init.body)]:[]);
    Object.assign(req,{complete:true,url,method:init.method||"GET",headers:{host:"127.0.0.1",
      "content-length":String(Buffer.byteLength(init.body||"")),...init.headers}});
    let status, raw;
    const headers={};
    await server.listeners("request")[0](req,{setHeader(k,v){headers[k]=v;},
      writeHead(n){status=n;},end(s){raw=String(s);}});
    return {status,headers,raw,ok:status>=200&&status<300,json:async()=>JSON.parse(raw)};
  }
  return {book,sends,call,close,
    count:table=>book.db.prepare("SELECT COUNT(*) AS n FROM "+table).get().n,
    post:(key,choice="today")=>call("/api/cases",{method:"POST",body:JSON.stringify({choice}),
      headers:{"content-type":"application/json",...(key===undefined?{}:{"idempotency-key":key})}})};
}

async function tab(site, saved = new Map(), fault = "", options = {}) {
  const html=await site.current.call("/");
  assert.equal(html.status,200);
  assert.equal(html.headers["cache-control"],"no-store");
  const store=html.raw.match(/<body data-store="([^"]+)">/)?.[1];
  if (!baseline) assert.equal(store,site.current.book.storeId);
  const js=await site.current.call("/app.js");
  const fields=new Map(), calls=[];
  function el(id) {
    if (!fields.has(id)) fields.set(id,{value:"today",labels:[{}],selectedIndex:0,innerHTML:"",textContent:"",
      append(){},replaceChildren(){},focus(){},setAttribute(){}});
    return fields.get(id);
  }
  const sessionStorage={getItem:k=>saved.get(k),removeItem:k=>saved.delete(k),
    setItem:(k,v)=>{if(options.noStorage)throw Error("blocked");saved.set(k,v);}};
  const document={body:{dataset:options.noBinding?{}:{store}},getElementById:el,querySelector:el,createElement:()=>el(Symbol())};
  async function fetch(url,init) {
    const event={url,...init,saved:saved.get("case")};
    calls.push(event);
    const mode=fault;fault="";
    if(mode==="before")throw Error("unreachable");
    const result=await site.current.call(url,init);
    event.status=result.status;
    if(mode==="after")throw Error("response lost");
    return result;
  }
  const ctx=vm.createContext({document,sessionStorage,crypto:{randomUUID},fetch,
    AbortSignal:{timeout:()=>undefined},setTimeout:()=>0,clearTimeout(){}});
  vm.runInContext(js.raw,ctx);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(vm.runInContext("busy",ctx),false);
  return {saved,calls,el,click:()=>el("file").onclick()};
}
function empty(s) {
  for(const table of ["admissions","filings","cases","pending_dispatch","pending_recalls"])
    assert.equal(s.count(table),0,table);
  assert.equal(s.sends.length,0);
}
for(const failure of ["after","before"]) for(const refresh of [false,true]) {
  const label=(failure==="after"?"lost receipt":"failed before sending")+(refresh?", reload":", same tab");
  test((baseline?"BASE: replacement opens an unintended case; ":"Replacement blocks implicit refile; ")+label,async t=>{
    const a=office(t), b=office(t), site={current:a};
    const original=await tab(site,new Map(),failure);
    await original.click();
    const intent=JSON.parse(original.saved.get("case"));
    assert.equal(original.calls[0].headers["idempotency-key"],intent.key);
    assert.equal(JSON.parse(original.calls[0].saved).key,intent.key);
    assert.equal(original.el("file").textContent,"Retry same application");
    assert.equal(a.sends.length,failure==="after"?1:0);
    site.current=b;
    if (!baseline) assert.notEqual(a.book.storeId,b.book.storeId);
    a.close();
    const current=refresh?await tab(site,original.saved):original;
    if(baseline) {
      await current.click();
      assert.equal(b.count("admissions"),1);
      assert.equal(b.sends.length,1);
      return;
    }
    if(!refresh) await current.click();
    const rejected=current.calls.at(-1);
    assert.equal(rejected.status,412);
    assert.equal(rejected.method,refresh?"GET":"POST");
    assert.equal(rejected.headers["idempotency-key"],intent.key);
    assert.equal(current.el("file").textContent,"Start over");
    assert.match(current.el("story").textContent,/can’t verify/);
    assert.equal(current.el("notice").textContent,current.el("story").textContent);
    assert.equal(current.el("choice").disabled,true);
    empty(b);
    const calls=current.calls.length;
    await current.click();
    assert.equal(current.calls.length,calls);
    assert.equal(current.el("file").textContent,"File new application");
    empty(b);
    await current.click();
    assert.equal(b.count("admissions"),1);
    assert.equal(b.sends.length,1);
    const replacement=current.calls.at(-1).headers["idempotency-key"];
    assert.equal(replacement.split(".")[0],b.book.storeId);
    assert.notEqual(replacement.split(".")[1],intent.key.split(".")[1]);
  });
}

if(!baseline) {
for(const failure of ["after","before"]) test("Same SQLite reopen keeps original intent and exactly one send: "+failure,async t=>{
  const file="stable-"+failure+".sqlite", first=office(t,file), site={current:first};
  const original=await tab(site,new Map(),failure);
  await original.click();
  const key=original.calls[0].headers["idempotency-key"];
  const id=first.book.storeId;
  first.close();
  const next=office(t,file);site.current=next;
  assert.equal(next.book.storeId,id);
  const page=await tab(site,original.saved);
  assert.equal(page.calls[0].method,"GET");
  assert.equal(page.calls[0].headers["idempotency-key"],key);
  if(failure==="before"){
    empty(next);
    await page.click();
    assert.equal(page.calls.at(-1).headers["idempotency-key"],key);
  }
  assert.equal(next.count("admissions"),1);
  const all=[...first.sends,...next.sends];
  assert.equal(all.length,1);
  assert.equal(page.saved.get("case"),all[0][0].data.id);
});
test("A lost mismatch response cannot rebind a filing; repeated reloads only check",async t=>{
  const site={current:office(t)}, a=await tab(site,new Map(),"after");
  await a.click();
  const key=a.saved.get("case");
  const b=office(t);site.current=b;
  const retry=await tab(site,a.saved,"after");
  assert.equal(retry.calls[0].status,412);
  await retry.click();
  assert.equal(retry.calls.at(-1).status,412);
  assert.equal(a.saved.get("case"),key);
  const again=await tab(site,a.saved);
  assert.deepEqual(again.calls.map(c=>c.method),["GET"]);
  assert.equal(again.el("file").textContent,"Start over");
  empty(b);
});
test("A confirmed case missing on reload presents a separate new filing decision",async t=>{
  const site={current:office(t)}, original=await tab(site);
  await original.click();
  const next=office(t);site.current=next;
  const page=await tab(site,original.saved);
  assert.equal(page.calls[0].url,"/api/case");
  assert.equal(page.el("file").textContent,"Start over");
  await page.click();
  empty(next);
  assert.equal(page.el("file").textContent,"File new application");
});
test("Legacy SQLite migration restores known keys; missing legacy keys never become POSTs",async t=>{
  const file="legacy.sqlite", old=new Previous(file), key=randomUUID();
  const {id}=old.reserve("today",key);
  old.db.close();
  const s=office(t,file), site={current:s};
  const saved=k=>new Map([["case",JSON.stringify({choice:"today",key:k,at:Date.now()})]]);
  const found=await tab(site,saved(key));
  assert.equal(found.saved.get("case"),id);
  const unknown=await tab(site,saved(randomUUID()),"before");
  await unknown.click();
  assert.deepEqual(unknown.calls.map(c=>c.method),["GET","GET"]);
  assert.equal(unknown.el("file").textContent,"Start over");
  assert.equal(s.count("admissions"),1);
  assert.equal(s.sends.length,0);
  assert.equal((await s.post(key)).status,200);
  assert.equal((await s.post(randomUUID())).status,202);
  assert.equal((await s.post()).status,202);
});
test("Malformed or foreign compound keys fail before admission; no key in payload, URL, case or events",async t=>{
  const s=office(t), id=s.book.storeId, key=id+"."+randomUUID();
  for(const invalid of [id+".","."+randomUUID(),key+".extra",key.toUpperCase(),key+","+key])
    assert.equal((await s.post(invalid)).status,400);
  assert.equal((await s.post(randomUUID()+"."+randomUUID())).status,412);
  empty(s);
  const page=await tab({current:s});
  await page.click();
  const req=page.calls[0], actual=req.headers["idempotency-key"];
  assert.equal(req.url,"/api/cases");
  assert.equal(req.body,'{"choice":"today"}');
  assert.equal(actual.split(".")[0],id);
  const row=s.book.read(page.saved.get("case"));
  assert.ok(!JSON.stringify([row,s.sends,s.book.db.prepare("SELECT * FROM filings").all()]).includes(actual));
  assert.equal((await s.post(actual,"rest")).status,409);
  for(let n=0;n<5;n++)assert.equal((await s.post(id+"."+randomUUID())).status,202);
  assert.equal((await s.post(key)).status,429);
  assert.equal((await s.post(actual)).status,200);
  assert.equal(s.sends.length,6);
  s.book.prune(Date.now()+ttl);
  assert.equal((await s.post(actual)).status,410);
  assert.equal(s.book.storeId,id);
});
test("Missing page identity or denied tab storage fails closed before transmission",async t=>{
  const s=office(t);
  for(const options of [{noBinding:true},{noStorage:true}]){
    const page=await tab({current:s},new Map(),"",options);
    await page.click();
    assert.equal(page.calls.length,0);
    assert.match(page.el("story").textContent,/Reload|storage/);
  }
  empty(s);
});
}
