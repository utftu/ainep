import { afterEach, expect, test } from "bun:test";
import type { Server } from "bun";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChatGptAuthError, openChatGptStore } from "../chatgpt-auth/storage.ts";
import { startConnectProxy, type ConnectProxy } from "../connect/connect.ts";
import { startProxy } from "../proxy/proxy.ts";

const gatewayToken = "fixture-lifecycle-gateway-token-000000000000";
const accessToken = "fixture-upstream-access-token-000000000000";
const servers: Server<any>[] = [];
const proxies: ConnectProxy[] = [];
const directories: string[] = [];

function startMock(handler: (req: Request) => Response | Promise<Response>): Server<undefined> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return server;
}

async function post(origin: string | URL): Promise<Response> {
  return await fetch(new URL("/claude/v1/messages", origin), {
    method: "POST",
    headers: { "x-gateway-token": gatewayToken, authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: '{"model":"fixture","messages":[],"max_tokens":1}',
    signal: AbortSignal.timeout(3000),
  });
}

async function openTunnel(url: string): Promise<Socket> {
  return await new Promise((resolve, reject) => {
    const socket = connect(Number(new URL(url).port), "127.0.0.1");
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(`CONNECT claude.ai:443 HTTP/1.1\r\nHost: claude.ai:443\r\nProxy-Authorization: Basic ${Buffer.from(`ainep:${gatewayToken}`).toString("base64")}\r\n\r\n`);
    });
    socket.once("data", (chunk) => {
      expect(chunk.toString()).toContain("200 Connection Established");
      resolve(socket);
    });
  });
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.stop(true);
  }
  for (const proxy of proxies.splice(0)) {
    await proxy.close();
  }
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

test("API and CONNECT expose h11-x GET/HEAD probes without OAuth or upstream calls", async () => {
  let calls = 0;
  const api = startProxy({ gatewayToken, port: 0, chatGptAccessToken: async () => { calls++; throw new Error("Unexpected OAuth"); } });
  servers.push(api);
  const proxy = await startConnectProxy({ gatewayToken, port: 0, openConnection: () => { calls++; throw new Error("Unexpected dial"); } });
  proxies.push(proxy);
  for (const origin of [api.url.origin, proxy.url]) {
    for (const path of ["/ping", "/ready"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await fetch(new URL(path, origin), { method });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(path === "/ping" ? "text/plain; charset=utf-8" : "application/json;charset=utf-8");
        expect(await response.text()).toBe(method === "HEAD" ? "" : path === "/ping" ? "pong" : "[]");
      }
    }
    for (const path of ["/ping/", "/ready?private=fixture", "/healthz"]) {
      const response = await fetch(new URL(path, origin));
      expect(response.status).not.toBe(200);
      await response.body?.cancel();
    }
    const response = await fetch(new URL("/ping", origin), { method: "POST" });
    expect(response.status).not.toBe(200);
    await response.body?.cancel();
  }
  expect(calls).toBe(0);
});

test("API draining rejects new work while an existing SSE response finishes", async () => {
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  let calls = 0;
  const upstream = startMock(() => {
    calls++;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller): void {
        output = controller;
        controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const api = startProxy({ gatewayToken, port: 0, upstreamOrigins: { claude: upstream.url.origin }, shutdownGraceMs: 1000 });
  servers.push(api);
  const response = await post(api.url);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  const stopped = api.shutdown();
  expect(api.shutdown()).toBe(stopped);
  const ready = await fetch(new URL("/ready", api.url));
  expect(ready.status).toBe(503);
  expect(await ready.json()).toEqual(["shutdown"]);
  const ping = await fetch(new URL("/ping", api.url));
  expect(await ping.text()).toBe("pong");
  const refused = await post(api.url);
  expect(refused.status).toBe(503);
  expect((await refused.json()).error.code).toBe("gateway_shutdown");
  expect(calls).toBe(1);
  output!.close();
  expect((await reader.read()).done).toBe(true);
  await stopped;
});

test("forced API shutdown awaits OAuth cancellation and releases its protected lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainep-shutdown-"));
  directories.push(directory);
  const entered = Promise.withResolvers<void>();
  const api = startProxy({
    gatewayToken, port: 0, shutdownGraceMs: 0,
    chatGptAccessToken: async (signal) => {
      const store = await openChatGptStore(directory);
      try {
        entered.resolve();
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        throw new ChatGptAuthError("Fixture cancellation");
      } finally {
        await store.close();
      }
    },
  });
  servers.push(api);
  const pending = fetch(new URL("/chatgpt/v1/models", api.url), { headers: { authorization: `Bearer ${gatewayToken}` } }).catch(() => undefined);
  await entered.promise;
  const stopped = api.shutdown();
  const response = await pending;
  await response?.body?.cancel();
  await stopped;
  expect(await readdir(directory)).toEqual(["host.json"]);
  const store = await openChatGptStore(directory);
  await store.close();
});

