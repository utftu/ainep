import { afterEach, expect, test } from "bun:test";
import type { Server } from "bun";
import { connect, createServer, type Server as NetServer } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { gzipSync } from "node:zlib";

import { certificate, key } from "./fixture.ts";
import { type Gateway, type GatewayOptions, startGateway } from "./gateway.ts";

const token = "fixture-combined-gateway-token-00000000000000";
const oauth = "fixture-combined-upstream-token-0000000000000";
const body = '{"model":"fixture","messages":[],"max_tokens":1}';
const gateways: Gateway[] = [];
const servers: Server<any>[] = [];
const sockets: TLSSocket[] = [];

function startMock(handler: (req: Request) => Response | Promise<Response>): Server<undefined> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return server;
}

async function start(upstream: Server<any>, options: Partial<GatewayOptions> = {}): Promise<Gateway> {
  const gateway = await startGateway({
    gatewayToken: token, port: 0, tls: { cert: certificate, key },
    upstreamOrigins: { claude: upstream.url.origin, chatgpt: upstream.url.origin },
    chatGptAccessToken: async () => oauth, ...options,
  });
  gateways.push(gateway);
  return gateway;
}

async function send(gateway: Gateway, options: { body?: string | Uint8Array<ArrayBuffer>; signal?: AbortSignal; headers?: Record<string, string> } = {}): Promise<Response> {
  return await fetch(new URL("/claude/v1/messages", gateway.url), {
    method: "POST", body: options.body ?? body,
    headers: { "content-type": "application/json", "x-gateway-token": token, authorization: `Bearer ${oauth}`, ...options.headers },
    tls: { ca: certificate }, signal: options.signal ?? AbortSignal.timeout(3000),
  });
}

async function openSocket(gateway: Gateway): Promise<TLSSocket> {
  return await new Promise((resolve, reject) => {
    const socket = connectTls({ host: "127.0.0.1", port: Number(gateway.url.port), servername: "localhost", ca: certificate }, () => resolve(socket));
    sockets.push(socket);
    socket.once("error", reject);
    socket.setTimeout(3000, () => socket.destroy(new Error("Fixture timed out")));
  });
}

async function exchange(gateway: Gateway, request: string, payload?: string): Promise<string> {
  const socket = await openSocket(gateway);
  return await new Promise((resolve, reject) => {
    let output = "";
    let sent = false;
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      output += chunk.toString();
      if (!output.includes("\r\n\r\n")) {
        return;
      }
      if (payload === undefined || !output.startsWith("HTTP/1.1 200")) {
        socket.destroy();
        resolve(output);
      } else if (!sent) {
        sent = true;
        socket.write(payload);
      } else if (output.endsWith(payload)) {
        socket.destroy();
        resolve(output);
      }
    });
    socket.write(request);
  });
}

function connectRequest(target: string, authorized = true): string {
  return `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${authorized ? `Proxy-Authorization: Basic ${Buffer.from(`ainep:${token}`).toString("base64")}\r\n` : ""}\r\n`;
}

async function startEcho(): Promise<{ server: NetServer; port: number; received: () => string }> {
  let received = "";
  const server = createServer((socket) => socket.on("data", (chunk) => { received += chunk.toString(); socket.write(chunk); }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as { port: number }).port, received: () => received };
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.destroy();
  }
  for (const gateway of gateways.splice(0)) {
    await gateway.close();
  }
  for (const server of servers.splice(0)) {
    await server.stop(true);
  }
});

test("one verified TLS endpoint serves API, health and authenticated CONNECT tunnels", async () => {
  const echo = await startEcho();
  try {
    let calls = 0;
    const gateway = await start(startMock(() => Response.json({ fixture: true })), {
      openConnection: (hostname, port) => {
        calls++;
        expect(hostname).toBe("claude.ai");
        expect(port).toBe(443);
        return connect(echo.port, "127.0.0.1");
      },
    });
    const api = await send(gateway);
    expect(api.status).toBe(200);
    expect(api.headers.get("connection")).toBe("close");
    expect(await api.json()).toEqual({ fixture: true });
    const ping = await fetch(new URL("/ping", gateway.url), { tls: { ca: certificate } });
    expect(await ping.text()).toBe("pong");
    const tunneled = await exchange(gateway, connectRequest("claude.ai:443"), "SYNTHETIC_TUNNEL_BYTES");
    expect(tunneled).toStartWith("HTTP/1.1 200");
    expect(echo.received()).toBe("SYNTHETIC_TUNNEL_BYTES");
    expect(await exchange(gateway, connectRequest("claude.ai:443", false))).toStartWith("HTTP/1.1 407");
    expect(await exchange(gateway, connectRequest("api.anthropic.com:443"))).toStartWith("HTTP/1.1 403");
    expect(calls).toBe(1);
  } finally {
    await new Promise<void>((resolve) => echo.server.close(() => resolve()));
  }
});

