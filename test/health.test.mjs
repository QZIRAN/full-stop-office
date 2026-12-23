import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Ledger } from "../office.mjs";
import { createOffice } from "../flows.mjs";
import { buildServer } from "../server.mjs";

async function probe({ cloud=true, fault="", code=503 }) {
  const book = new Ledger();
  const pin = book.storeId;
  if (fault === "blank") book.storeId = "";
  if (fault === "nil") book.storeId = "00000000-0000-0000-0000-000000000000";
  let reads = 0;
  if (fault !== "memory") book.atomic = async fn => {
    const value = fn(book);
    if (typeof value !== "string") return value; // startup recovery
    reads++;
    if (fault === "commit") throw Error("Commit failed");
    if (fault === "other") return randomUUID();
    return value;
  };
  const server = buildServer({ book, ...createOffice(book,cloud), cloud, origin:"https://check.invalid" });
  server.listen(0, "127.0.0.1");
  await once(server,"listening");
  try {
    await server.recovery;
    const {get} = await import("node:http");
    const reply = await new Promise((resolve,reject) => {
      const req=get({hostname:"127.0.0.1",port:server.address().port,agent:false,
        headers:{Host:"check.invalid"},path:"/health"}, r => {
          const parts=[];
          r.on("error",reject);
          r.on("data",b=>parts.push(b));
          r.on("end",()=>resolve({code:r.statusCode,ids:r.headersDistinct["x-office-store"],
            body:JSON.parse(Buffer.concat(parts).toString())}));
        });
      req.on("error",reject);
      req.setTimeout(4000,()=>req.destroy(Error("local timeout")));
    });
    assert.equal(reply.code,code);
    assert.deepEqual(reply.ids,code===200 && cloud ? [pin] : undefined);
    assert.equal(reads,fault==="memory"?0:1);
    if (code===503) assert.deepEqual(reply.body,{ok:false});
    else {
      assert.deepEqual(Object.keys(reply.body),["ok","mode","backend"]);
      assert.equal(reply.body.ok,true);
      assert.equal(reply.body.mode,cloud?"cloud":"local");
      assert.match(reply.body.backend,/^[0-9a-f]{64}$/);
    }
  } finally {
    server.close();
    await once(server,"close");
    book.db.close();
  }
}
for (const fault of ["memory","blank","nil","other","commit"])
  test("cloud health with "+fault,()=>probe({fault}));
test("cloud response after commit",()=>probe({code:200}));
test("local persistent failure",()=>probe({cloud:false,fault:"commit"}));
for(const fault of ["memory","ok"])
  test("local health "+fault,()=>probe({cloud:false,fault,code:200}));
