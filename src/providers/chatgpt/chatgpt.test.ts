import { afterEach, expect, test } from "bun:test";
import type { Server } from "bun";
import { request } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { getChatGptAccessToken } from "../../chatgpt-auth/chatgpt-auth.ts";
import { ChatGptAuthError, type ChatGptAuthErrorCode, openChatGptStore } from "../../chatgpt-auth/storage.ts";
import { type ProxyEvent, type ProxyOptions, startProxy } from "../../proxy/proxy.ts";

const gatewayToken = "fixture-gateway-key-0000000000000000000000";
const accessToken = "fixture-openai-access-token";
const body = '{"model":"fixture","input":[{"role":"user","content":"fixture"}],"stream":true,"store":false}';
const servers: Server<any>[] = [];
const directories: string[] = [];

function startMock(handler: (req: Request) => Response | Promise<Response>): Server<undefined> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return server;
}

function startGateway(upstream: Server<any>, options: Partial<ProxyOptions> = {}): Server<any> {
  const server = startProxy({
    gatewayToken, port: 0, upstreamOrigins: { chatgpt: upstream.url.origin },
    chatGptAccessToken: async () => accessToken, ...options,
  });
  servers.push(server);
  return server;
}

function createStream(payload: unknown): Response {
  return new Response(`event: response.completed\ndata: ${JSON.stringify(payload)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

async function send(gateway: Server<any>, options: { method?: string; path?: string; body?: string | Uint8Array<ArrayBuffer>; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Response> {
  const method = options.method ?? "POST";
  return await fetch(new URL(options.path ?? "/chatgpt/v1/responses", gateway.url), {
    method,
    headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json", ...options.headers },
    body: method === "GET" || method === "HEAD" ? undefined : options.body ?? body,
    signal: options.signal ?? AbortSignal.timeout(3000),
  });
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.stop(true);
  }
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ChatGPT forwards exact POST bytes and GET catalog with server OAuth and no caller secrets", async () => {
  const captured: { method: string; path: string; headers: Headers; body: string }[] = [];
  const catalog = { models: [{ slug: "fixture-model", display_name: "Fixture", visibility: "list" }] };
  const upstream = startMock(async (req) => {
    captured.push({ method: req.method, path: new URL(req.url).pathname, headers: req.headers, body: await req.text() });
    return req.method === "GET" ? Response.json(catalog) : new Response("event: response.completed\ndata: {}\n\n", {
      headers: { "content-type": "text/event-stream", "x-request-id": "fixture-request", "x-ratelimit-limit-requests": "10", "retry-after": "1", "set-cookie": "private=fixture" },
    });
  });
  const logs: unknown[] = [];
  const gateway = startGateway(upstream, { log: (event) => logs.push(event) });
  const original = `  ${body}\n`;
  const response = await send(gateway, { body: original, headers: { cookie: "private-client", "x-forwarded-for": "192.0.2.1", "openai-organization": "private-org" } });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("event: response.completed\ndata: {}\n\n");
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(response.headers.get("x-request-id")).toBe("fixture-request");
  expect(response.headers.get("x-ratelimit-limit-requests")).toBe("10");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const models = await send(gateway, { method: "GET", path: "/chatgpt/v1/models" });
  expect(models.status).toBe(200);
  expect(await models.json()).toEqual(catalog);
  expect(captured.map((entry) => [entry.method, entry.path, entry.body])).toEqual([
    ["POST", "/v1/responses", original], ["GET", "/v1/models", ""],
  ]);
  for (const entry of captured) {
    expect(entry.headers.get("authorization")).toBe(`Bearer ${accessToken}`);
    for (const name of ["cookie", "x-gateway-token", "x-api-key", "x-forwarded-for", "openai-organization"]) {
      expect(entry.headers.has(name)).toBe(false);
    }
    expect(JSON.stringify(logs)).not.toContain(entry.body.trim() || "never-present-fixture");
  }
  expect(JSON.stringify(logs)).not.toContain(accessToken);
  expect(JSON.stringify(logs)).not.toContain(gatewayToken);
  expect(logs).toHaveLength(2);
});

test("ChatGPT exposes only the subscription windows supplied by OpenAI on success and exhaustion", async () => {
  for (const status of [200, 429]) {
    const headers = {
      "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": "1893531600",
      "x-codex-secondary-used-percent": "0", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": "1894136400",
    };
    const gateway = startGateway(startMock(() => new Response(status === 200 ? "data: {}\n\n" : "{}", {
      status, headers: { ...headers, "content-type": status === 200 ? "text/event-stream" : "application/json", "x-codex-turn-state": "private" },
    })));
    const response = await send(gateway);
    expect(response.status).toBe(status);
    for (const [name, value] of Object.entries(headers)) expect(response.headers.get(name)).toBe(value);
    expect(response.headers.has("x-codex-turn-state")).toBe(false);
    await response.text();
  }
  const response = await send(startGateway(startMock(() => createStream({}))));
  expect(response.headers.has("x-codex-primary-used-percent")).toBe(false);
  await response.text();
});

test("ChatGPT rejects ambiguous/missing gateway credentials and unknown routes before OAuth", async () => {
  let oauth = 0;
  let inference = 0;
  const gateway = startGateway(startMock(() => { inference++; return createStream({}); }), {
    chatGptAccessToken: async () => { oauth++; return accessToken; },
  });
  const credentials: Record<string, string>[] = [
    { authorization: "" }, { authorization: "Basic fixture" }, { authorization: "Bearer wrong" },
    { authorization: `Bearer ${gatewayToken}, Bearer ${gatewayToken}` },
    { "x-gateway-token": gatewayToken }, { "x-api-key": "fixture-private-key" },
  ];
  for (const headers of credentials) {
    expect((await send(gateway, { headers })).status).toBe(401);
  }
  for (const path of ["/chatgpt/v1/responses/", "/chatgpt/v1/messages", "/v1/responses", "/chatgpt/v1/models/fixture"]) {
    expect((await send(gateway, { path })).status).toBe(404);
  }
  expect((await send(gateway, { method: "GET" })).status).toBe(404);
  expect((await send(gateway, { path: "/chatgpt/v1/models" })).status).toBe(404);
  expect(oauth).toBe(0);
  expect(inference).toBe(0);
});

test("ChatGPT rejects query/schema/encoding/size errors before requesting OAuth", async () => {
  let oauth = 0;
  let inference = 0;
  const gateway = startGateway(startMock(() => { inference++; return createStream({}); }), {
    maxBodyBytes: 512, chatGptAccessToken: async () => { oauth++; return accessToken; },
  });
  for (const options of [
    { body: '{"unknown":true}' }, { body: body.replace('"store":false', '"store":true') },
    { body: body.replace('"stream":true', '"temperature":1,"stream":true') },
    { body: body.replace('"role":"user"', '"role":"system"') },
    { body: "not-json" }, { path: "/chatgpt/v1/responses?api_key=fixture-private-query" },
  ]) {
    expect((await send(gateway, options)).status).toBe(400);
  }
  expect((await send(gateway, { method: "GET", path: "/chatgpt/v1/models?anything=true" })).status).toBe(400);
  expect((await send(gateway, { headers: { "content-type": "text/plain" } })).status).toBe(415);
  expect((await send(gateway, { headers: { "content-encoding": "unknown" } })).status).toBe(415);
  expect((await send(gateway, { body: body.replace("fixture\"}],", "x".repeat(1024) + '\"}],') })).status).toBe(413);
  expect((await send(gateway, { body: gzipSync(Buffer.from(" ".repeat(1024) + body)), headers: { "content-encoding": "gzip" } })).status).toBe(413);
  expect(oauth).toBe(0);
  expect(inference).toBe(0);
});

test("ChatGPT GET rejects a raw HTTP body before OAuth", async () => {
  let oauth = 0;
  const gateway = startGateway(startMock(() => Response.json({ models: [] })), { chatGptAccessToken: async () => { oauth++; return accessToken; } });
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(new URL("/chatgpt/v1/models", gateway.url), {
      method: "GET", headers: { authorization: `Bearer ${gatewayToken}`, "content-length": "2" },
    }, (response) => { response.resume(); resolve(response.statusCode); });
    req.on("error", reject);
    req.end("{}");
  });
  expect(status).toBe(400);
  expect(oauth).toBe(0);
});

test("ChatGPT preserves gzip-decoded bytes and complete reasoning/tool history over two turns", async () => {
  const items = [
    { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "opaque-unchanged-fixture" },
    { type: "function_call", call_id: "call_fixture", name: "read_fixture", namespace: "local", arguments: '{"arbitrary":{"private":9007199254740993}}' },
    { type: "message", id: "msg_fixture", role: "assistant", status: "completed", phase: "commentary", content: [{ type: "output_text", text: "Reading", annotations: [], logprobs: [] }] },
  ];
  const received: string[] = [];
  const gateway = startGateway(startMock(async (req) => {
    received.push(await req.text());
    expect(req.headers.has("content-encoding")).toBe(false);
    return createStream({ type: "response.completed", response: { output: items } });
  }));
  const first = await send(gateway);
  expect(await first.text()).toContain("opaque-unchanged-fixture");
  const payload = JSON.parse(body);
  payload.input.push(...items, { type: "function_call_output", call_id: "call_fixture", output: '{"arbitrary_user_result":true}' });
  const second = ` ${JSON.stringify(payload)}\n`;
  const response = await send(gateway, { body: gzipSync(Buffer.from(second)), headers: { "content-encoding": "gzip" } });
  expect(response.status).toBe(200);
  await response.text();
  expect(received).toEqual([body, second]);
});

test("ChatGPT maps auth categories safely without inference or leaking exception text", async () => {
  let reason: ChatGptAuthErrorCode = "required";
  let calls = 0;
  const gateway = startGateway(startMock(() => { calls++; return createStream({}); }), {
    chatGptAccessToken: async () => { throw new ChatGptAuthError("fixture-private-error-description", reason); },
  });
  for (const [category, code] of [
    ["required", "chatgpt_auth_required"], ["plan_disabled", "chatgpt_plan_disabled"], ["busy", "chatgpt_auth_busy"],
    ["storage", "chatgpt_auth_storage_error"], ["unavailable", "chatgpt_auth_unavailable"],
  ] as const) {
    reason = category;
    const response = await send(gateway);
    expect(response.status).toBe(503);
    const payload = await response.json() as { error: { code: string } };
    expect(payload.error.code).toBe(code);
    expect(JSON.stringify(payload)).not.toContain("fixture-private");
  }
  expect(calls).toBe(0);
});

test("ChatGPT never forwards malformed server tokens or the gateway key as OAuth", async () => {
  let token = gatewayToken;
  let calls = 0;
  const gateway = startGateway(startMock(() => { calls++; return createStream({}); }), { chatGptAccessToken: async () => token });
  for (const value of [gatewayToken, "", "fixture\nsecret", "fixture, duplicate"]) {
    token = value;
    expect((await send(gateway)).status).toBe(503);
  }
  expect(calls).toBe(0);
});

test("ChatGPT preserves upstream HTTP and SSE errors, filters headers and refuses redirects/wrong successful formats", async () => {
  let mode = "http-error";
  let calls = 0;
  const gateway = startGateway(startMock(() => {
    calls++;
    if (mode === "http-error") {
      return Response.json({ detail: "fixture-upstream-error" }, { status: 429, headers: { "retry-after": "2", "set-cookie": "private=fixture" } });
    }
    if (mode === "stream-error") {
      return new Response('event: response.failed\ndata: {"type":"response.failed"}\n\n', { headers: { "content-type": "text/event-stream" } });
    }
    if (mode === "redirect") {
      return new Response(undefined, { status: 302, headers: { location: "https://untrusted.invalid/private" } });
    }
    return Response.json({ unexpected: true });
  }));
  const error = await send(gateway);
  expect(error.status).toBe(429);
  expect(await error.json()).toEqual({ detail: "fixture-upstream-error" });
  expect(error.headers.get("retry-after")).toBe("2");
  expect(error.headers.has("set-cookie")).toBe(false);
  mode = "stream-error";
  expect(await (await send(gateway)).text()).toContain("response.failed");
  mode = "redirect";
  const redirect = await send(gateway);
  expect(redirect.status).toBe(502);
  expect(redirect.headers.has("location")).toBe(false);
  mode = "wrong-format";
  expect((await send(gateway)).status).toBe(502);
  expect(calls).toBe(4);
});

test("ChatGPT streams the first SSE event without buffering the whole response", async () => {
  const stream = new TransformStream();
  const writer = stream.writable.getWriter();
  const gateway = startGateway(startMock(() => new Response(stream.readable, { headers: { "content-type": "text/event-stream" } })));
  const pending = send(gateway);
  const chunk = new TextEncoder().encode("event: response.created\ndata: {}\n\n");
  const written = writer.write(chunk);
  const response = await pending;
  const reader = response.body!.getReader();
  expect((await reader.read()).value).toEqual(chunk);
  await written;
  await writer.close();
  expect((await reader.read()).done).toBe(true);
});

test("ChatGPT recognizes real SSE framing when Content-Type is missing and replays the exact prefix", async () => {
  const logs: ProxyEvent[] = [];
  const stream = new TransformStream();
  const writer = stream.writable.getWriter();
  const gateway = startGateway(startMock(() => new Response(stream.readable)), { log: (event) => logs.push(event) });
  const pending = send(gateway);
  const prefix = ': keepalive\n\nevent: response.created\ndata: {"type":"response.created"}\n\n';
  const written = writer.write(new TextEncoder().encode(prefix));
  const response = await pending;
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(prefix);
  await written;
  const final = 'event: response.completed\ndata: {"type":"response.completed"}\n\n';
  const ending = writer.write(new TextEncoder().encode(final));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(final);
  await ending;
  expect(logs).toHaveLength(0);
  await writer.close();
  expect((await reader.read()).done).toBe(true);
  expect(logs).toMatchObject([{ provider: "chatgpt", status: 200, outcome: "complete", streamOutcome: "completed" }]);
});

test("ChatGPT distinguishes model outcomes from HTTP delivery and preserves the exact SSE bytes", async () => {
  const logs: ProxyEvent[] = [];
  let wire = "";
  const gateway = startGateway(startMock(() => new Response(wire, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "private-fixture" },
  })), { log: (event) => logs.push(event) });
  for (const [type, streamOutcome] of [
    ["response.completed", "completed"], ["response.failed", "failed"], ["response.incomplete", "incomplete"],
    ["error", "failed"], ["response.output_text.delta", "unconfirmed"],
  ] as const) {
    wire = "data: " + JSON.stringify({ type, text: "private-fixture 🐈" }) + "\r\n\r\ndata: [DONE]\r\n\r\n";
    const response = await send(gateway);
    expect(await response.bytes()).toEqual(new TextEncoder().encode(wire));
    expect(logs.splice(0)).toEqual([{
      provider: "chatgpt", route: "responses", status: 200, outcome: "complete", streamOutcome,
      responseMs: expect.any(Number), durationMs: expect.any(Number),
    }]);
  }
});

test("ChatGPT refuses missing-type JSON/text and explicit wrong Content-Type instead of labeling them SSE", async () => {
  let payload = '{"unexpected":true}';
  let explicit = false;
  const gateway = startGateway(startMock(() => new Response(new TextEncoder().encode(payload), { headers: explicit ? { "content-type": "application/json" } : {} })));
  expect((await send(gateway)).status).toBe(502);
  payload = "arbitrary text\n";
  expect((await send(gateway)).status).toBe(502);
  payload = 'event: response.created\ndata: {}\n\n';
  explicit = true;
  expect((await send(gateway)).status).toBe(502);
});

test("ChatGPT deadline aborts an incomplete SSE prefix without Content-Type", async () => {
  const aborted = Promise.withResolvers<void>();
  const gateway = startGateway(startMock((req) => new Response(new ReadableStream({
    start(controller): void {
      controller.enqueue(new TextEncoder().encode("ev"));
      req.signal.addEventListener("abort", () => { controller.close(); aborted.resolve(); }, { once: true });
    },
  }))), { requestTimeoutMs: 40 });
  expect((await send(gateway)).status).toBe(504);
  await aborted.promise;
});

test("ChatGPT deadline and client cancellation abort OAuth preparation before inference", async () => {
  let inference = 0;
  const entered = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const gateway = startGateway(startMock(() => { inference++; return createStream({}); }), {
    requestTimeoutMs: 40,
    chatGptAccessToken: async (signal) => {
      entered.resolve();
      return await new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => { cancelled.resolve(); reject(new Error("fixture-cancelled")); }, { once: true });
      });
    },
  });
  const deadline = await send(gateway);
  expect(deadline.status).toBe(504);
  await cancelled.promise;
  const controller = new AbortController();
  const secondEntered = Promise.withResolvers<void>();
  const secondCancelled = Promise.withResolvers<void>();
  const secondGateway = startGateway(startMock(() => { inference++; return createStream({}); }), {
    chatGptAccessToken: async (signal) => {
      secondEntered.resolve();
      return await new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => { secondCancelled.resolve(); reject(new Error("fixture-cancelled")); }, { once: true });
      });
    },
  });
  const pending = send(secondGateway, { signal: controller.signal }).catch(() => undefined);
  await secondEntered.promise;
  controller.abort();
  await pending;
  await secondCancelled.promise;
  expect(inference).toBe(0);
});

test("ChatGPT end-to-end refresh reads only fixture storage, rotates tokens, and sends fresh OAuth upstream", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainep-chatgpt-provider-"));
  directories.push(directory);
  const store = await openChatGptStore(directory);
  await store.save({ version: 1, clientId: "oaiapp_fixture", subject: "fixture-subject", session: {
    accessToken: "fixture-expired-access", refreshToken: "fixture-refresh", scopes: ["resource.invoke", "chatgpt.tokens.use.direct"], expiresAt: 1,
  } });
  await store.close();
  let refreshes = 0;
  const auth = startMock(async (req) => {
    if (new URL(req.url).pathname === "/.well-known/jwks.json") {
      return Response.json({ keys: [] });
    }
    refreshes++;
    const form = new URLSearchParams(await req.text());
    expect(form.get("client_id")).toBe("oaiapp_fixture");
    expect(form.get("refresh_token")).toBe("fixture-refresh");
    expect(form.has("scope")).toBe(false);
    return Response.json({ access_token: "fixture-fresh-access", refresh_token: "fixture-fresh-refresh", token_type: "Bearer", expires_in: 3600 });
  });
  const requestAuth = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    expect(url.origin).toBe("https://auth.openai.com");
    expect(init?.redirect).toBe("manual");
    return await fetch(`${auth.url.origin}${url.pathname}`, init);
  }) as typeof fetch;
  const upstream = startMock((req) => {
    expect(req.headers.get("authorization")).toBe("Bearer fixture-fresh-access");
    return createStream({});
  });
  const gateway = startGateway(upstream, { chatGptAccessToken: (signal) => getChatGptAccessToken({ directory, request: requestAuth, signal }) });
  for (let i = 0; i < 2; i++) {
    const response = await send(gateway);
    expect(response.status).toBe(200);
    await response.text();
  }
  expect(refreshes).toBe(1);
  const stored = JSON.parse(await readFile(join(directory, "credentials.json"), "utf8"));
  expect(stored.session.refreshToken).toBe("fixture-fresh-refresh");
});

test("ChatGPT missing disk session gives 503 while Claude remains available", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainep-chatgpt-empty-"));
  directories.push(directory);
  const upstream = startMock(() => Response.json({ input_tokens: 1 }));
  const gateway = startGateway(upstream, { chatGptAuthDirectory: directory, chatGptAccessToken: undefined, upstreamOrigins: { claude: upstream.url.origin, chatgpt: upstream.url.origin } });
  const missing = await send(gateway);
  expect(missing.status).toBe(503);
  expect((await missing.json() as { error: { code: string } }).error.code).toBe("chatgpt_auth_required");
  const claude = await fetch(new URL("/claude/v1/messages/count_tokens", gateway.url), {
    method: "POST", headers: { "x-gateway-token": gatewayToken, authorization: "Bearer fixture-claude-access-000000000000000000", "content-type": "application/json" },
    body: '{"model":"fixture","messages":[]}',
  });
  expect(claude.status).toBe(200);
  await claude.text();
});

test("ChatGPT forwards native modes unchanged and only the allowed beta", async () => {
  const seen: [string, string | null][] = [];
  const gateway = startGateway(startMock(async (req) => {
    seen.push([await req.text(), req.headers.get("openai-beta")]);
    return createStream({});
  }));
  const cases = [
    { mode: { reasoning: { effort: "max" }, multi_agent: { enabled: true, max_concurrent_subagents: 5 } }, beta: "responses_multi_agent=v1" },
    { mode: { reasoning: { experimental: { persistent: { deadline: "24h" } } }, tools: [{ type: "clock" }] }, beta: null },
  ];
  for (const { mode, beta } of cases) {
    const raw = JSON.stringify({ ...JSON.parse(body), ...mode }, null, 2) + "\n";
    const response = await send(gateway, { body: raw, headers: beta ? { "openai-beta": beta } : {} });
    expect(response.status).toBe(200);
    await response.text();
    expect(seen.at(-1)).toEqual([raw, beta]);
  }
  expect((await send(gateway, { headers: { "openai-beta": "responses_multi_agent=v1,unlisted" } })).status).toBe(400);
  expect(seen).toHaveLength(2);
});
