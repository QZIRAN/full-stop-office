// Run only against the local office and its isolated Inngest Dev Server.
import { requireCopies } from "../tools/evidence.mjs";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { phrases, panel } from "../office.mjs";
const site = "http://127.0.0.1:18332", engine = "http://127.0.0.1:18333";
const get = async (url, init = {}) => {
  const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000), ...init });
  assert.ok(r.ok, url + " · HTTP " + r.status);
  return r.json();
};
const post = (url, data) => get(url, { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(data) });
const query = async body => {
  const response = await post(engine + "/v0/gql", { query: "{" + body + "}" });
  assert.equal(response.errors, undefined, JSON.stringify(response.errors));
  return response.data;
};
const read = (id, method = "GET") => get(site + "/api/case", { method, headers:{"x-case":id} });
const launch = choice => post(site + "/api/cases", { choice });
const until = async (fn, ms = 40000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await sleep(350);
  }
  throw Error("Local check timed out");
};
const finish = id => until(async () => {
  const row = await read(id);
  return row.status !== "pending" && row;
});
const start = new Date(Date.now() - 200).toISOString();
const status = await get(site + "/health");
assert.equal(status.mode, "local");
const registered = (await get(engine + "/dev")).functions;
assert.deepEqual(registered.map(r=>r.name).sort(), ["bundle-ballots","overtime","retirement","review","verify-employment"]);
const rules = Object.fromEntries(registered.map(({name, triggers, concurrency, throttle, priority, debounce, batchEvents, cancel, steps}) =>
  [name, { triggers, concurrency, throttle, priority, debounce, batchEvents, cancel, retries: steps[0].retries }]));
console.log("SDK functions registered", Object.keys(rules).length);
const invalid = randomUUID();
await post(engine + "/e/local", {name:"stop/copy.filed", id:invalid + "-bad", data:{ id:invalid, choice:"today", mark:"?" }});
const [a,b,c] = await Promise.all(["today","inbox","rest"].map(launch));
await until(async () => (await read(c.id)).log.some(e => e.key === "clock"));
const withdrawn = await read(c.id, "DELETE");
assert.equal(withdrawn.status, "withdrawn");
const cases = await Promise.all([a.id,b.id,c.id].map(finish));
for (const row of cases) console.log(row.id, row.status, (row.log.at(-1).at-row.created)/1000, "seconds");
const runs = async () => (await query(`runs(first:80,orderBy:[{field:QUEUED_AT,direction:DESC}],filter:{from:"${start}"}){edges{node{id function{name} status queuedAt startedAt endedAt}}}`)).runs.edges.map(x => x.node);
const capture = async row => {
  const detail = await query(`runTrigger(runID:"${row.id}"){eventName payloads isBatch}
    runTrace(runID:"${row.id}"){metadata{kind scope values} childrenSpans{name status stepOp attempts startedAt endedAt}}`);
  const packets = detail.runTrigger.payloads.map(x => JSON.parse(x).data);
  const ids = packets.map(x=>x.id);
  return { ...row, event: detail.runTrigger.eventName, batch: detail.runTrigger.isBatch,
    packets: packets.map(({id,choice,mark,copy,desk,priority}) => ({id,choice,mark,copy,desk,priority})),
    ids, metadata: detail.runTrace.metadata.filter(m => /experiment|score/.test(m.kind)), spans: detail.runTrace.childrenSpans };
};
await sleep(2000);
const traces = [];
for (const row of await runs()) {
  const t = await capture(row);
  if (t.ids.some(id => [a.id,b.id,c.id,invalid].includes(id))) traces.push(t);
}
const ingress = (await query(`eventsV2(first:60,filter:{from:"${start}",eventNames:["stop/copy.filed"]}){
  edges{node{id name idempotencyKey occurredAt receivedAt}}
}`)).eventsV2.edges.map(e=>e.node).filter(n=>[a.id,b.id,c.id,invalid].some(id=>n.idempotencyKey?.startsWith(id)));
const evidence = { start, sdk: (await get(site + "/api/inngest")).mode, rules, cases, invalid, traces, ingress };
if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(evidence,null,2) + "\n");
console.log("Receipt counts",JSON.stringify(requireCopies(evidence)));
assert.equal(rules.review.priority.run, "event.data.priority");
assert.equal(rules.review.concurrency[0].key, "event.data.id");
assert.equal(rules.review.concurrency[0].limit, 1);
assert.equal(rules.review.throttle.key, "event.data.id");
assert.equal(rules.review.throttle.limit, 1);
assert.equal(rules.retirement.debounce.period, "1s");
assert.equal(rules["bundle-ballots"].batchEvents.maxSize, 3);
const matching = (id,name) => traces.filter(t => t.ids.includes(id) && t.function.name === name);
const only = (id,name,state) => {
  const matches = matching(id,name);
  assert.equal(matches.length, 1, id + " " + name);
  assert.equal(matches[0].status, state, name);
  return matches[0];
};
for (const row of cases.slice(0,2)) {
  const {id,log} = row;
  assert.equal(ingress.filter(e=>e.idempotencyKey.startsWith(id + "-copy-")).length,3);
  assert.equal(row.status, "retired");
  assert.equal(log.at(-1).text, phrases[row.choice] + ".");
  assert.equal(log.filter(x => x.key === "folder").length, 1);
  const main = only(id,"retirement","COMPLETED");
  only(id,"verify-employment","COMPLETED");
  assert.equal(main.id, log.at(-1).runId);
  for (const op of ["RUN","INVOKE","WAIT_FOR_EVENT","SLEEP"])
    assert.ok(main.spans.some(s => s.stepOp === op && s.status === "COMPLETED"), op);
  assert.equal(main.metadata.find(m=>m.kind === "inngest.experiment").values.variant, log.at(-1).variant);
  assert.equal(main.metadata.find(m=>m.kind === "inngest.score.fits-one-line").values.value, log.at(-1).note.length <= 36);
  only(id,"overtime","CANCELLED");
  const reviewers = matching(id,"review");
  assert.equal(reviewers.length, 3);
  assert.ok(reviewers.every(t=> t.status === "COMPLETED"));
  assert.deepEqual(reviewers.map(r=>r.packets[0].priority).sort(),panel.map(d=>d.priority).sort());
  const bundles = matching(id,"bundle-ballots");
  assert.ok(bundles.every(b => b.batch && b.ids.every(i => i === id)));
  assert.deepEqual(bundles.flatMap(b => b.packets.map(p=>p.desk)).sort(), ["breath","tail","word"]);
}
only(c.id,"retirement","CANCELLED");
assert.equal((await read(c.id)).status, "withdrawn");
const bad = only(invalid,"retirement","FAILED");
assert.equal(bad.spans.filter(s => s.name === "one-folder").length,1);
assert.equal(bad.spans.find(s=>s.name === "one-folder").attempts,0);
assert.equal(matching(invalid,"review").length,0);
console.log("Live engine checks passed · two isolated retirements, one withdrawal, one non-retriable mark.");
