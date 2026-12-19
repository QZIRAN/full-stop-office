import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "inngest/node";
import { Ledger, isChoice, validID } from "./office.mjs";
import { createOffice, copies, names } from "./flows.mjs";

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
        if (Number(headers["content-length"]) > 262144 || headers["transfer-encoding"]) return json(413, {});
        return await handler(req, res);
      }
      if (method === "GET" && path === "/health") return json(200, { ok: true, mode: cloud ? "cloud" : "local" });
      if (method === "GET" && assets.has(path)) {
        const [file, mime] = assets.get(path);
        const bytes = readFileSync(new URL(file, import.meta.url));
        const body = path === "/" ? bytes.toString().replace("<!-- POST -->",
          readFileSync(new URL("public/post.svg", import.meta.url), "utf8")) : bytes;
        res.writeHead(200, { "content-type": mime });
        return res.end(body);
      }
      book.prune();
      if (method === "POST" && path === "/api/cases") {
        if (headers["content-type"] !== "application/json") return json(415, {});
        if (!(Number(headers["content-length"]) <= 64)) return json(413, {});
        let input;
        try {
          let raw = "";
          for await (const part of req) raw += part.toString();
          input = JSON.parse(raw);
        } catch { return json(400, {}); }
        if (!isChoice(input?.choice) || Object.keys(input).length !== 1) return json(422, {});
        const id = book.open(input.choice);
        if (!id) return json(429, { message: "All desks are busy or today’s quota is full. Try later." });
        try {
          await client.send(copies(id, input.choice));
        } catch {
          book.write(id, "failed", "Couldn’t reach Inngest. Please try again.");
          return json(503, { message: "The office is offline. Try again soon." });
        }
        return json(202, book.read(id));
      }
      if (path === "/api/case") {
        const id = headers["x-case"];
        if (!validID(id) || !book.read(id)) return json(404, {});
        if (method === "DELETE") {
          const changed = book.write(id, "withdrawn", "Application withdrawn. The comma keeps its tail.");
          if (changed) {
            try {
              await client.send({ name: names.recall, id: id + "-withdraw", data: { id } });
            } catch { return json(503, { message: "Withdrawn locally. Cancellation signal unconfirmed." }); }
          }
        } else if (method !== "GET") return json(405, {});
        return json(200, book.read(id));
      }
      return json(404, {});
    } catch {
      if (!res.headersSent) json(500, { message: "The filing cabinet jammed." });
      else res.end();
    }
  });
  server.maxConnections = 64;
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
  const book = new Ledger("office.sqlite");
  setInterval(() => book.prune(), 60_000).unref();
  const office = createOffice(book, cloud);
  const app = buildServer({ book, origin, ...office, cloud });
  app.listen(port, cloud ? "0.0.0.0" : "127.0.0.1", () => console.log(origin));
}
