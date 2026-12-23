// Offline reconciliation for `npm run verify -- engine.json` on an isolated dev engine.
// The report describes the captured sample. It does not attest to a hosted deployment.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const lessons = [
  "Durable steps","Fail fast","Invoke","Wait for event","Sleep and cancel",
  "Concurrency keys","Throttling","Debounce","Fan-out","Priority","Batching","Agent Evals"
];
const one = (a,label) => { assert.equal(a.length,1,label); return a[0]; };
const words = {today:"You’ve done enough for today.",inbox:"The inbox can wait."};
const priorities = {breath:45,tail:0,word:15};
const completed = "COMPLETED";
// Report only cardinalities. Do not print case identifiers or raw events.
// A repeated row cannot by itself establish a second execution or charge.
export function copyReport({cases,invalid,ingress}) {
  const planned=cases.flatMap(c=>[1,2,3].map(i=>c.id+"-copy-"+i)).concat(invalid+"-bad");
  const keys=new Set(planned), found=new Set(), ids=new Set(), pairs=new Set();
  let invalidRows=0;
  for (const event of ingress) {
    const key=event?.idempotencyKey;
    const id=event?.id;
    if (event?.name!=="stop/copy.filed" || typeof key!=="string" || !key ||
        typeof id!=="string" || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id)) {
      invalidRows++;
      continue;
    }
    found.add(key);
    ids.add(id);
    pairs.add(JSON.stringify([key,id]));
  }
  return {
    expected:keys.size, rows:ingress.length, keys:found.size, internalIds:ids.size,
    repeatedPairs:ingress.length-invalidRows-pairs.size,
    extraIdsForKeys:pairs.size-found.size, sharedIds:pairs.size-ids.size,
    missing:[...keys].filter(k=>!found.has(k)).length,
    unexpected:[...found].filter(k=>!keys.has(k)).length, invalidRows
  };
}
export function requireCopies(evidence) {
  const report=copyReport(evidence);
  assert.deepEqual(report,{expected:10,rows:10,keys:10,internalIds:10,
    repeatedPairs:0,extraIdsForKeys:0,sharedIds:0,missing:0,unexpected:0,invalidRows:0},
    "Event receipt mismatch "+JSON.stringify(report));
  return report;
}
export function reconcile({sdk,rules,cases,traces,invalid,ingress}) {
  assert.equal(sdk,"dev");
  assert.deepEqual(cases.map(c=>c.choice),["today","inbox","rest"]);
  const all = new Set([...cases.map(c=>c.id),invalid]);
  assert.equal(all.size,4);
  assert.equal(new Set(traces.map(t=>t.id)).size,traces.length);
  for (const t of traces) {
    assert.ok(t.id && t.ids.length && all.has(t.ids[0]));
    assert.deepEqual(t.ids,t.packets.map(p=>p.id));
    assert.ok(t.ids.every(id=>id===t.ids[0]));
    assert.ok(Object.hasOwn(rules,t.function.name));
  }
  const runs = (id,name) => traces.filter(t=>t.ids[0]===id && t.function.name===name);
  const job = (id,name,status=completed) => {
    const found = one(runs(id,name),name);
    assert.equal(found.status,status,name);
    return found;
  };
  const step = (t,name,op="RUN",status=completed) => {
    const match = one(t.spans.filter(s=>s.name===name),name);
    assert.equal(match.status,status,name);
    assert.equal(match.stepOp,op,name);
    return match;
  };
  const key = "event.data.id";
  const { review,retirement,overtime } = rules;
  assert.deepEqual(retirement.debounce,{key,period:"1s",timeout:"3s"});
  assert.deepEqual(review.throttle,{burst:1,key,limit:1,period:"1s"});
  assert.equal(review.priority.run,"event.data.priority");
  const cap = one(review.concurrency,"per-case concurrency");
  assert.equal(cap.key,key); assert.equal(cap.limit,1);
  assert.deepEqual(rules["bundle-ballots"].batchEvents,{key,maxSize:3,timeout:"3s"});
  for (const rule of [review,retirement,overtime]) {
    const events = rule.cancel.filter(cancel=>cancel.if==="event.data.id == async.data.id").map(c=>c.event);
    assert.ok(events.includes("stop/case.withdrawn"));
    if (rule===overtime) assert.ok(events.includes("stop/case.closed"));
  }
  const receipts=requireCopies({cases,invalid,ingress});
  const bad = job(invalid,"retirement","FAILED");
  assert.equal(traces.filter(t=>t.ids.includes(invalid)).length,1);
  assert.equal(one(bad.packets,"invalid mark").mark,"?");
  assert.equal(step(bad,"one-folder","RUN","FAILED").attempts,0);
  const rows = [];
  for (const {id,choice,status,created,log} of cases) {
    const withdrawn = choice==="rest";
    assert.equal(status,withdrawn?"withdrawn":"retired");
    assert.equal(log.at(-1).key,status);
    const index = Object.fromEntries(log.map(e=>[e.key,e]));
    assert.equal(Object.keys(index).length,log.length);
    const main = job(id,"retirement",withdrawn?"CANCELLED":completed);
    const packet = one(main.packets,"debounced application");
    assert.equal(packet.choice,choice);
    assert.ok([1,2,3].includes(packet.copy) && packet.mark===",");
    assert.equal(index.folder.runId,main.id);
    assert.equal(index.folder.copy,packet.copy);
    step(main,"one-folder");
    step(main,"ask-payroll","INVOKE");
    const payroll = job(id,"verify-employment");
    assert.equal(one(payroll.packets,"payroll").choice,choice);
    step(payroll,"verify-mark");
    const clock = job(id,"overtime","CANCELLED");
    assert.ok(index.clock && index.checked);
    const reviews = runs(id,"review");
    assert.equal(reviews.length,3);
    assert.deepEqual(reviews.map(r=>one(r.packets,"review").desk).sort(),Object.keys(priorities));
    const row = {choice,status,run:main.id,elapsedMs:log.at(-1).at-created};
    rows.push(row);
    if (withdrawn) {
      assert.ok(!index.retired && !index.eval);
      continue;
    }
    assert.ok(clock.spans.some(s=>s.name==="grace-period" && s.stepOp==="SLEEP"));
    step(main,"listen-for-staple","WAIT_FOR_EVENT");
    step(main,"last-paid-pause","SLEEP");
    step(main,"cancel-overtime");
    assert.ok(main.spans.some(s=>s.name==="call-the-panel" && s.status===completed));
    assert.equal(index.retired.runId,main.id);
    assert.equal(index.retired.text,words[choice]);
    assert.ok(index.retired.at-index.pause.at>=1950);
    const stamps = reviews.map(t=>{
      const {desk,priority}=t.packets[0];
      assert.equal(t.status,completed);
      assert.equal(priority,priorities[desk]);
      assert.equal(index[desk].priority,priority);
      assert.equal(index[desk].runId,t.id);
      const stamp=step(t,"stamp");
      step(t,"cast");
      const from=Date.parse(stamp.startedAt),to=Date.parse(stamp.endedAt);
      assert.ok(from<=to);
      return {desk,from,to};
    }).sort((a,b)=>a.from-b.from || a.to-b.to);
    row.stampOrder=stamps.map(s=>s.desk);
    row.startGapsMs=stamps.slice(1).map((s,i)=>{
      assert.ok(stamps[i].to<=s.from,"overlapping stamp steps");
      return s.from-stamps[i].from;
    });
    const batches=runs(id,"bundle-ballots");
    assert.deepEqual(batches.flatMap(t=>t.packets.map(p=>p.desk)).sort(),Object.keys(priorities));
    assert.equal(log.filter(e=>e.key.startsWith("batch-")).length,batches.length);
    row.batchSizes=batches.map(t=>{
      assert.ok(t.batch && t.status===completed && t.packets.length<=3);
      step(t,"check-quorum");
      assert.deepEqual([...index["batch-"+t.id].desks].sort(),t.packets.map(p=>p.desk).sort());
      return t.packets.length;
    });
    assert.ok(batches.some(t=>t.spans.some(s=>s.name==="release-panel" && s.status===completed)));
    step(main,"measure-postcard");
    step(main,"stamp-period");
    const meta = kind => one(main.metadata.filter(m=>m.kind===kind && m.scope==="run"),kind).values;
    const variant=meta("inngest.experiment");
    assert.equal(variant.name,"pension-note");
    assert.ok(["formal","seaside"].includes(variant.variant));
    assert.equal(variant.variant,index.eval.variant);
    assert.equal(variant.variant,index.retired.variant);
    assert.equal(index.eval.length,index.retired.note.length);
    const fits=meta("inngest.score.fits-one-line").value;
    assert.equal(fits,index.eval.length<=36);
    assert.equal(index.eval.fits,fits);
    Object.assign(row,{variant:variant.variant,fits});
  }
  return {mode:"Local Inngest dev engine",functions:Object.keys(rules).length,runs:traces.length,
    lessons,rows,receipts,invalidMark:bad.id,scope:"Registered rules and observed runs. Priority and throttle settings do not guarantee order or minimum gaps."};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv.length!==3) throw Error("Usage: node tools/evidence.mjs engine.json");
  console.log(JSON.stringify(reconcile(JSON.parse(readFileSync(process.argv[2],"utf8"))),null,2));
}