test("CONNECT drains an existing tunnel and cancels it after the grace period", async () => {
  const echo = createServer((socket) => socket.on("data", (chunk) => socket.write(chunk)));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  const port = (echo.address() as { port: number }).port;
  try {
    const proxy = await startConnectProxy({ gatewayToken, port: 0, shutdownGraceMs: 300, openConnection: () => connect(port, "127.0.0.1") });
    proxies.push(proxy);
    const socket = await openTunnel(proxy.url);
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const stopped = proxy.shutdown();
    const ready = await fetch(new URL("/ready", proxy.url));
    expect(ready.status).toBe(503);
    expect(await ready.json()).toEqual(["shutdown"]);
    const rejected = await new Promise<number>((resolve, reject) => {
      const client = connect(Number(new URL(proxy.url).port), "127.0.0.1", () => {
        client.write(`CONNECT claude.ai:443 HTTP/1.1\r\nHost: claude.ai:443\r\nProxy-Authorization: Basic ${Buffer.from(`ainep:${gatewayToken}`).toString("base64")}\r\n\r\n`);
      });
      client.once("error", reject);
      client.once("data", (chunk) => {
        client.destroy();
        resolve(Number(chunk.toString().split(" ")[1]));
      });
    });
    expect(rejected).toBe(503);
    const echoed = new Promise<string>((resolve) => socket.once("data", (chunk) => resolve(chunk.toString())));
    socket.write("fixture");
    expect(await echoed).toBe("fixture");
    await stopped;
    await closed;
  } finally {
    await new Promise<void>((resolve) => echo.close(() => resolve()));
  }
});

test("CONNECT shuts down as soon as its last tunnel ends naturally", async () => {
  const echo = createServer((socket) => socket.on("data", (chunk) => socket.write(chunk)));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  try {
    const proxy = await startConnectProxy({
      gatewayToken, port: 0, shutdownGraceMs: 60000,
      openConnection: () => connect((echo.address() as { port: number }).port, "127.0.0.1"),
    });
    proxies.push(proxy);
    const socket = await openTunnel(proxy.url);
    const stopped = proxy.shutdown();
    socket.end();
    await stopped;
  } finally {
    await new Promise<void>((resolve) => echo.close(() => resolve()));
  }
});

test("CLI handles SIGTERM and SIGINT for both server modes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainep-signal-"));
  directories.push(directory);
  for (const [args, signal] of [[[], "SIGTERM"], [["connect"], "SIGINT"]] as const) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../proxy/main.ts"), ...args], {
      cwd: directory,
      env: { GATEWAY_TOKEN: gatewayToken, GATEWAY_PORT: "0", SHUTDOWN_GRACE_MS: "0", AINEP_AUTH_DIR: directory },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    try {
      const reader = child.stdout.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("listening on");
      reader.releaseLock();
      child.kill(signal);
      expect(await child.exited).toBe(0);
      expect(await new Response(child.stderr).text()).toBe("");
    } finally {
      child.kill();
      await child.exited;
    }
  }
});
