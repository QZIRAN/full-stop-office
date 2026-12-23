import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import { Ledger } from "../office.mjs";
import { createOffice } from "../flows.mjs";
import { buildServer } from "../server.mjs";

test("Forwarded callback bodies retain the SDK signature check and size cap", async t => {
  const prior = process.env.INNGEST_SIGNING_KEY;
  process.env.INNGEST_SIGNING_KEY = "signkey-test-" + randomBytes(32).toString("hex");
  t.after(() => {
    if (prior === undefined) delete process.env.INNGEST_SIGNING_KEY;
    else process.env.INNGEST_SIGNING_KEY = prior;
  });
  const book = new Ledger();
  const server = buildServer({ book, ...createOffice(book, true), cloud: true, origin: "https://check.invalid" });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  async function post(size, chunked, extra = {}) {
    const body = Buffer.from('"☕' + "a".repeat(size - 5) + '"');
    assert.equal(body.length, size);
    return new Promise((resolve, reject) => {
      const headers = { host: "check.invalid", "content-type": "application/json", ...extra };
      if (chunked) headers["transfer-encoding"] = "chunked";
      else headers["content-length"] = String(size);
      const req = request({ host: "127.0.0.1", port: server.address().port, agent: false,
        method: "POST", path: "/api/inngest", headers }, res => {
        res.resume();
        res.once("end", () => resolve(res.statusCode));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.write(body.subarray(0, 2));
      req.write(body.subarray(2, 71));
      req.end(body.subarray(71));
    });
  }
  try {
    await server.recovery;
    for (const chunked of [false, true]) {
      assert.equal(await post(12, chunked), 401);
      assert.equal(await post(262144, chunked), 401);
      assert.equal(await post(262145, chunked), 413);
      assert.equal(await post(12, chunked, { origin: "https://check.invalid" }), 403);
      assert.equal(await post(12, chunked, { host: "other.invalid" }), 421);
    }
  } finally {
    server.close();
    await once(server, "close");
  }
});
