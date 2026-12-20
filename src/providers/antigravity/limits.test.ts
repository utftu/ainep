import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ProxyEvent, startProxy } from "../../proxy/proxy.ts";

import { readLimits } from "./limits.ts";
import { startWorker } from "./worker.ts";

const token = "synthetic-gateway-token-for-usage-tests";
const endpoint = "/antigravity/openai/v1/usage";
const weekly = { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9856906533241272, reset_time: "2026-12-26T14:25:53Z" };
const short = { id: "gemini-5h", window: "5h", remaining_fraction: 0.979973316192627, reset_time: "2026-12-19T19:25:53Z" };
const gemini = { name: "Gemini Models", buckets: [weekly, short] };
const other = { name: "Claude and GPT models", buckets: [
  { id: "3p-5h", window: "5h", remaining_fraction: 1 },
  { id: "3p-weekly", window: "weekly", remaining_fraction: 0, reset_time: null },
] };
const logs: ProxyEvent[] = [];
let now: number;
let calls: number;
let directory: string;
let worker: ReturnType<typeof startWorker>;
let gateway: ReturnType<typeof startProxy>;

function reply(groups: unknown): string {
  const result = {
    status: "SUCCESS", conversation_id: "private fixture",
    command: { name: "usage", data: { description: "private fixture", groups } },
  };
  return "console.log(" + JSON.stringify(JSON.stringify(result)) + ");";
}

async function setup(script: string): Promise<void> {
  const executable = join(directory, "agy");
  await Bun.write(executable, `#!${process.execPath}
if (process.argv.slice(2).join(" ") !== "usage --json" || process.env.GATEWAY_TOKEN || process.env.GEMINI_API_KEY) process.exit(2);
console.error("private fixture");
${script}
`);
  await chmod(executable, 0o700);
}

function getUsage(headers: Record<string, string> = {}, suffix = ""): Promise<Response> {
  return fetch(new URL(endpoint + suffix, gateway.url), {
    headers: { authorization: "Bearer " + token, ...headers }, signal: AbortSignal.timeout(3000),
  });
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ainep-usage-"));
  await setup(reply([other, gemini]));
  now = 1797708000000;
  calls = 0;
  logs.length = 0;
  worker = startWorker({
    port: 0,
    usage: {
      now: () => now,
      read(signal) {
        calls++;
        return readLimits(signal, join(directory, "agy"));
      },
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

test("usage rejects unsupported requests and checks gateway credentials before the CLI", async () => {
  expect((await getUsage({ authorization: "Bearer wrong" })).status).toBe(401);
  expect((await getUsage({ "x-api-key": "private fixture" })).status).toBe(400);
  expect((await getUsage({ "x-gateway-token": token })).status).toBe(400);
  expect((await getUsage({}, "?force=true")).status).toBe(400);
  expect((await fetch(new URL(endpoint, gateway.url), { method: "POST", headers: { authorization: "Bearer " + token } })).status).toBe(404);
  expect((await fetch(new URL("/usage", worker.url), { headers: { origin: "https://example.invalid" } })).status).toBe(403);
  expect((await fetch(new URL("/ready", worker.url), { method: "HEAD" })).status).toBe(200);
  expect(calls).toBe(0);
});

test("returns only named windows, joins concurrent reads and expires at five minutes or the earliest reset", async () => {
  for (const response of await Promise.all([getUsage(), getUsage(), getUsage()])) {
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      checked_at: 1797708000,
      groups: {
        gemini: {
          name: "Gemini Models",
          weekly: { used_percent: 1.431, remaining_percent: 98.569, resets_at: 1798295153 },
          five_hours: { used_percent: 2.003, remaining_percent: 97.997, resets_at: 1797708353 },
        },
        third_party: {
          name: "Claude and GPT models",
          five_hours: { used_percent: 0, remaining_percent: 100, resets_at: null },
          weekly: { used_percent: 100, remaining_percent: 0, resets_at: null },
        },
      },
    });
  }
  now += 299999;
  expect(await (await getUsage()).json()).toMatchObject({ checked_at: 1797708000 });
  expect(calls).toBe(1);
  now++;
  expect(await (await getUsage()).json()).toMatchObject({ checked_at: 1797708300 });
  expect(calls).toBe(2);
  now = 1797708353000;
  await setup(reply([{ name: "Gemini Models", buckets: [weekly] }]));
  expect(await (await getUsage()).json()).toEqual({
    checked_at: 1797708353,
    groups: { gemini: { name: "Gemini Models", weekly: { used_percent: 1.431, remaining_percent: 98.569, resets_at: 1798295153 } } },
  });
  expect(calls).toBe(3);
  expect(logs[0]).toMatchObject({ provider: "antigravity", route: "usage", status: 200 });
  expect(JSON.stringify(logs)).not.toContain("private fixture");
  expect(JSON.stringify(logs)).not.toContain(token);
});

test("login failures and malformed, duplicate or unrecognized usage never leak or populate the cache", async () => {
  await setup('console.error("Error: Please sign in to view account usage.");process.exit(1);');
  const login = await getUsage();
  expect(login.status).toBe(503);
  expect(await login.json()).toMatchObject({ error: { code: "antigravity_auth_required" } });
  for (const script of [
    'console.log("private fixture");', reply([]), reply([gemini, gemini]),
    reply([{ buckets: [weekly, weekly] }]), reply([{ buckets: [weekly, ...other.buckets] }]),
    reply([{ buckets: [{ ...short, remaining_fraction: 1.1 }] }]),
    reply([{ buckets: [{ ...short, remaining_fraction: null }] }]),
    reply([{ buckets: [{ ...short, reset_time: "wrong" }] }]),
    reply([{ buckets: [{ ...short, id: "private fixture" }] }]),
    reply([gemini]) + "process.exit(1);", 'console.log("x".repeat(1100000));',
  ]) {
    await setup(script);
    const response = await getUsage();
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).toContain("antigravity_usage_unavailable");
    expect(body).not.toContain("private fixture");
  }
  await setup(reply([gemini]));
  expect((await getUsage()).status).toBe(200);
});

test("hung usage process is cancelled and releases its slot for the next read", async () => {
  await setup("await Bun.sleep(20000);");
  const shortWorker = startWorker({
    port: 0, usage: { timeoutMs: 400, read: (signal) => readLimits(signal, join(directory, "agy")) },
  });
  try {
    const url = new URL("/usage", shortWorker.url);
    expect((await fetch(url)).status).toBe(502);
    await setup(reply([gemini]));
    expect((await fetch(url)).status).toBe(200);
  } finally {
    await shortWorker.stop();
  }
});