test("the shared adapter preserves decoded JSON bytes and filters credentials and client headers", async () => {
  let received: { body: string; headers: Headers } | undefined;
  const gateway = await start(startMock(async (req) => {
    received = { body: await req.text(), headers: req.headers };
    return Response.json({ fixture: true }, { headers: { "set-cookie": "synthetic" } });
  }));
  const original = `  ${body}\n`;
  const response = await send(gateway, { body: gzipSync(original), headers: { "content-encoding": "gzip", cookie: "synthetic-private", "proxy-authorization": "synthetic-private" } });
  expect(response.status).toBe(200);
  await response.text();
  expect(received!.body).toBe(original);
  expect(received!.headers.get("authorization")).toBe(`Bearer ${oauth}`);
  for (const name of ["x-gateway-token", "cookie", "proxy-authorization"]) {
    expect(received!.headers.has(name)).toBe(false);
  }
  expect(response.headers.has("set-cookie")).toBe(false);
  const duplicate = await exchange(gateway, `POST /claude/v1/messages HTTP/1.1\r\nHost: localhost\r\nx-gateway-token: ${token}\r\nx-gateway-token: ambiguous-invalid-value\r\nAuthorization: Bearer ${oauth}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  expect(duplicate).toStartWith("HTTP/1.1 401");
});

test("cancelling shared-listener SSE aborts upstream and releases the API slot", async () => {
  const disconnected = Promise.withResolvers<void>();
  const gateway = await start(startMock((req) => {
    if (req.method === "GET") {
      return Response.json({ models: [] });
    }
    return new Response(new ReadableStream({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
        req.signal.addEventListener("abort", () => { controller.close(); disconnected.resolve(); }, { once: true });
      },
    }), { headers: { "content-type": "text/event-stream" } });
  }), { maxInFlight: 1 });
  const cancellation = new AbortController();
  const response = await send(gateway, { signal: cancellation.signal });
  expect(response.status).toBe(200);
  expect((await response.body!.getReader().read()).done).toBe(false);
  const rejected = await send(gateway);
  expect(rejected.status).toBe(429);
  await rejected.text();
  cancellation.abort();
  await disconnected.promise;
  const deadline = AbortSignal.timeout(2000);
  while (!deadline.aborted) {
    const catalog = await fetch(new URL("/chatgpt/v1/models", gateway.url), {
      headers: { authorization: `Bearer ${token}` }, tls: { ca: certificate },
    });
    await catalog.text();
    if (catalog.status === 200) {
      return;
    }
    expect(catalog.status).toBe(429);
    await Bun.sleep(5);
  }
  throw new Error("Cancelled API slot was not released");
});

test("an incomplete upload gets 504 over the shared TLS listener without destroying the response socket", async () => {
  let calls = 0;
  const gateway = await start(startMock(() => { calls++; return Response.json({}); }), { requestTimeoutMs: 100 });
  const socket = await openSocket(gateway);
  const output = await new Promise<string>((resolve, reject) => {
    let result = "";
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      result += chunk.toString();
      if (result.includes("upstream_timeout")) {
        socket.destroy();
        resolve(result);
      }
    });
    socket.once("close", () => resolve(result));
    socket.write(`POST /claude/v1/messages HTTP/1.1\r\nHost: localhost\r\nx-gateway-token: ${token}\r\nAuthorization: Bearer ${oauth}\r\nContent-Type: application/json\r\nContent-Length: 100000\r\n\r\n{`);
  });
  expect(output).toStartWith("HTTP/1.1 504");
  expect(output).toContain("upstream_timeout");
  expect(calls).toBe(0);
});

test("shared shutdown drains API and CONNECT together and exposes not-ready on the same address", async () => {
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  const echo = await startEcho();
  try {
    const gateway = await start(startMock(() => new Response(new ReadableStream({
      start(controller): void {
        output = controller;
        controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
      },
    }), { headers: { "content-type": "text/event-stream" } })), {
      shutdownGraceMs: 1000, openConnection: () => connect(echo.port, "127.0.0.1"),
    });
    const response = await send(gateway);
    const reader = response.body!.getReader();
    await reader.read();
    const stopped = gateway.shutdown();
    expect(gateway.shutdown()).toBe(stopped);
    const ready = await fetch(new URL("/ready", gateway.url), { tls: { ca: certificate } });
    expect(ready.status).toBe(503);
    expect(await ready.json()).toEqual(["shutdown"]);
    expect(await exchange(gateway, connectRequest("claude.ai:443"))).toStartWith("HTTP/1.1 503");
    const rejected = await send(gateway);
    expect(rejected.status).toBe(503);
    await rejected.text();
    const last = `data: ${"x".repeat(131072)}\n\n`;
    output!.enqueue(new TextEncoder().encode(last));
    output!.close();
    let received = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      received += new TextDecoder().decode(chunk.value);
    }
    expect(received).toBe(last);
    await stopped;
  } finally {
    await new Promise<void>((resolve) => echo.server.close(() => resolve()));
  }
});

test("the shared listener rejects non-loopback plaintext and an untrusted TLS client connection", async () => {
  await expect(startGateway({ gatewayToken: token, hostname: "0.0.0.0", port: 0 })).rejects.toThrow("TLS");
  const gateway = await start(startMock(() => Response.json({})));
  await expect(fetch(new URL("/ping", gateway.url))).rejects.toThrow();
});

test("shared shutdown closes an existing CONNECT tunnel after the grace period", async () => {
  const echo = await startEcho();
  const gateway = await start(startMock(() => Response.json({})), {
    shutdownGraceMs: 100, openConnection: () => connect(echo.port, "127.0.0.1"),
  });
  const socket = await openSocket(gateway);
  try {
    const connected = new Promise<string>((resolve) => socket.once("data", (chunk) => resolve(chunk.toString())));
    socket.write(connectRequest("claude.ai:443"));
    expect(await connected).toStartWith("HTTP/1.1 200");
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await gateway.shutdown();
    await closed;
  } finally {
    socket.destroy();
    await new Promise<void>((resolve) => echo.server.close(() => resolve()));
  }
});
