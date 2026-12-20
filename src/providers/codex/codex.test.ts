import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ProxyEvent, startProxy } from "../../proxy/proxy.ts";

import { readLimits } from "./limits.ts";
import { startCodexWorker } from "./worker.ts";

const token = "synthetic-gateway-token-for-codex-usage";
const primary = { usedPercent: 55, windowDurationMins: 10080, resetsAt: 2000 };
const secondary = { usedPercent: 100, windowDurationMins: 300, resetsAt: null };
const snapshot = { primary, secondary, limitId: "codex", private: "private fixture" };
const fixture = `import {createInterface} from "node:readline";
if (process.env.GATEWAY_TOKEN || process.env.OPENAI_API_KEY || !process.argv.includes("stdio://")) process.exit(1);
let step = 0;
for await (const line of createInterface({input:process.stdin})) {
  const request = JSON.parse(line);
  if (request.method !== ["initialize","initialized","account/rateLimits/read"][step++]) process.exit(2);
  if (request.method === "initialize") {
    console.log(JSON.stringify({id:1, result:{}}));
    console.log(JSON.stringify({method:"account/updated",params:{email:"private fixture"}}));
  }
  if (request.method === "account/rateLimits/read" && request.params.excludeResetCreditDetails) {
    console.error("private fixture");
    RESPONSE
  }
}`;
let directory: string;
let gateway: ReturnType<typeof startProxy>;
let worker: ReturnType<typeof startCodexWorker>;
let calls = 0;
let version = 0;
let now = 0;
let oauth = 0;
const logs: ProxyEvent[] = [];

async function setup(response: string): Promise<void> {
  const path = join(directory, "fixture");
  await Bun.write(path, "#!" + process.execPath + "\n" + fixture.replace("RESPONSE", response));
  await chmod(path, 0o700);
}

function reply(result: unknown): string {
  return `console.log(JSON.stringify({id:2,result:${JSON.stringify(result)}}));`;
}

function getUsage(headers: Record<string, string> = {}, suffix = ""): Promise<Response> {
  return fetch(new URL("/chatgpt/v1/usage" + suffix, gateway.url), {
    headers: { authorization: "Bearer " + token, ...headers }, signal: AbortSignal.timeout(3000),
  });
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ainep-codex-"));
  await setup(reply({ rateLimitsByLimitId: { codex: snapshot }, rateLimits: { limitId: "other" } }));
  now = 1000000;
  version = 1;
  calls = 0;
  oauth = 0;
  logs.length = 0;
  worker = startCodexWorker({
    port: 0, now: () => now, session: () => version,
    read(signal) {
      calls++;
      return readLimits(signal, join(directory, "fixture"));
    },
  });
  gateway = startProxy({
    gatewayToken: token, port: 0, upstreamOrigins: { codex: worker.url.origin },
    chatGptAccessToken: async () => { oauth++; return "fixture"; }, log: (event) => logs.push(event),
  });
});

afterEach(async () => {
  await gateway.stop(true);
  await worker.stop();
  await rm(directory, { recursive: true, force: true });
});

test("usage requires gateway Bearer, rejects query and extra credentials before any Codex call", async () => {
  expect((await getUsage({ authorization: "Bearer wrong" })).status).toBe(401);
  expect((await getUsage({ "x-api-key": "fixture" })).status).toBe(401);
  expect((await getUsage({ "x-gateway-token": token })).status).toBe(401);
  expect((await getUsage({ "openai-beta": "responses_multi_agent=v1" })).status).toBe(400);
  expect((await getUsage({}, "?refresh=true")).status).toBe(400);
  expect((await fetch(new URL("/chatgpt/v1/usage", gateway.url), { method: "POST", headers: { authorization: "Bearer " + token } })).status).toBe(404);
  expect((await fetch(new URL("/ready", worker.url), { method: "HEAD" })).status).toBe(200);
  expect((await fetch(new URL("/usage", worker.url), { headers: { origin: "https://example.invalid" } })).status).toBe(403);
  expect(calls).toBe(0);
  expect(oauth).toBe(0);
});

