// Check that loss of evidence for any lesson prevents a complete report.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { reconcile, copyReport, requireCopies } from "./evidence.mjs";
if (process.argv.length!==3) throw Error("Usage: node tools/test-evidence.mjs engine.json");
const original=JSON.parse(readFileSync(process.argv[2],"utf8"));
const {lessons}=reconcile(original);
const change=[
  ({main})=>main.spans=main.spans.filter(s=>s.name!=="stamp-period"),
  ({bad})=>bad.spans.find(s=>s.name==="one-folder").attempts++,
  ({main})=>main.spans.find(s=>s.name==="ask-payroll").stepOp="RUN",
  ({main})=>main.spans.find(s=>s.name==="listen-for-staple").status="FAILED",
  ({clock})=>clock.status="COMPLETED",
  ({rules})=>rules.review.concurrency[0].limit++,
  ({rules})=>rules.review.throttle.period="5s",
  ({doc})=>doc.ingress.pop(),
  ({doc,review})=>doc.traces.splice(doc.traces.indexOf(review),1),
  ({review})=>review.packets[0].priority++,
  ({bundle})=>bundle.batch=false,
  ({main})=>{const score=main.metadata.find(m=>m.kind==="inngest.score.fits-one-line");score.values.value=!score.values.value;}
];
assert.equal(change.length,12);
assert.equal(lessons.length,change.length);
for (const [i,mutate] of change.entries()) {
  const doc=structuredClone(original);
  const run=(name,id=doc.cases[0].id)=>doc.traces.find(t=>t.ids[0]===id && t.function.name===name);
  mutate({doc,rules:doc.rules,main:run("retirement"),bad:run("retirement",doc.invalid),
    clock:run("overtime"),review:run("review"),bundle:run("bundle-ballots")});
  assert.throws(()=>reconcile(doc),{name:"AssertionError"},lessons[i]);
  console.log("Rejected altered evidence for",i+1,lessons[i]);
}

const first = original.ingress[0];
const another="00000000000000000000000001";
assert.ok(!original.ingress.some(e=>e.id===another));
const eventChanges=[
  ["repeatedPairs",rows=>rows.push({...first})],
  ["extraIdsForKeys",rows=>rows.push({...first,id:another})],
  ["sharedIds",rows=>{rows[1].id=first.id;}],
  ["invalidRows",rows=>{delete rows[0].id;}],
  ["invalidRows",rows=>{rows[0].id=" ";}],
  ["invalidRows",rows=>{rows[0].name="different";}],
  ["missing",rows=>rows.pop()],
  ["unexpected",rows=>{rows[0].idempotencyKey+="-other";}]
];
for(const [name,edit] of eventChanges){
  const doc=structuredClone(original);
  edit(doc.ingress);
  assert.equal(copyReport(doc)[name],1,name);
  assert.throws(()=>requireCopies(doc),{name:"AssertionError"});
  assert.throws(()=>reconcile(doc),{name:"AssertionError"});
}
console.log("Rejected eight event-history changes.");
