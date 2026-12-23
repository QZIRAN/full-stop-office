import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Ledger } from "../office.mjs";
import { createOffice } from "../flows.mjs";
import { buildServer } from "../server.mjs";

test("Applications survive forwarding with or without a known body length", async () => {
  const origin = "https://filing.invalid";
  const book = new Ledger();
  const office = createOffice(book,true);
  let sent = 0;
  office.client.send = async () => { sent++; };
  const server = buildServer({ book, ...office, cloud:true, origin });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const fresh = () => book.storeId + "." + randomUUID();
  const body = '{"choice":"today"}';
  const post = (chunked, key, text=body, extra={}) => new Promise((resolve,reject) => {
    const data = Buffer.from(text);
    const headers = {
      host:"filing.invalid", origin, "content-type":"application/json", "idempotency-key":key,
      ...(chunked ? {"transfer-encoding":"chunked"} : {"content-length":data.length}), ...extra
    };
    const req = request({ hostname:"127.0.0.1", port:server.address().port, agent:false,
      path:"/api/cases", method:"POST", headers }, res => {
      const chunks = [];
      res.on("error",reject);
      res.on("data",chunk => chunks.push(chunk));
      res.on("end",() => {
        try { resolve({code:res.statusCode, row:JSON.parse(Buffer.concat(chunks).toString())}); }
        catch (e) { reject(e); }
      });
    });
    req.on("error",reject);
    req.write(data.subarray(0,1));
    req.write(data.subarray(1,16));
    req.end(data.subarray(16));
  });
  try {
    await server.recovery;
    const saved = [];
    for (const chunked of [true,false]) {
      const key = fresh();
      const first = await post(chunked,key);
      assert.equal(first.code,202);
      saved.push({ key, id:first.row.id });
      const repeated = await post(chunked,key);
      assert.equal(repeated.code,200);
      assert.equal(repeated.row.id,first.row.id);
      const other = await post(!chunked,key);
      assert.equal(other.code,200);
      assert.ok(first.row.id);
      assert.equal(other.row.id,first.row.id);
      assert.equal((await post(chunked,key,'{"choice":"rest"}')).code,409);
      assert.equal((await post(chunked,fresh(),body.padEnd(64))).code,202);
      assert.equal((await post(chunked,fresh(),body.padEnd(65))).code,413);
      assert.equal((await post(chunked,fresh(),body.padEnd(63)+"雪")).code,413);
      assert.equal((await post(chunked,fresh(),"{")).code,400);
      assert.equal((await post(chunked,fresh(),'{"choice":"later"}')).code,422);
      assert.equal((await post(chunked,fresh(),body,{"content-type":"text/plain"})).code,415);
      assert.equal((await post(chunked,fresh(),body,{origin:"https://other.invalid"})).code,403);
      assert.equal((await post(chunked,randomUUID()+"."+randomUUID())).code,412);
    }
    assert.equal(sent,4);
    for (const mode of [true,false]) assert.equal((await post(mode,fresh())).code,202);
    assert.equal((await post(true,fresh())).code,429);
    for (const {key,id} of saved) {
      const retry = await post(true,key);
      assert.equal(retry.code,200);
      assert.equal(retry.row.id,id);
    }
    assert.equal(sent,6);
  } finally {
    server.close();
    await once(server,"close");
  }
});
