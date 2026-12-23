// Disposable loopback PostgreSQL only. Pass fresh databases named trial<number>.
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { boot, poolFor } from "../database.mjs";
import { openDurable, initializeEmpty } from "../durable.mjs";
import { plan, prepare, readyServer } from "../setup.mjs";

const local = process.env.OFFICE_DATABASE_URL;
const url = new URL(local);
assert.equal(url.hostname, "127.0.0.1");
assert.match(url.pathname, /^\/trial\d+$/);
assert.ok(url.port && url.port !== "5432" && !url.search && !url.hash);
const pool = new Pool({connectionString:local,max:5});
const connect = () => poolFor({OFFICE_DATABASE_URL:local});
const database = url.pathname.slice(1);
const target = "dpg-example-a" + url.pathname;
const env = { PORT:"10000", RENDER:"true", RENDER_SERVICE_TYPE:"web", IS_PULL_REQUEST:"false",
  OFFICE_MODE:"setup", OFFICE_SETUP_TARGET:target, OFFICE_SETUP_UNTIL:String(Date.now()+600000),
  OFFICE_DATABASE_URL:"postgresql://demo:example@"+target };
const until = Number(env.OFFICE_SETUP_UNTIL);
const outcome = {};
try {
  assert.deepEqual(plan(env), {port:10000,until,database});
  const wrong = [
    {OFFICE_MODE:"cloud"}, {RENDER:"false"}, {IS_PULL_REQUEST:"true"}, {IS_PULL_REQUEST:undefined},
    {RENDER_SERVICE_TYPE:"worker"}, {PORT:"0"}, {PORT:"65536"}, {PORT:"NaN"},
    {OFFICE_SETUP_UNTIL:Date.now()-1}, {OFFICE_SETUP_UNTIL:Date.now()+3600000},
    {OFFICE_SETUP_UNTIL:""}, {OFFICE_SETUP_TARGET:"dpg-other-a"+url.pathname},
    {OFFICE_SETUP_TARGET:"dpg-example-a/other"}, {OFFICE_STORE_ID:randomUUID()},
    {INNGEST_EVENT_KEY:"dummy"}, {INNGEST_SIGNING_KEY:"dummy"}, {INNGEST_DEV:"1"},
    {OFFICE_DATABASE_URL:env.OFFICE_DATABASE_URL+"?sslmode=require"},
    {OFFICE_DATABASE_URL:env.OFFICE_DATABASE_URL+"#fragment"},
    {OFFICE_DATABASE_URL:env.OFFICE_DATABASE_URL.replace("example-a","example-a.example.com")},
    {OFFICE_DATABASE_URL:env.OFFICE_DATABASE_URL.replace("example-a","example-a:6543")},
    {OFFICE_DATABASE_URL:local},
  ];
  let connections=0;
  for (const patch of wrong) {
    await assert.rejects(prepare({...env,...patch},()=>{connections++; throw new Error();}));
  }
  assert.equal(connections,0);
  outcome.configurationRefusals = wrong.length;
  const empty = async () => {
    const result=await pool.query("SELECT to_regclass('public.full_stop_ledger') AS ledger, to_regclass('public.full_stop_prepared') AS marker");
    assert.deepEqual(result.rows,[{ledger:null,marker:null}]);
  };
  await empty();
  await assert.rejects(initializeEmpty(pool,"other",until));
  await assert.rejects(initializeEmpty(pool,database,0));
  await assert.rejects(boot({OFFICE_DATABASE_URL:local,OFFICE_STORE_ID:randomUUID()},true));
  await empty();
  await pool.query("CREATE SCHEMA unrelated");
  await pool.query("CREATE TABLE unrelated.occupant (i integer)");
  await pool.query("INSERT INTO unrelated.occupant VALUES (71)");
  await assert.rejects(prepare(env,connect));
  assert.deepEqual((await pool.query("SELECT * FROM unrelated.occupant")).rows,[{i:71}]);
  await empty();
  await pool.query("DROP TABLE unrelated.occupant");
  await pool.query("DROP SCHEMA unrelated");
  const both=await Promise.allSettled([prepare(env,connect),prepare(env,connect)]);
  assert.equal(both.filter(x=>x.status==="fulfilled").length,1);
  const {id}=both.find(x=>x.status==="fulfilled").value;
  assert.equal((await pool.query("SELECT id FROM public.full_stop_prepared")).rows[0].id,id);
  const normal={OFFICE_DATABASE_URL:local,OFFICE_STORE_ID:id};
  for (const patch of [{OFFICE_MODE:"setup"},{OFFICE_SETUP_TARGET:target},{OFFICE_SETUP_UNTIL:String(until)}])
    await assert.rejects(boot({...normal,...patch},true));
  const book=await openDurable(pool,id);
  const key=randomUUID();
  const filing=await book.reserve("today",key,false,Date.now());
  assert.equal(filing.status,202);
  await assert.rejects(prepare(env,connect));
  await assert.rejects(openDurable(pool,randomUUID()));
  const reopened=await openDurable(pool,id);
  assert.equal((await reopened.reserve("today",key,false,Date.now())).row.id,filing.id);
  outcome.concurrentCreates=1;
  outcome.repeatedFilingPreserved=true;
  const server=readyServer();
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const origin="http://127.0.0.1:"+server.address().port;
    const paths=[["GET","/health"],["POST","/health"],["GET","/health?setup"],
      ["GET","/"],["POST","/api/inngest"],["PUT","/api/inngest"],["POST","/api/file"],
      ["GET","/setup"],["POST","/setup"]];
    for (const [method,route] of paths) {
      const res=await fetch(origin+route,{method});
      const ok=route==="/health" && method==="GET";
      assert.equal(res.status,ok?200:404);
      assert.equal(res.headers.get("cache-control"),"no-store");
      assert.deepEqual(await res.json(),ok?{mode:"setup",ready:true}:{});
    }
    outcome.httpChecks=paths.length;
  } finally { server.close(); }
  await pool.query("DROP TABLE public.full_stop_ledger");
  await assert.rejects(prepare(env,connect));
  await assert.rejects(boot(normal,true));
  assert.equal((await pool.query("SELECT to_regclass('public.full_stop_ledger') AS id")).rows[0].id,null);
  outcome.missingLedgerRefused=true;
  outcome.unrelatedDataUntouched=true;
  console.log(JSON.stringify(outcome));
} finally { await pool.end(); }
