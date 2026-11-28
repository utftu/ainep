import { afterEach, expect, test } from "bun:test";
import type { Server } from "bun";
import { connect, type Socket } from "node:net";

import { type ProxyOptions, type ProxyServer, startProxy } from "./proxy.ts";

const gatewayToken = "fixture-limit-gateway-token-0000000000000000";
const accessToken = "fixture-limit-upstream-token-000000000000000";
const claudeBody = '{"model":"fixture","messages":[],"max_tokens":1}';
const chatGptBody = '{"model":"fixture","input":[{"role":"user","content":"fixture"}],"stream":true,"store":false}';
const servers: Server<any>[] = [];
const sockets: Socket[] = [];

function startMock(handler: (req: Request) => Response | Promise<Response>): Server<undefined> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return server;
}

function startGateway(upstream: Server<any>, options: Partial<ProxyOptions> = {}): ProxyServer {
  const server = startProxy({
    gatewayToken, port: 0, upstreamOrigins: { claude: upstream.url.origin, chatgpt: upstream.url.origin },
    chatGptAccessToken: async () => accessToken, ...options,
  });
  servers.push(server);
  return server;
}

async function send({ server, provider = "claude", signal }: { server: Server<any>; provider?: string; signal?: AbortSignal }): Promise<Response> {
  return await fetch(new URL(provider === "claude" ? "/claude/v1/messages" : "/chatgpt/v1/responses", server.url), {
    method: "POST",
    headers: provider === "claude"
      ? { "content-type": "application/json", "x-gateway-token": gatewayToken, authorization: `Bearer ${accessToken}` }
      : { "content-type": "application/json", authorization: `Bearer ${gatewayToken}` },
    body: provider === "claude" ? claudeBody : chatGptBody,
    signal: signal ?? AbortSignal.timeout(5000),
  });
}

async function models(server: Server<any>): Promise<Response> {
  return await fetch(new URL("/chatgpt/v1/models", server.url), {
    headers: { authorization: `Bearer ${gatewayToken}` }, signal: AbortSignal.timeout(5000),
  });
}

async function waitForSlot(server: Server<any>): Promise<void> {
  const deadline = AbortSignal.timeout(3000);
  while (!deadline.aborted) {
    const response = await models(server);
    await response.text();
    if (response.status === 200) {
      return;
    }
    expect(response.status).toBe(429);
    await Bun.sleep(5);
  }
  throw new Error("API slot was not released");
}

async function openUpload(server: Server<any>): Promise<{ socket: Socket; received: Promise<string> }> {
  const ready = Promise.withResolvers<void>();
  const received = Promise.withResolvers<string>();
  let output = "";
  const socket = connect(server.port!, "127.0.0.1", () => {
    socket.write(`POST /claude/v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100000\r\nx-gateway-token: ${gatewayToken}\r\nAuthorization: Bearer ${accessToken}\r\nConnection: close\r\n\r\n{`, () => ready.resolve());
  });
  sockets.push(socket);
  socket.setTimeout(3000, () => socket.destroy(new Error("Fixture upload timed out")));
  socket.on("error", (error) => { ready.reject(error); received.reject(error); });
  socket.on("data", (chunk) => { output += chunk.toString(); });
  socket.on("close", () => received.resolve(output));
  await ready.promise;
  return { socket, received: received.promise };
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.destroy();
  }
  for (const server of servers.splice(0)) {
    await server.stop(true);
  }
});