test("gateway shares one Codex read and only returns usage fields, cache expires at five minutes, reset or login change", async () => {
  const results = await Promise.all([getUsage(), getUsage(), getUsage()]);
  for (const result of results) {
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual({
      checked_at: 1000, groups: { codex: {
        name: "Codex",
        weekly: { used_percent: 55, remaining_percent: 45, resets_at: 2000 },
        five_hours: { used_percent: 100, remaining_percent: 0, resets_at: null },
      } },
    });
  }
  now = 1299999;
  expect(await (await getUsage()).json()).toMatchObject({ checked_at: 1000 });
  expect(calls).toBe(1);
  now = 1300000;
  expect(await (await getUsage()).json()).toMatchObject({ checked_at: 1300 });
  expect(calls).toBe(2);
  version++;
  now = 1301000;
  expect(await (await getUsage()).json()).toMatchObject({ checked_at: 1301 });
  expect(calls).toBe(3);
  now = 1900000;
  await getUsage();
  now = 2000000;
  await setup(reply({ rateLimits: { primary: { ...primary, usedPercent: 0, resetsAt: 3000 }, secondary: null } }));
  expect(await (await getUsage()).json()).toEqual({
    checked_at: 2000, groups: { codex: { name: "Codex", weekly: { used_percent: 0, remaining_percent: 100, resets_at: 3000 } } },
  });
  expect(calls).toBe(5);
  expect(oauth).toBe(0);
  expect(JSON.stringify(logs)).not.toContain("private fixture");
  expect(JSON.stringify(logs)).not.toContain(token);
});

test("missing login, malformed or absent windows and process errors are safe and never cached", async () => {
  await setup('console.log(JSON.stringify({id:2,error:{message:"codex account authentication required to read rate limits: private fixture"}}));');
  const login = await getUsage();
  expect(login.status).toBe(503);
  expect(await login.json()).toMatchObject({ error: { code: "codex_auth_required" } });
  for (const response of [
    'console.log("private fixture");', 'process.exit(1);', reply({ rateLimits: { ...snapshot, limitId: "other" } }),
    reply({ rateLimits: { primary: null, secondary: null } }),
    reply({ rateLimits: { primary, secondary: primary } }),
    reply({ rateLimits: { primary: { ...primary, windowDurationMins: null }, secondary: null } }),
    reply({ rateLimits: { primary: { ...primary, windowDurationMins: 60 }, secondary: null } }),
    reply({ rateLimits: { primary: { ...primary, usedPercent: 130 }, secondary: null } }),
    reply({ rateLimits: { primary: { ...primary, resetsAt: "private fixture" }, secondary: null } }),
  ]) {
    await setup(response);
    const result = await getUsage();
    expect(result.status).toBe(502);
    expect(await result.text()).not.toContain("private fixture");
  }
  await setup(reply({ rateLimits: snapshot }));
  expect((await getUsage()).status).toBe(200);
  expect(calls).toBe(11);
});

test("hung Codex child is terminated on timeout and next read is possible", async () => {
  await setup("await Bun.sleep(20000);");
  const short = startCodexWorker({
    port: 0, session: () => 1, timeoutMs: 300,
    read: (signal) => readLimits(signal, join(directory, "fixture")),
  });
  try {
    expect((await fetch(new URL("/usage", short.url))).status).toBe(502);
    await setup(reply({ rateLimits: snapshot }));
    expect((await fetch(new URL("/usage", short.url))).status).toBe(200);
  } finally {
    await short.stop();
  }
});

test("worker does not leak a previous session after a login change during the read", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const changing = startCodexWorker({
    port: 0, session: () => version,
    async read() {
      started.resolve();
      await finish.promise;
      return { codex: { name: "Codex", weekly: { used_percent: 55, remaining_percent: 45, resets_at: 2000 } } };
    },
  });
  try {
    const url = new URL("/usage", changing.url);
    const first = fetch(url);
    await started.promise;
    version++;
    expect((await fetch(url)).status).toBe(502);
    finish.resolve();
    expect((await first).status).toBe(502);
    expect((await fetch(url)).status).toBe(200);
  } finally {
    finish.resolve();
    await changing.stop();
  }
});

test("cancel the read when its last client leaves", async () => {
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const client = new AbortController();
  const waiting = startCodexWorker({
    port: 0, session: () => 1,
    async read(signal) {
      started.resolve();
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await aborted.promise;
      throw new Error("cancelled");
    },
  });
  try {
    const result = fetch(new URL("/usage", waiting.url), { signal: client.signal }).catch(() => undefined);
    await started.promise;
    client.abort();
    await aborted.promise;
    expect(await result).toBeUndefined();
  } finally {
    await waiting.stop();
  }
});
