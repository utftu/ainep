import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ProxyEvent, startProxy } from "../../proxy/proxy.ts";

import { readModels } from "./models.ts";
import { startWorker } from "./worker.ts";

const token = "synthetic-gateway-token-for-model-tests";
const endpoint = "/antigravity/openai/v1/models";
const catalog = "gemini-4-neon-high\tGemini Neon (High)\r\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\r\n";
const logs: ProxyEvent[] = [];
let directory: string;
let now: number;
let reads: number;
let tasks: number;
let worker: ReturnType<typeof startWorker>;
let gateway: ReturnType<typeof startProxy>;

async function setup(script: string): Promise<void> {
  const path = join(directory, "agy");
  await Bun.write(path, `#!${process.execPath}
if (process.argv.slice(2).join(" ") !== "models" || process.env.GATEWAY_TOKEN || process.env.GEMINI_API_KEY) process.exit(2);
console.error("private fixture");
${script}
`);
  await chmod(path, 0o700);
}

function getModels(headers: Record<string, string> = {}, suffix = ""): Promise<Response> {
  return fetch(new URL(endpoint + suffix, gateway.url), {
    headers: { authorization: "Bearer " + token, ...headers }, signal: AbortSignal.timeout(3000),
  });
}

function post(model: string): Promise<Response> {
  return fetch(new URL("/antigravity/openai/v1/responses", gateway.url), {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ model, input: "fixture" }), signal: AbortSignal.timeout(3000),
  });
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ainep-models-"));
  await setup("console.log(" + JSON.stringify(catalog) + ");");
  now = 1000000;
  reads = 0;
  tasks = 0;
  logs.length = 0;
  worker = startWorker({
    port: 0,
    models: {
      now: () => now,
      read(signal) {
        reads++;
        return readModels(signal, join(directory, "agy"));
      },
    },
    async *execute({ continuation }) {
      continuation?.begin(crypto.randomUUID());
      tasks++;
      yield "fixture";
    },
  });
  gateway = startProxy({
    gatewayToken: token, port: 0, upstreamOrigins: { antigravity: worker.url.origin },
    log: (event) => logs.push(event),
  });
});

afterEach(async () => {
  await gateway.stop(true);
  await worker.stop();
  await rm(directory, { recursive: true, force: true });
});

test("model catalog requires the gateway Bearer and rejects unsupported requests before CLI access", async () => {
  expect((await getModels({ authorization: "Bearer wrong" })).status).toBe(401);
  expect((await getModels({ "x-api-key": "private fixture" })).status).toBe(400);
  expect((await getModels({ "x-gateway-token": token })).status).toBe(400);
  expect((await getModels({}, "?refresh=true")).status).toBe(400);
  expect((await fetch(new URL(endpoint, gateway.url), { method: "POST", headers: { authorization: "Bearer " + token } })).status).toBe(404);
  expect((await fetch(new URL("/models", worker.url), { headers: { origin: "https://example.invalid" } })).status).toBe(403);
  expect(reads).toBe(0);
});

test("login and catalog failures are sanitized, not cached and never block automatic selection", async () => {
  await setup('console.error("Error: Please sign in to view available models.");process.exit(1);');
  const login = await getModels();
  expect(login.status).toBe(503);
  expect(await login.json()).toMatchObject({ error: { code: "antigravity_auth_required" } });
  expect((await post("fixture")).status).toBe(503);
  expect(tasks).toBe(0);
  expect((await post("antigravity")).status).toBe(200);
  expect(reads).toBe(2);
  for (const output of ["", "broken", "a\tA\tB", "a\tA\na\tB", "--flag\tName", "antigravity\tName", "a\tprivate@fixture", catalog + "bad"]) {
    await setup("console.log(" + JSON.stringify(output) + ");");
    const result = await getModels();
    expect(result.status).toBe(502);
    const body = await result.text();
    expect(body).toContain("antigravity_models_unavailable");
    expect(body).not.toContain("private");
  }
  await setup('console.log("model\\tModel"); process.exit(1);');
  expect((await post("model")).status).toBe(502);
  await setup('console.log("model\\tModel");');
  expect((await post("model")).status).toBe(200);
  expect(tasks).toBe(2);
  expect(JSON.stringify(logs)).not.toContain("private");
});

test("explicit selection uses the current catalog and rejects a removed model after five minutes", async () => {
  const request = await post("gemini-4-neon-high");
  expect(request.status).toBe(200);
  expect(await request.json()).toMatchObject({ model: "gemini-4-neon-high", status: "completed" });
  await setup('console.log("another-model\\tAnother Model");');
  now += 299999;
  expect((await post("gemini-4-neon-high")).status).toBe(200);
  expect(reads).toBe(1);
  now++;
  expect((await post("gemini-4-neon-high")).status).toBe(400);
  expect((await post("another-model")).status).toBe(200);
  expect(reads).toBe(2);
  expect(tasks).toBe(3);
});

test("catalog returns only slug and display_name, and shares one lookup with generation", async () => {
  const [first, second, task] = await Promise.all([getModels(), getModels(), post("gemini-4-neon-high")]);
  for (const response of [first, second]) {
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      models: [
        { slug: "gemini-4-neon-high", display_name: "Gemini Neon (High)" },
        { slug: "claude-opus-5-5-low", display_name: "Claude Opus 5.5 (Low)" },
      ],
    });
  }
  expect(task.status).toBe(200);
  expect(reads).toBe(1);
  expect(tasks).toBe(1);
  expect(logs).toContainEqual(expect.objectContaining({ provider: "antigravity", route: "models", status: 200 }));
  expect(JSON.stringify(logs)).not.toContain(token);
  now += 300000;
  await setup('console.log("gemini-new\\tGemini New");');
  expect(await (await getModels()).json()).toEqual({ models: [{ slug: "gemini-new", display_name: "Gemini New" }] });
  expect(reads).toBe(2);
});
