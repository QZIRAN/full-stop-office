import http from "node:http";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "inngest/node";
import { Ledger, isChoice, validID, processingLimit, recallLimit } from "./office.mjs";
import { createOffice, copies, names } from "./flows.mjs";

// Identify the backend independently of the served browser assets.
const sources = ["server.mjs", "office.mjs", "flows.mjs", "durable.mjs", "database.mjs"];
const fingerprint = bytes => createHash("sha256").update(bytes).digest("hex");
const backend = fingerprint(sources.map(path => fingerprint(readFileSync(new URL(path, import.meta.url)))).join(""));

const assets = new Map([
  ["/", ["public/index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["public/style.css", "text/css"]],
  ["/app.js", ["public/app.js", "text/javascript"]],
  ["/postcard.js", ["public/postcard.js", "text/javascript"]],
  ["/seal.svg", ["public/seal.svg", "image/svg+xml"]],
  ["/serif.woff2", ["node_modules/@fontsource-variable/fraunces/files/fraunces-latin-wght-normal.woff2", "font/woff2"]],
  ["/italic.woff2", ["node_modules/@fontsource-variable/fraunces/files/fraunces-latin-wght-italic.woff2", "font/woff2"]],
  ["/sans.woff2", ["node_modules/@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2", "font/woff2"]],
  ["/mono.woff2", ["node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2", "font/woff2"]]
]);

export function buildServer({ book, origin, client, functions, cloud = false }) {
  const handler = serve({ client, functions, serveOrigin: origin, servePath: "/api/inngest" });
  const host = new URL(origin).host;
  const atomic = fn => book.atomic ? book.atomic(fn) : fn(book);
  const sending = new Set();
  async function dispatch(id, choice) {
    sending.add(id);
    try {
      // Keep the original intent on disk until the send settles or the case advances.
      await client.send(copies(id, choice));
    } catch {
      // A late transport error cannot undo an observed workflow checkpoint.
      return await atomic(book => {
        const now = Date.now();
        const row = book.read(id, now);
        if (row?.status === "retired") return true;
        if (row?.status === "pending") {
          if (row.log.some(item => item.key === "folder" && item.at >= row.created &&
              item.at <= now && item.at - row.created < processingLimit)) return true;
          book.write(id, "failed", "Couldn’t reach Inngest. Please try again.", {}, now);
        }
        return false;
      });
    } finally {
      sending.delete(id);
      await book.forgetDispatch(id);
    }
    return true;
  }
  const recalls = new Map(), retries = new Map();
  let closed = false;
  function recall(id) {
    if (recalls.has(id)) return recalls.get(id);
    // A repeat DELETE can bring a scheduled attempt forward, never add an attempt.
    clearTimeout(retries.get(id));
    retries.delete(id);
    const task = Promise.resolve().then(async () => {
      if (closed) return false;
      const attempt = await book.claimRecall(id);
      if (attempt === null) return true;
      if (!attempt) return false;
      try {
        await client.send({ name: names.recall, id: id + "-withdraw", data: { id } });
      } catch {
        if (!closed && attempt < recallLimit) {
          const timer = setTimeout(() => {
            retries.delete(id);
            recall(id).catch(() => console.error("Office cancellation retry failed."));
          }, 750 * attempt).unref();
          retries.set(id, timer);
        }
        return false;
      }
      await book.confirmRecall(id);
      return true;
    }).finally(() => recalls.delete(id));
    recalls.set(id, task);
    return task;
  }
  async function recover() {
    const list = ledger => [ledger.pendingDispatches(), ledger.pendingRecalls()];
    const [waiting, cancelling] = book.atomic ? await book.atomic(list) : list(book);
    const attempts = waiting.map(async ({ case_id: id }) => {
      if (sending.has(id)) return;
      const choice = book.atomic ? await book.claimRecovery(id) : book.claimRecovery(id);
      if (choice) await dispatch(id, choice);
    });
    for (const { case_id } of cancelling) attempts.push(recall(case_id));
    await Promise.all(attempts);
  }
  const server = http.createServer({ requestTimeout: 12000, headersTimeout: 7000 }, async (req, res) => {
    const { method, headers } = req;
    const path = req.url.split("?")[0];
    const json = (status, data) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("content-security-policy",
      "default-src 'self'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    try {
      // The Dev Server normalizes 127.0.0.1 to localhost for its callbacks.
      if (headers.host !== host && !(!cloud && headers.host === "localhost:18332" && path === "/api/inngest"))
        return json(421, {});
      if (headers.origin && headers.origin !== origin) return json(403, {});
      if (path === "/api/inngest") {
        if (headers["sec-fetch-site"] || headers.origin) return json(403, {});
        if (!["GET", "PUT", "POST"].includes(method)) return json(405, {});
        const limit = 256 * 1024;
        if (Number(headers["content-length"]) > limit) return json(413, {});
        const encoding = headers["transfer-encoding"];
        if (!encoding) return await handler(req, res);
        if (encoding.toLowerCase() !== "chunked") return json(413, {});

        // Node decodes HTTP framing. Keep raw payload bytes and the SDK's
        // signature checks intact even when a relay omits Content-Length.
        const chunks = [];
        let size = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > limit) {
            req.resume();
            res.setHeader("connection", "close");
            return json(413, {});
          }
          chunks.push(chunk);
        }
        if (!req.complete) return json(400, {});
        const replay = Readable.from([Buffer.concat(chunks, size)], { objectMode: false });
        Object.assign(replay, { method, url: req.url, headers, socket: req.socket });
        return await handler(replay, res);
      }
      if (method === "GET" && path === "/health") {
        let store;
        try {
          if (book.atomic) store = await book.atomic(local => local.storeId);
          if (cloud) {
            // Reuse the page's public ledger identity only after a successful commit.
            if (!validID(store) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(store)
                || store !== book.storeId) return json(503, { ok: false });
            res.setHeader("X-Office-Store", store);
          }
        } catch { return json(503, { ok: false }); }
        return json(200, { ok: true, mode: cloud ? "cloud" : "local", backend });
      }
      if (method === "GET" && assets.has(path)) {
        const [file, mime] = assets.get(path);
        const bytes = readFileSync(new URL(file, import.meta.url));
        const body = path === "/" ? bytes.toString().replace("<body>", '<body data-store="' + book.storeId + '">').replace("<!-- POST -->",
          readFileSync(new URL("public/post.svg", import.meta.url), "utf8")) : bytes;
        res.writeHead(200, { "content-type": mime });
        return res.end(body);
      }
      const key = headers["idempotency-key"];
      if (path === "/api/cases" && key !== undefined) {
        // New tabs bind the intent to the database that served the page.
        // Keep legacy UUID-only keys for existing clients and read-only recovery.
        const parts = typeof key === "string" ? key.split(".") : [];
        if (!parts.length || parts.length > 2 || !parts.every(part =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(part)))
          return json(400, {});
        if (parts.length === 2 && parts[0] !== book.storeId)
          return json(412, { store: book.storeId, message: "The office cannot verify the original filing." });
        // Reloads can look up an uncertain filing but can never create one.
        if (method === "GET") {
          const choice = headers["x-choice"];
          if (!isChoice(choice)) return json(422, {});
          const { status, row } = await book.reserve(choice, key, true);
          return json(status, row || {});
        }
      }
      if (method === "POST" && path === "/api/cases") {
        if (headers["content-type"] !== "application/json") return json(415, {});
        const limit = 64;
        const encoding = headers["transfer-encoding"];
        if (encoding ? encoding.toLowerCase() !== "chunked" : !(Number(headers["content-length"]) <= limit))
          return json(413, {});
        let input;
        try {
          const parts = [];
          let size = 0;
          for await (const part of req.iterator({ destroyOnReturn:false })) {
            size += part.length;
            if (size > limit) {
              req.resume();
              res.setHeader("connection","close");
              return json(413, {});
            }
            parts.push(part);
          }
          if (!req.complete) return json(400, {});
          input = JSON.parse(Buffer.concat(parts,size).toString("utf8"));
        } catch { return json(400, {}); }
        if (!isChoice(input?.choice) || Object.keys(input).length !== 1) return json(422, {});
        const { id, status, row, retryAfter, minuteFull, dayFull } = await book.reserve(input.choice, key);
        if (status === 429) {
          const limits = [minuteFull && "6 per minute", dayFull && "40 per 24 hours"].filter(Boolean).join(" and ");
          const wait = [Math.floor(retryAfter / 3600), Math.floor(retryAfter / 60) % 60, retryAfter % 60]
            .map((value, i) => value ? value + "hms"[i] : "").filter(Boolean).join(" ");
          res.setHeader("Retry-After", String(retryAfter));
          return json(429, { message: `No new application filed. Rolling limit reached (${limits}). Try again in ${wait} or later.` });
        }
        if (!id) return json(status, row || {});
        if (!await dispatch(id, input.choice))
          return json(503, { message: "The office is offline. Try again soon." });
        const filed = await atomic(book => { book.prune(); return book.read(id); });
        return filed ? json(202, filed) : json(410, {});
      }
      if (path === "/api/case") {
        const id = headers["x-case"];
        if (!validID(id)) return json(404, {});
        const current = await atomic(book => {
          book.prune();
          const row = book.read(id);
          if (!row || method !== "DELETE") return row;
          book.withdraw(id);
          return book.read(id);
        });
        if (!current) return json(404, {});
        if (method === "DELETE") {
          if (!await recall(id))
            return json(503, { message: "Withdrawn locally. Cancellation signal unconfirmed." });
        } else if (method !== "GET") return json(405, {});
        return json(200, current);
      }
      return json(404, {});
    } catch {
      if (!res.headersSent) json(500, { message: "The filing cabinet jammed." });
      else res.end();
    }
  });
  server.maxConnections = 64;
  server.once("close", () => {
    closed = true;
    for (const timer of retries.values()) clearTimeout(timer);
    retries.clear();
  });
  server.once("listening", () => {
    server.recovery = recover();
    server.recovery.catch(() => console.error("Office dispatch recovery could not finish."));
  });
  return server;
}

export function settings(env) {
  if (env.OFFICE_MODE !== "cloud")
    return { cloud:false, port:18332, origin:"http://127.0.0.1:18332" };
  const origin = env.PUBLIC_ORIGIN || env.RENDER_EXTERNAL_URL;
  const port = Number(env.PORT);
  if (!/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin) ||
    !env.INNGEST_EVENT_KEY || !env.INNGEST_SIGNING_KEY ||
    env.INNGEST_DEV || env.INNGEST_BASE_URL || env.INNGEST_API_BASE_URL || env.INNGEST_EVENT_API_BASE_URL ||
    !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Cloud configuration incomplete.");
  return { cloud:true, port, origin };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {cloud,port,origin} = settings(process.env);
  const { boot } = await import("./database.mjs");
  const book = await boot(process.env, cloud).catch(() => {
    throw new Error("Persistent office unavailable. Check database and store identity.");
  });
  setInterval(() => Promise.resolve().then(() => book.prune())
    .catch(() => console.error("Office cleanup unavailable.")), 60_000).unref();
  const office = createOffice(book, cloud);
  const app = buildServer({ book, origin, ...office, cloud });
  app.listen(port, cloud ? "0.0.0.0" : "127.0.0.1", () => console.log(origin));
}
