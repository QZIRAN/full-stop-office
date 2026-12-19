// Independent, synthetic queue lab. Never register these functions in the office.
// Use a SECOND restricted Dev Server on 18433. See LOCAL.md.
import { Inngest } from "inngest";
import { serve } from "inngest/node";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { once } from "node:events";

const engine = "http://127.0.0.1:18433";
const origin = "http://127.0.0.1:18432";
const client = new Inngest({id:"office-queue-lab",isDev:true,baseUrl:engine});
const key = "event.data.id";
const modes = [
  {name:"plain", priority:false, throttle:false},
  {name:"priority", priority:true, throttle:false},
  {name:"metered", priority:false, throttle:true},
  {name:"both", priority:true, throttle:true}
];
const callbacks = [];
const token = randomUUID();
const functions = modes.map(mode=>client.createFunction({
  id: mode.name, triggers:{ event:"lab/" + mode.name },
  retries:0, concurrency:{ key, limit:1 },
  ...(mode.priority && { priority:{run:"event.data.priority"} }),
  ...(mode.throttle && { throttle:{key,limit:1,period:"1s",burst:1} })
}, async ({step,runId,event})=>step.run("stamp",async ()=>{
  const {serial,id,priority} = event.data;
  if (id !== token || !Number.isInteger(serial) || serial<0 || serial>6) return false;
  const row = { mode:mode.name, serial, priority, runId, entered:Date.now() };
  callbacks.push(row);
  // Work inside a step deliberately occupies a keyed slot. A durable sleep
  // would free the slot, defeating the controlled backlog.
  await delay(serial === 0 ? 2500 : 100);
  row.left = Date.now();
  return serial;
})));
const api = serve({ client, functions, serveOrigin:origin, servePath:"/api/inngest" });
const server = createServer((req,res)=>{
  if (req.headers.origin || req.headers["sec-fetch-site"] ||
      !["127.0.0.1:18432","localhost:18432"].includes(req.headers.host) ||
      req.url.split("?")[0] !== "/api/inngest") {res.writeHead(403);res.end();return;}
  return api(req,res);
});
const read = async (url,init={})=>{
  const r = await fetch(url,{redirect:"error",signal:AbortSignal.timeout(4500),...init});
  if(!r.ok) throw Error("HTTP " + r.status + " " + url);
  return r.json();
};
const query = async body=>{
  const r=await read(engine+"/v0/gql",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({query:"{"+body+"}"})});
  if(r.errors) throw Error(JSON.stringify(r.errors));
  return r.data;
};
async function waitUntil(fn,ms=20000) {
  const deadline = Date.now()+ms;
  while(Date.now()<deadline) {
    if(fn()) return;
    await delay(20);
  }
  throw Error("Timed out waiting for a bounded queue sample");
}
const report = { started:new Date(), key:token, groups:[] };
try {
  const initial = await read(engine+"/dev");
  assert.deepEqual(initial.startOpts.urls,[origin+"/api/inngest"]);
  assert.ok(initial.functions.every(f=>f.slug.startsWith("office-queue-lab-")));
  server.listen(18432,"127.0.0.1");
  await once(server,"listening");
  await read(origin+"/api/inngest",{method:"PUT"});
  const synced = await read(engine+"/dev");
  assert.equal(synced.functions.length,4);
  for (const mode of modes) {
    const config = synced.functions.find(f=>f.name===mode.name);
    const group = { ...mode, rules:{concurrency:config.concurrency,throttle:config.throttle,priority:config.priority}, incoming:[] };
    report.groups.push(group);
    const rows = ()=>callbacks.filter(x=>x.mode===mode.name);
    for(const [serial,priority] of [0,0,15,45,0,15,45].entries()) {
      const packet={name:"lab/"+mode.name,id:token+"-"+mode.name+"-"+serial,data:{id:token,serial,priority}};
      const accepted = await read(engine+"/e/local", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(packet)});
      group.incoming.push({serial,priority,event:accepted.ids[0],accepted:Date.now()});
      if(serial===0) await waitUntil(()=>rows()[0]?.serial===0);
      else await delay(60);
    }
    await waitUntil(()=>rows().filter(r=>r.left).length===7);
    await delay(500);
    group.rows = rows();
    for(const item of group.rows) {
      const data=await query(`runTrace(runID:"${item.runId}"){status childrenSpans{name stepOp status startedAt endedAt}}
         runTrigger(runID:"${item.runId}"){IDs payloads}`);
      const trigger=JSON.parse(data.runTrigger.payloads[0]);
      assert.equal(trigger.data.serial,item.serial);
      assert.equal(trigger.data.priority,item.priority);
      assert.equal(data.runTrace.status,"COMPLETED");
      item.stamp=data.runTrace.childrenSpans.find(span=>span.name==="stamp");
      assert.equal(item.stamp.status,"COMPLETED");
    }
    const head = group.rows[0];
    const sample = group.rows.slice(1);
    group.allQueuedBeforeRelease = group.incoming.slice(1).every(q=>q.accepted<head.left);
    group.order = sample.map(r=>r.serial);
    group.weights = sample.map(r=>r.priority);
    const starts = sample.map(r=>Date.parse(r.stamp.startedAt));
    group.gapsMs = starts.slice(1).map((at,i)=>at-starts[i]);
    group.spreadMs = starts.at(-1)-starts[0];
    group.overlaps = group.rows.slice(1).filter((r,i)=>r.entered<group.rows[i].left).length;
    console.log(mode.name,group.allQueuedBeforeRelease,group.order,group.weights,group.gapsMs,group.spreadMs,group.overlaps);
  }
} finally {
  server.close();
  await writeFile(process.argv[2] || "backlog.json",JSON.stringify(report,null,2)+"\n");
}
