import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NonRetriableError, Inngest } from "inngest";
import { Ledger, validID, phrases, inspect, panel, tally, ttl } from "../office.mjs";
import { createOffice, copies, names } from "../flows.mjs";
import { buildServer, settings } from "../server.mjs";

test("hosting settings do not expose secrets or let dev overrides reach cloud mode", () => {
  assert.equal(settings({PORT:"10000"}).cloud,false);
  const sample={OFFICE_MODE:"cloud", RENDER_EXTERNAL_URL:"https://office.example.invalid",
    PORT:"10000", INNGEST_EVENT_KEY:"synthetic", INNGEST_SIGNING_KEY:"synthetic"};
  assert.deepEqual(settings(sample), {cloud:true,origin:sample.RENDER_EXTERNAL_URL,port:10000});
  for (const bad of [{PORT:"0"},{PORT:"65536"},{PUBLIC_ORIGIN:"http://office.example.invalid"},
    {INNGEST_DEV:"1"},{INNGEST_BASE_URL:"http://127.0.0.1"},{INNGEST_EVENT_KEY:""},{INNGEST_SIGNING_KEY:""}])
    assert.throws(()=>settings({...sample,...bad}),/^Error: Cloud configuration incomplete\.$/);
});

test("three allowed choices and a comma are the only valid petitions", () => {
  const id = randomUUID();
  for (const choice of Object.keys(phrases)) assert.equal(inspect({id, choice, mark:","}), phrases[choice]);
  for (const choice of ["__proto__", "constructor", false, {}, [], null, ""]) {
    assert.throws(()=>inspect({id, choice, mark:","}), NonRetriableError);
  }
  for (const mark of ["?", ";", "，", ".", undefined]) {
    assert.throws(()=>inspect({id, choice:"rest", mark}), NonRetriableError);
  }
  assert.equal(validID(id + "a"),false);
});
test("copies have deterministic, distinct delivery IDs and a common case key", () => {
  const id = randomUUID();
  const result = copies(id,"today");
  assert.deepEqual(result,copies(id,"today"));
  assert.equal(new Set(result.map(e=>e.id)).size,3);
  assert.ok(result.every(e=>e.name === names.file && e.data.id === id));
});
test("three distinct voters and the same case are required", () => {
  const id = randomUUID();
  const ballots = panel.map(({desk})=>({id,desk}));
  assert.equal(tally(id,ballots),true);
  assert.equal(tally(id,[ballots[0],ballots[1],ballots[0]]),false);
  assert.equal(tally(id,[ballots[0],ballots[1],{...ballots[2],id:randomUUID()}]),false);
  assert.equal(tally(id,[]),false);
  assert.equal(tally(id,[...ballots,{id,desk:"manager"}]),false);
});
test("side effects are idempotent and a closed case cannot change", () => {
  const book = new Ledger();
  for (const first of ["retired","expired","failed","withdrawn"]) {
    const id = book.open("today");
    assert.ok(book.write(id,"folder","One folder."));
    assert.ok(!book.write(id,"folder","Duplicate."));
    assert.ok(book.write(id,first,"Closed."));
    assert.ok(!book.write(id,"retired","Late stamp."));
    assert.ok(!book.write(id,"withdrawn","Late recall."));
    assert.equal(book.read(id).status,first);
    assert.equal(book.read(id).log.length,3);
  }
  book.db.close();
});
test("case expiry does not reset rolling admission limits", () => {
  const book = new Ledger();
  const id = book.open("rest",0);
  for (let i=1;i<6;i++) assert.ok(book.open("today",i));
  assert.equal(book.open("today",1000),null);
  book.prune(ttl);
  assert.equal(book.read(id),undefined);
  for (let i=6;i<40;i++) assert.ok(book.open("inbox",ttl + i * 61000));
  assert.equal(book.open("today",86400000-1),null);
  assert.ok(book.open("today",86400000));
  book.db.close();
});
test("a lost callback cannot leave an application waiting forever", () => {
  const book = new Ledger();
  const id = book.open("today", 0);
  book.prune(44999);
  assert.equal(book.read(id).status, "pending");
  book.prune(45000);
  assert.equal(book.read(id).status, "expired");
  assert.equal(book.write(id, "retired", "Late result"),false);
  book.db.close();
});
test("local case survives reopening the SQLite file", () => {
  const dir = mkdtempSync(join(tmpdir(),"full-stop-test-"));
  try {
    const path = join(dir,"data.sqlite");
    let book = new Ledger(path);
    const id = book.open("today");
    book.write(id,"folder","Opened.");
    book.db.close();
    book = new Ledger(path);
    assert.equal(book.read(id).log.at(-1).key,"folder");
    book.db.close();
  } finally { rmSync(dir,{recursive:true}); }
});

