// Older tests use ephemeral listeners. Only connect to one created by this process.
import { Server, Socket } from "node:net";
const listen = Server.prototype.listen, connect = Socket.prototype.connect;
const local = new Set();
Server.prototype.listen = function(port, host, ...args) {
  if (port !== 0 || host !== "127.0.0.1") throw Error("Expected ephemeral IPv4 loopback");
  this.prependOnceListener("listening", () => {
    const p = this.address().port;
    if (p >= 18332 && p <= 18336) throw Error("Reserved port");
    local.add(p);
    this.once("close", () => local.delete(p));
  });
  return listen.call(this, port, host, ...args);
};
Socket.prototype.connect = function(...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options?.host !== "127.0.0.1" || !local.has(Number(options.port))) throw Error("Unexpected connection");
  return connect.apply(this, args);
};
