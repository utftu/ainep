import { connect, createServer, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";

import { type ConnectOptions, type ConnectProxy, startConnectProxy } from "../connect/connect.ts";
import { ProxyConfigurationError, type ProxyOptions, startProxy } from "../proxy/proxy.ts";

export type GatewayOptions = Omit<ProxyOptions, "tls"> & Pick<ConnectOptions, "tls" | "openConnection">;
export type Gateway = { url: URL; close: () => Promise<void>; shutdown: () => Promise<void> };

function routeConnection(client: Socket, options: { apiPort: number; connectPort: number; peers: Set<Socket>; waiting: Set<Socket> }): void {
  let prefix = Buffer.alloc(0);
  function route(chunk: Buffer): void {
    prefix = Buffer.concat([prefix, chunk]);
    const method = prefix.subarray(0, 8).toString("ascii");
    if (method.length < 8 && "CONNECT ".startsWith(method)) {
      return;
    }
    client.pause();
    client.off("data", route);
    options.waiting.delete(client);
    const port = method === "CONNECT " ? options.connectPort : options.apiPort;
    // Both destinations are private listeners created here; client bytes never select an origin.
    const remote = connect({ host: "127.0.0.1", port });
    options.peers.add(remote);
    client.once("close", () => remote.destroy());
    remote.once("error", () => client.end(() => client.destroy()));
    remote.once("close", () => {
      options.peers.delete(remote);
      client.unpipe(remote);
      client.pause();
      client.end(() => client.destroy());
    });
    remote.once("connect", () => {
      if (client.destroyed) {
        remote.destroy();
        return;
      }
      client.setTimeout(60000, () => client.destroy());
      remote.write(prefix);
      prefix = Buffer.alloc(0);
      remote.pipe(client);
      client.pipe(remote);
      client.resume();
    });
  }
  client.setTimeout(10000, () => client.destroy());
  client.on("error", () => client.destroy());
  client.on("data", route);
}

export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 8443;
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(hostname) && (!options.tls?.cert || !options.tls?.key)) {
    throw new ProxyConfigurationError("Non-loopback listeners require a TLS certificate and key");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ProxyConfigurationError("Invalid gateway port");
  }
  const listener = options.tls ? createTlsServer(options.tls, accept) : createServer(accept);
  const api = startProxy({ ...options, hostname: "127.0.0.1", port: 0, tls: undefined, closeConnections: true });
  let proxy: ConnectProxy;
  try {
    proxy = await startConnectProxy({
      gatewayToken: options.gatewayToken, hostname: "127.0.0.1", port: 0,
      shutdownGraceMs: options.shutdownGraceMs, openConnection: options.openConnection,
    });
  } catch (error) {
    await api.shutdown();
    throw error;
  }
  const clients = new Set<Socket>();
  const peers = new Set<Socket>();
  const connections = new Set<Socket>();
  const waiting = new Set<Socket>();
  function accept(client: Socket): void {
    clients.add(client);
    waiting.add(client);
    client.once("close", () => { clients.delete(client); waiting.delete(client); });
    routeConnection(client, { apiPort: api.port!, connectPort: Number(new URL(proxy.url).port), peers, waiting });
  }
  listener.on("connection", (socket) => {
    if (connections.size >= 128) {
      socket.destroy();
      return;
    }
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(60000, () => socket.destroy());
  });
  function destroyConnections(): void {
    for (const socket of [...clients, ...peers, ...connections]) {
      socket.destroy();
    }
  }
  let closing: Promise<void> | undefined;
  function closeListener(): Promise<void> {
    if (closing === undefined) {
      closing = new Promise<void>((resolve) => listener.close(() => resolve()));
    }
    return closing;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(port, hostname, () => { listener.off("error", reject); resolve(); });
    });
  } catch (error) {
    destroyConnections();
    await Promise.all([api.shutdown(), proxy.close()]);
    throw error;
  }
  const address = listener.address() as { port: number };
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  let stopping: Promise<void> | undefined;
  return {
    url: new URL(`${options.tls ? "https" : "http"}://${host}:${address.port}`),
    async close(): Promise<void> {
      destroyConnections();
      await Promise.all([closeListener(), api.shutdown(), proxy.close()]);
    },
    shutdown(): Promise<void> {
      if (stopping === undefined) {
        const timer = setTimeout(destroyConnections, options.shutdownGraceMs ?? 25000);
        stopping = (async (): Promise<void> => {
          try {
            await Promise.all([api.drain(), proxy.drain()]);
            const closed = closeListener();
            for (const client of waiting) {
              client.destroy();
            }
            await closed;
            await Promise.all([api.shutdown(), proxy.shutdown()]);
          } finally {
            clearTimeout(timer);
          }
        })();
      }
      return stopping;
    },
  };
}