test("the default 16 slots are shared across providers and stay occupied throughout SSE", async () => {
  let oauth = 0;
  let inference = 0;
  const upstream = startMock((req) => {
    if (new URL(req.url).pathname === "/v1/models") {
      return Response.json({ models: [] });
    }
    inference++;
    return new Response(new ReadableStream({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
        req.signal.addEventListener("abort", () => controller.close(), { once: true });
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const gateway = startGateway(upstream, { chatGptAccessToken: async () => { oauth++; return accessToken; } });
  const cancellations = Array.from({ length: 16 }, () => new AbortController());
  const responses = await Promise.all(cancellations.map((controller, i) => send({ server: gateway, provider: i === 15 ? "chatgpt" : "claude", signal: controller.signal })));
  for (const response of responses) {
    expect(response.status).toBe(200);
  }
  for (const provider of ["claude", "chatgpt"]) {
    const rejected = await send({ server: gateway, provider });
    expect(rejected.status).toBe(429);
    expect(rejected.headers.get("retry-after")).toBe("1");
    expect((await rejected.json()).error.code).toBe("gateway_busy");
  }
  expect(inference).toBe(16);
  expect(oauth).toBe(1);
  const ping = await fetch(new URL("/ping", gateway.url));
  expect(await ping.text()).toBe("pong");
  const ready = await fetch(new URL("/ready", gateway.url));
  expect(await ready.json()).toEqual([]);
  const unauthorized = await fetch(new URL("/chatgpt/v1/models", gateway.url));
  expect(unauthorized.status).toBe(401);
  await unauthorized.body?.cancel();
  const unknown = await fetch(new URL("/unknown", gateway.url), { headers: { authorization: `Bearer ${gatewayToken}` } });
  expect(unknown.status).toBe(404);
  await unknown.body?.cancel();
  cancellations[0]!.abort();
  await waitForSlot(gateway);
  for (const controller of cancellations.slice(1)) {
    controller.abort();
  }
});

test("the upload deadline returns 504 and frees the slot without calling OAuth or inference", async () => {
  let calls = 0;
  const gateway = startGateway(startMock(() => { calls++; return Response.json({ models: [] }); }), {
    maxInFlight: 1, requestTimeoutMs: 250, chatGptAccessToken: async () => { calls++; return accessToken; },
  });
  const upload = await openUpload(gateway);
  const ping = await fetch(new URL("/ping", gateway.url));
  await ping.text();
  const rejected = await models(gateway);
  expect(rejected.status).toBe(429);
  await rejected.text();
  const output = await upload.received;
  expect(output).toContain("504");
  expect(output).toContain("upstream_timeout");
  expect(calls).toBe(0);
  await waitForSlot(gateway);
});

test("disconnecting an incomplete upload releases its slot before provider preparation", async () => {
  let oauth = 0;
  const gateway = startGateway(startMock(() => Response.json({ models: [] })), {
    maxInFlight: 1, chatGptAccessToken: async () => { oauth++; return accessToken; },
  });
  const upload = await openUpload(gateway);
  const ping = await fetch(new URL("/ping", gateway.url));
  await ping.text();
  const rejected = await models(gateway);
  expect(rejected.status).toBe(429);
  await rejected.text();
  upload.socket.destroy();
  await upload.received;
  expect(oauth).toBe(0);
  await waitForSlot(gateway);
});

test("timeout keeps a slot until OAuth cancellation cleanup has completed", async () => {
  const entered = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  let calls = 0;
  const gateway = startGateway(startMock(() => Response.json({ models: [] })), {
    maxInFlight: 1, requestTimeoutMs: 100,
    chatGptAccessToken: async (signal) => {
      calls++;
      if (calls > 1) {
        return accessToken;
      }
      entered.resolve();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      cancelled.resolve();
      await cleanup.promise;
      throw new Error("Synthetic OAuth cancelled");
    },
  });
  const pending = models(gateway);
  await entered.promise;
  await cancelled.promise;
  try {
    const rejected = await models(gateway);
    expect(rejected.status).toBe(429);
    await rejected.text();
    expect(calls).toBe(1);
  } finally {
    cleanup.resolve();
  }
  const response = await pending;
  expect(response.status).toBe(504);
  expect((await response.json()).error.code).toBe("upstream_timeout");
  await waitForSlot(gateway);
});

test("the deadline cancels an open SSE response and frees its slot", async () => {
  const cancelled = Promise.withResolvers<void>();
  const gateway = startGateway(startMock((req) => {
    if (new URL(req.url).pathname === "/v1/models") {
      return Response.json({ models: [] });
    }
    return new Response(new ReadableStream({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
        req.signal.addEventListener("abort", () => { controller.close(); cancelled.resolve(); }, { once: true });
      },
    }), { headers: { "content-type": "text/event-stream" } });
  }), { maxInFlight: 1, requestTimeoutMs: 100 });
  const response = await send({ server: gateway });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  const rejected = await models(gateway);
  expect(rejected.status).toBe(429);
  await rejected.text();
  await cancelled.promise;
  expect((await reader.read().catch(() => ({ done: true }))).done).toBe(true);
  await waitForSlot(gateway);
});

test("validation and upstream failures do not leak API slots", async () => {
  const gateway = startGateway(startMock((req) => new URL(req.url).pathname === "/v1/models"
    ? Response.json({ models: [] }) : Response.redirect("https://example.invalid", 307)), { maxInFlight: 1 });
  const invalid = await fetch(new URL("/claude/v1/messages", gateway.url), {
    method: "POST",
    headers: { "x-gateway-token": gatewayToken, authorization: `Bearer ${accessToken}`, "content-type": "application/json" }, body: "{}",
  });
  expect(invalid.status).toBe(400);
  await invalid.text();
  await waitForSlot(gateway);
  const failed = await send({ server: gateway });
  expect(failed.status).toBe(502);
  await failed.text();
  await waitForSlot(gateway);
});

test("limit configuration rejects invalid values without opening a listener", () => {
  for (const maxInFlight of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => { servers.push(startProxy({ gatewayToken, maxInFlight, port: 0 })); }).toThrow("GATEWAY_MAX_IN_FLIGHT");
  }
  for (const requestTimeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648]) {
    expect(() => { servers.push(startProxy({ gatewayToken, requestTimeoutMs, port: 0 })); }).toThrow("GATEWAY_REQUEST_TIMEOUT_MS");
  }
});
