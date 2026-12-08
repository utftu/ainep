import { afterEach, expect, test } from "bun:test";
import type { Server } from "bun";
import { gzipSync } from "node:zlib";

import { type ProxyOptions, startProxy } from "../../proxy/proxy.ts";

const token = "fixture-gateway-access-token-0000000000";
const apiKey = "fixture-google-api-key";
const path = "/gemini/v1beta/models/fixture-model:";
const sample = '{"contents":[{"role":"user","parts":[{"text":"ping"}]}]}';
const servers: Server<any>[] = [];

function setup(handler: (req: Request) => Response | Promise<Response>, options: Partial<ProxyOptions> = {}): URL {
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  const gateway = startProxy({
    gatewayToken: token, geminiApiKey: apiKey, upstreamOrigins: { gemini: upstream.url.origin },
    port: 0, ...options,
  });
  servers.push(gateway, upstream);
  return gateway.url;
}

async function send(url: URL, suffix: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? { "x-goog-api-key": token });
  headers.set("content-type", "application/json");
  return await fetch(new URL(path + suffix, url), { method: "POST", body: sample, ...init, headers });
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.stop(true);
  }
});

test("generateContent preserves decoded bytes, opaque tool JSON and Google credentials isolation", async () => {
  const original = `{
    "contents":[{"role":"user","parts":[{"inline_data":{"mime_type":"image/png","data":"AA=="}}]},
      {"role":"model","parts":[{"functionCall":{"name":"f","args":{"unexpected":9007199254740993}},"thoughtSignature":"AA=="}]}],
    "system_instruction":{"parts":[{"text":"test"}]},"tools":[{"functionDeclarations":[{"name":"f",
      "parametersJsonSchema":{"type":"object","properties":{"custom":{"type":"number"}}}}]}],
    "safetySettings":[{"category":"HARM_CATEGORY_HATE_SPEECH","threshold":"BLOCK_ONLY_HIGH"}],
    "generationConfig":{"temperature":0.125,"thinkingConfig":{"thinkingBudget":16}}
  }`;
  const reply = '{"candidates":[{"content":{"parts":[{"text":"pong"}]}}],"usageMetadata":{"totalTokenCount":8}}';
  let called = false;
  const logs: unknown[] = [];
  const url = setup(async (req) => {
    expect(req.method).toBe("POST");
    expect(new URL(req.url).pathname).toBe("/v1beta/models/fixture-model:generateContent");
    expect(req.headers.get("x-goog-api-key")).toBe(apiKey);
    for (const name of ["authorization", "cookie", "content-encoding", "x-gateway-token"]) {
      expect(req.headers.get(name)).toBeNull();
    }
    expect(await req.text()).toBe(original);
    called = true;
    return new Response(reply, { headers: { "content-type": "application/json", "set-cookie": "fixture" } });
  }, { log: (event) => logs.push(event) });
  const res = await send(url, "generateContent", {
    headers: { authorization: `Bearer ${token}`, cookie: "fixture", "content-encoding": "gzip" },
    body: gzipSync(original),
  });
  expect(res.status).toBe(200);
  expect(await res.text()).toBe(reply);
  expect(res.headers.get("set-cookie")).toBeNull();
  expect(called).toBe(true);
  expect(logs).toEqual([{ provider: "gemini", route: "generateContent", status: 200, durationMs: expect.any(Number) }]);
});

test("streamGenerateContent forwards SSE before upstream EOF, and supports the streaming JSON representation", async () => {
  const first = 'data: {"candidates":[{"content":{"parts":[{"text":"понг"}]}}]}\n\n';
  const last = 'data: {"usageMetadata":{"totalTokenCount":8}}\n\n';
  const release = Promise.withResolvers<void>();
  const url = setup((req) => {
    if (new URL(req.url).search !== "?alt=sse") {
      return Response.json([{ candidates: [] }]);
    }
    expect(req.headers.get("accept")).toBe("text/event-stream");
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(first));
        await release.promise;
        controller.enqueue(new TextEncoder().encode(last));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
  });
  try {
    const res = await send(url, "streamGenerateContent?alt=sse", { signal: AbortSignal.timeout(3000) });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value)).toBe(first);
    release.resolve();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(last);
    expect((await reader.read()).done).toBe(true);
    expect(await (await send(url, "streamGenerateContent")).json()).toEqual([{ candidates: [] }]);
  } finally {
    release.resolve();
  }
});