async function fixture(t, cloud = false) {
  const book = new Ledger();
  const office = createOffice(book);
  if (cloud) {
    office.client = new Inngest({
      id: "signature-fixture", isDev: false, signingKey: "signkey-test-" + "1".repeat(64),
      eventKey: "synthetic", baseUrl: "http://127.0.0.1:18333",
      fetch: async () => { throw Error("This test has no network upstream"); }
    });
    office.functions = [office.client.createFunction({id:"ignore",triggers:{event:"fixture/none"}},async()=>null)];
  }
  const sent = [];
  office.client.send = async payload => {sent.push(payload);return {ids:[]};};
  const origin = "http://127.0.0.1:18332";
  const server = buildServer({ book, origin, ...office, cloud });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=> { server.close(); book.db.close(); });
  const call = (path,init={}) => new Promise((resolve,reject) => {
    import("node:http").then(({request})=>{
      const req=request("http://127.0.0.1:" + server.address().port + path, {
        method:init.method || "GET",
        headers:{host:"127.0.0.1:18332",...(init.body && {"content-length":Buffer.byteLength(init.body)}),...init.headers}
      }, res=>{
        let raw = "";
        res.setEncoding("utf8");
        res.on("data",b=>raw+=b);
        res.on("end",()=>resolve({status:res.statusCode,headers:res.headers,raw}));
      });
      req.on("error",reject);
      req.end(init.body);
    }).catch(reject);
  });
  const submit = (body, headers) => call("/api/cases",{method:"POST",headers:{"content-type":"application/json",...headers},body});
  return { book, office, sent, call, submit };
}
test("cloud-mode SDK refuses an unsigned execution on loopback with a synthetic key", async t => {
  const {call,sent} = await fixture(t,true);
  const r = await call("/api/inngest?fnId=signature-fixture-ignore&stepId=step", {
    method: "POST", body: "{}", headers: {"content-type":"application/json"}
  });
  assert.ok([401,403].includes(r.status), "Expected signature rejection, got " + r.status);
  assert.equal(sent.length,0);
});
test("browser input cannot supply a user ID, priority or arbitrary event", async t => {
  const {submit,sent} = await fixture(t);
  for (const body of ['{"choice":"sleep"}','{"choice":"rest","priority":500}','{}','null','[]','{"choice":["rest"]}'])
    assert.equal((await submit(body)).status,422);
  assert.equal((await submit("[")).status,400);
  assert.equal((await submit("X".repeat(65))).status,413);
  assert.equal((await submit("{}",{"content-type":"text/plain"})).status,415);
  assert.equal((await submit('{"choice":"today"}',{origin:"https://elsewhere.invalid"})).status,403);
  assert.equal(sent.length,0);
});
test("no public list, no URL capabilities and no foreign browser callbacks", async t => {
  const {call} = await fixture(t);
  for(const path of ["/api/cases","/api/case?token=example","/.env","/office.sqlite","/server.mjs","/../flows.mjs"])
    assert.equal((await call(path)).status,404);
  assert.equal((await call("/",{headers:{host:"elsewhere.invalid"}})).status,421);
  assert.equal((await call("/api/inngest",{headers:{"sec-fetch-site":"cross-site"}})).status,403);
  const page = await call("/");
  assert.equal(page.status,200);
  assert.ok(page.headers["content-security-policy"].includes("frame-ancestors 'none'"));
  assert.ok(!page.raw.includes("<!-- POST -->"));
});
test("single withdrawal signal, repeat reads and requests preserve terminal status", async t => {
  const {call,submit,sent} = await fixture(t);
  const started = await submit('{"choice":"rest"}');
  const {id} = JSON.parse(started.raw);
  assert.equal(started.status,202);
  assert.deepEqual(sent[0],copies(id,"rest"));
  const headers = {"x-case":id};
  assert.equal((await call("/api/case",{headers:{"x-case":randomUUID()}})).status,404);
  for (const method of ["DELETE","DELETE","GET"]) {
    const response = await call("/api/case",{method,headers});
    assert.equal(JSON.parse(response.raw).status,"withdrawn");
  }
  assert.equal(sent.length,2);
  assert.equal(sent[1].name,names.recall);
});
test("a saturated desk returns 429 before sending anything else", async t => {
  const {submit,sent} = await fixture(t);
  for(let i=0;i<6;i++) assert.equal((await submit('{"choice":"inbox"}')).status,202);
  assert.equal((await submit('{"choice":"rest"}')).status,429);
  assert.equal(sent.length,6);
});
test("an offline engine never yields a fabricated retirement", async t => {
  const {submit,office,book} = await fixture(t);
  office.client.send = async () => {throw new Error("Synthetic outage");};
  const response = await submit('{"choice":"today"}');
  assert.equal(response.status,503);
  assert.ok(!response.raw.includes("Synthetic outage"));
  const {id} = book.db.prepare("SELECT id FROM cases").get();
  assert.equal(book.read(id).status,"failed");
});