test("invalid gateway credentials, paths, query and nested protocol fields never reach Google", async () => {
  let calls = 0;
  const url = setup(() => { calls++; return Response.json({}); });
  for (const headers of [
    {}, { "x-goog-api-key": apiKey }, { "x-goog-api-key": token, authorization: `Bearer ${token}` },
    { authorization: `Bearer ${token}`, "x-api-key": "fixture" },
  ] as HeadersInit[]) {
    const res = await send(url, "generateContent", { headers });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 401, status: "UNAUTHENTICATED" } });
  }
  for (const suffix of ["generateContent?key=fixture", "generateContent?alt=sse", "streamGenerateContent?alt=sse&alt=sse"]) {
    expect((await send(url, suffix)).status).toBe(400);
  }
  for (const body of ['{"contents":[]}', '{"contents":[{"parts":[{"privateField":"x"}]}]}',
    '{"contents":[{}],"generationConfig":{"constructor":{}}}', '{"contents":[{}],"unknown":true}',
    '{"contents":[{}],"model":"models/other"}', '{"contents":[{}],"generationConfig":{},"generation_config":{}}']) {
    expect((await send(url, "generateContent", { body })).status).toBe(400);
  }
  expect((await send(url, "other")).status).toBe(404);
  expect(calls).toBe(0);
});

test("Google errors are forwarded unchanged on both methods; missing key is local and redirects stop", async () => {
  const message = '{ "error": {"code":429,"status":"RESOURCE_EXHAUSTED","message":"fixture","details":[]} }';
  let redirect = false;
  const url = setup(() => redirect
    ? Response.redirect("https://example.invalid/")
    : new Response(message, { status: 429, headers: { "content-type": "application/json", "retry-after": "7" } }));
  for (const suffix of ["generateContent", "streamGenerateContent?alt=sse"]) {
    const res = await send(url, suffix);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
    expect(await res.text()).toBe(message);
  }
  redirect = true;
  expect((await send(url, "generateContent")).status).toBe(502);
  const disabled = setup(() => { throw new Error("unexpected upstream request"); }, { geminiApiKey: undefined });
  const res = await send(disabled, "generateContent");
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: { code: 503, status: "UNAVAILABLE" } });
});

test.each(["v1", "v1beta"])("%s selects the matching Google API for both generation methods", async (version) => {
  const paths: string[] = [];
  const original = '{"contents":[{"parts":[{"functionCall":{"args":{"cached_content":9007199254740993},"name":"f"}}]}]}';
  const base = setup(async (req) => {
    const target = new URL(req.url);
    paths.push(target.pathname + target.search);
    expect(req.headers.get("x-goog-api-key")).toBe(apiKey);
    expect(await req.text()).toBe(original);
    return target.search === "?alt=sse"
      ? new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } })
      : Response.json({ candidates: [] });
  });
  for (const suffix of ["generateContent", "streamGenerateContent?alt=sse"]) {
    const path = `/${version}/models/fixture-model:${suffix}`;
    const res = await fetch(new URL(`/gemini${path}`, base), {
      method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": token }, body: original,
    });
    expect(res.status).toBe(200);
    expect(paths.at(-1)).toBe(path);
    expect(await res.text()).toBe(suffix === "generateContent" ? '{"candidates":[]}' : "data: {}\n\n");
  }
});

test("v1 rejects beta-only fields before forwarding, including nested snake_case fields", async () => {
  let calls = 0;
  const base = setup(() => { calls++; return Response.json({}); });
  for (const body of [
    { contents: [{}], cached_content: "cachedContents/example" },
    { contents: [{}], labels: { feature: "fixture" } },
    { contents: [{}], generationConfig: { speechConfig: { languageCode: "en" } } },
    { contents: [{ parts: [{ inline_data: { mime_type: "image/png", data: "AA==", display_name: "test" } }] }] },
  ]) {
    for (const [version, status] of [["v1", 400], ["v1beta", 200], ["v1alpha", 404]] as const) {
      const res = await fetch(new URL(`/gemini/${version}/models/fixture:generateContent`, base), {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(status);
      if (status === 400) {
        expect(await res.json()).toMatchObject({ error: { code: 400, status: "INVALID_ARGUMENT" } });
      }
    }
  }
  expect(calls).toBe(4);
});
