import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type ProxyEvent, startProxy } from "../../proxy/proxy.ts";
import { fixture as acpFixture, png } from "./acp/fixture.ts";
import { runTask } from "./agent.ts";
import { maxInputBytes, type MessageInput } from "./input.ts";
import { startWorker } from "./worker.ts";

const token = "synthetic-gateway-token-for-antigravity";
let directory: string;
let gateway: ReturnType<typeof startProxy>;
let worker: ReturnType<typeof startWorker>;
let calls = 0;
let catalogReads = 0;
const logs: ProxyEvent[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ainep-fake-agy-"));
  const path = join(directory, "agy");
  await Bun.write(path + "-acp", "#!" + process.execPath + "\n" + acpFixture);
  await chmod(path + "-acp", 0o700);
  calls = 0;
  catalogReads = 0;
  startServers();
});

function startServers() {
  const path = join(directory, "agy");
  worker = startWorker({
    sessionDirectory: join(directory, ".ainep"),
    port: 0,
    models: {
      async read() {
        catalogReads++;
        return [{ slug: "fixture-model", display_name: "Fixture Model" }];
      },
    },
    execute({ task, signal, continuation }) {
      calls++;
      return runTask({ task, signal, continuation, executable: path + "-acp", home: directory });
    },
  });
  logs.length = 0;
  gateway = startProxy({ gatewayToken: token, upstreamOrigins: { antigravity: worker.url.origin }, port: 0, log: (event) => logs.push(event) });
}

afterEach(async () => {
  await gateway.stop(true);
  await worker.stop();
  await rm(directory, { recursive: true, force: true });
});

function post(body: unknown, key = token, signal?: AbortSignal) {
  return fetch(new URL("/antigravity/openai/v1/responses", gateway.url), {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body), signal,
  });
}

test("worker readiness needs no session and browser requests cannot start tasks", async () => {
  expect((await fetch(new URL("/ready", worker.url), { method: "HEAD" })).status).toBe(200);
  const url = new URL("/responses", worker.url);
  const body = JSON.stringify({ model: "antigravity", input: "test" });
  expect((await fetch(url, { method: "POST", body })).status).toBe(415);
  expect((await fetch(url, { method: "POST", body, headers: {
    origin: "https://example.invalid", "content-type": "application/json",
  } })).status).toBe(403);
  expect(calls).toBe(0);
});

test("gateway validates credentials and closed task schema before starting the CLI", async () => {
  const valid = { model: "antigravity", input: "test" };
  expect((await post(valid, "wrong")).status).toBe(401);
  for (const bad of [{ ...valid, model: "other" }, { ...valid, input: " " }, { ...valid, input: [] },
    { ...valid, tools: [] }, { ...valid, stream: null }, { ...valid, previous_response_id: "resp_x" }]) {
    expect((await post(bad)).status).toBe(400);
  }
  expect(calls).toBe(0);
});

test("JSON and SSE preserve literal multiline task input and only expose agent text", async () => {
  const input = '--model=foo\n"/resume" 🐈';
  const json = await post({ model: "antigravity", input });
  expect(json.status).toBe(200);
  expect(catalogReads).toBe(0);
  expect(await json.json()).toMatchObject({ object: "response", status: "completed", output: [{ role: "assistant",
    content: [{ type: "output_text", text: "ok " + input }] }] });
  const reply = await post({ model: "antigravity", input, stream: true });
  expect(reply.headers.get("content-type")).toContain("text/event-stream");
  const wire = await reply.text();
  expect(wire).not.toContain("private fixture");
  const events = wire.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
  expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, i) => i));
  expect(events.map((e) => e.type)).toEqual(["response.created", "response.in_progress", "response.output_item.added",
    "response.content_part.added", "response.output_text.delta", "response.output_text.delta", "response.output_text.done",
    "response.content_part.done", "response.output_item.done", "response.completed"]);
  expect(events.filter((e) => e.type === "response.output_text.delta").map((e) => e.delta).join("")).toBe("ok " + input);
  expect(events.at(-1).response.output[0].content[0].text).toBe("ok " + input);
  expect(logs).toHaveLength(2);
  expect(logs[0]).not.toHaveProperty("streamOutcome");
  expect(logs[1]).toMatchObject({ provider: "antigravity", status: 200, outcome: "complete", streamOutcome: "completed" });
});

test("a silent CLI sends an SSE comment without changing the model output or event sequence", async () => {
  const reply = await post({ model: "antigravity", input: "silent", stream: true });
  const wire = await reply.text();
  const comment = wire.indexOf(": keep-alive\n\n");
  expect(comment).toBeGreaterThan(wire.indexOf("event: response.content_part.added"));
  expect(comment).toBeLessThan(wire.indexOf("event: response.output_text.delta"));
  const events = wire.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
  expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, i) => i));
  expect(events.at(-1).response.output[0].content[0].text).toBe("ok silent");
  expect(logs[0]).toMatchObject({ outcome: "complete", streamOutcome: "completed" });
}, 25_000);

test("missing CLI login has a stable error and releases the worker", async () => {
  const task = { model: "antigravity", input: "login" };
  const res = await post(task);
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: { code: "antigravity_auth_required" } });
  const wire = await (await post({ ...task, stream: true })).text();
  expect(wire).toContain("response.failed");
  expect(wire).toContain("antigravity_auth_required");
  expect(wire).not.toContain("authentication failed or timed out");
  expect(logs).toMatchObject([
    { status: 503, outcome: "error" },
    { status: 200, outcome: "complete", streamOutcome: "failed" },
  ]);
  expect(JSON.stringify(logs)).not.toContain("antigravity_auth_required");
  expect((await post({ ...task, input: "retry" })).status).toBe(200);
});

test("missing terminal event, invalid stdout, unsuccessful result or early exit fail the task", async () => {
  for (const input of ["missing", "broken", "error", "bad-exit"]) {
    const res = await post({ input, model: "antigravity" });
    expect(res.status).toBe(502);
    const wire = await (await post({ input, model: "antigravity", stream: true })).text();
    expect(wire).toContain("response.failed");
    expect(wire).not.toContain("response.completed");
    expect(wire).not.toContain("private fixture");
  }
});

test("streaming starts before exit, concurrent task is busy, disconnect frees the worker", async () => {
  const abort = new AbortController();
  const stream = await post({ model: "antigravity", input: "pending", stream: true }, token, abort.signal);
  const reader = stream.body!.getReader();
  let wire = "";
  while (!wire.includes('"delta":"waiting"')) {
    const { done, value } = await reader.read();
    expect(done).toBe(false);
    wire += new TextDecoder().decode(value);
  }
  const task = { model: "antigravity", input: "next" };
  const busy = await post(task);
  expect(busy.status).toBe(429);
  expect(busy.headers.get("retry-after")).toBe("1");
  abort.abort();
  await reader.cancel().catch(() => undefined);
  for (let attempt = 0; attempt < 50; attempt++) {
    const res = await post(task);
    if (res.status === 200) return;
    expect(res.status).toBe(429);
    await Bun.sleep(20);
  }
  throw new Error("Worker remained busy");
});

test("selected catalog model reaches ACP and is reported in JSON and SSE", async () => {
  const task = { model: "fixture-model", input: "explicit" };
  const response = await post(task);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ status: "completed", model: task.model });
  const reply = await post({ ...task, stream: true });
  const wire = await reply.text();
  const events = wire.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
  expect(events[0]).toMatchObject({ type: "response.created", response: { model: task.model } });
  expect(events.at(-1)).toMatchObject({ type: "response.completed", response: { model: task.model } });
  expect(calls).toBe(2);
  expect(catalogReads).toBe(1);
});

test("unsafe model names fail before catalog lookup and unlisted models never start a task", async () => {
  for (const model of ["--help", "../model", "a\nb", "", "model --flag", 2, null, "x".repeat(129)]) {
    expect((await post({ model, input: "private fixture" })).status).toBe(400);
  }
  expect(catalogReads).toBe(0);
  const unknown = await post({ model: "unlisted", input: "private fixture", stream: true });
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({ error: { code: "unsupported_model" } });
  expect(catalogReads).toBe(1);
  expect(calls).toBe(0);
  expect((await post({ model: "antigravity", input: "automatic" })).status).toBe(200);
  expect(catalogReads).toBe(1);
});

const image = { type: "input_image", image_url: "data:image/png;base64," + png } as const;

function createInput(text: string): MessageInput {
  return [{ role: "user", type: "message", content: [
    { type: "input_text", text }, { ...image, detail: "auto" }, { type: "input_text", text: "end" },
  ] }];
}

test("inline images reach ACP in order, preserving explicit and automatic model selection", async () => {
  const input = createInput("describe");
  const reply = await post({ model: "fixture-model", input });
  expect(reply.status).toBe(200);
  expect(await reply.json()).toMatchObject({ status: "completed", model: "fixture-model",
    output: [{ content: [{ text: "ok fixture-model" }] }] });
  const wire = await (await post({ model: "antigravity", input, stream: true })).text();
  expect(wire).toContain('"delta":"ok "');
  expect(wire).toContain('"text":"ok auto"');
  expect(wire).toContain("response.completed");
  expect(wire).not.toContain("private fixture");
  expect(wire).not.toContain(png);
  expect(JSON.stringify(logs)).not.toContain(png);
  expect(await readdir(join(directory, ".gemini", "antigravity-cli"))).toEqual([]);
});

test("rejects links, malformed images, unsupported roles and extensions before starting the CLI", async () => {
  const message = { role: "user", content: [image] };
  const invalid = ["https://example.invalid/x.png", "file:///tmp/x.png", "data:image/png;base64,",
    "data:image/png;base64,AAAA", "data:image/jpeg;base64," + png, image.image_url + "!!!!", null];
  const parts = [...invalid.map((image_url) => ({ ...image, image_url })), { ...image, detail: "high" },
    { ...image, file_id: "private" }, { type: "input_text", text: " " }, { ...image, detail: null }, null];
  for (const input of [[message, message], [{ ...message, type: null }], [{ ...message, role: "assistant" }],
    [{ ...message, content: [] }], ...parts.map((part) => [{ ...message, content: [part] }])]) {
    expect((await post({ model: "fixture-model", input })).status).toBe(400);
  }
  expect(calls).toBe(0);
  expect(catalogReads).toBe(0);
});

test("ACP permission requests, partial results and authentication errors never complete successfully", async () => {
  for (const text of ["permission", "truncated", "cancel", "login"]) {
    const task = { model: "antigravity", input: createInput(text) };
    const response = await post(task);
    expect(response.status).toBe(text === "login" ? 503 : 502);
    const wire = await (await post({ ...task, stream: true })).text();
    expect(wire).toContain("response.failed");
    expect(wire).not.toContain("response.completed");
    expect(wire).not.toContain("private fixture");
  }
  expect(await readdir(join(directory, ".gemini", "antigravity-cli"))).toEqual([]);
});

test("cancelling an ACP prompt stops the agent and removes its temporary settings", async () => {
  const abort = new AbortController();
  const executable = join(directory, "agy-acp");
  const chunks = runTask({ task: { model: "antigravity", input: createInput("pending") },
    signal: abort.signal, executable, home: directory });
  expect((await chunks.next()).value).toBe("ok ");
  abort.abort();
  await chunks.return(undefined);
  expect(await readdir(join(directory, ".gemini", "antigravity-cli"))).toEqual([]);
});

test("the full UTF-8 text at the limit reaches both CLI transports without counting JSON or image bytes", async () => {
  expect(maxInputBytes).toBe(184_320);
  const head = "checksum";
  const tail = "конец 🐈";
  const middle = "\n".repeat(maxInputBytes - Buffer.byteLength(head + tail));
  const text = head + middle + tail;
  const plain = await post({ model: "antigravity", input: text });
  expect(plain.status).toBe(200);
  expect((await plain.json()).output[0].content[0].text === "ok " + text).toBe(true);

  const content = [
    { type: "input_text", text: head }, image, { type: "input_text", text: middle + tail },
  ];
  const result = await post({ model: "antigravity", input: [{ role: "user", content }] });
  expect(result.status).toBe(200);
  expect((await result.json()).output[0].content[0].text).toBe(new Bun.CryptoHasher("sha256").update(text).digest("hex"));
  expect(calls).toBe(2);
});

test("rejects oversized text before catalog lookup, generation and SSE, and releases the worker", async () => {
  const content = [
    { type: "input_text", text: "я".repeat(maxInputBytes / 2 - 1) }, image, { type: "input_text", text: "€" },
  ];
  for (const [input, size] of [
    ["x".repeat(193_457), 193_457],
    ["я".repeat(maxInputBytes / 2) + "!", maxInputBytes + 1],
    [[{ role: "user", content }], maxInputBytes + 1],
  ] as const) {
    for (const stream of [false, true]) {
      const response = await post({ model: "fixture-model", input, stream });
      expect(response.status).toBe(413);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toMatchObject({
        error: { type: "invalid_request_error", code: "input_too_large", limit_bytes: maxInputBytes, actual_bytes: size },
      });
    }
  }
  expect(calls).toBe(0);
  expect(catalogReads).toBe(0);
  expect((await post({ model: "antigravity", input: "retry" })).status).toBe(200);
});

test("compression cannot bypass the text budget", async () => {
  const input = "🌍".repeat(maxInputBytes / 4 + 1);
  const response = await fetch(new URL("/antigravity/openai/v1/responses", gateway.url), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-encoding": "gzip" },
    body: Bun.gzipSync(JSON.stringify({ model: "antigravity", input, stream: true })),
  });
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({
    error: { code: "input_too_large", actual_bytes: maxInputBytes + 4, limit_bytes: maxInputBytes },
  });
  expect(calls).toBe(0);
});

test("resumes only the last successful response across worker restarts and isolates projects", async () => {
  const task = { model: "fixture-model", input: "explicit" };
  const initial = await (await post(task)).json();
  expect(initial.previous_response_id).toBeNull();
  await gateway.stop(true);
  await worker.stop();
  startServers();
  const next = { ...task, input: "followup", previous_response_id: initial.id, stream: true };
  const foreign = await fetch(new URL("/antigravity/openai/v1/responses", gateway.url), {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-ainep-project": "other" },
    body: JSON.stringify(next),
  });
  expect(foreign.status).toBe(404);
  expect((await post({ ...next, model: "antigravity" })).status).toBe(409);
  expect((await post({ ...next, input: "x".repeat(maxInputBytes + 1) })).status).toBe(413);
  expect(calls).toBe(1);
  const wire = await (await post(next)).text();
  expect(wire).not.toContain("private");
  const completed = JSON.parse(wire.trim().split("\n").at(-1)!.slice(6));
  expect(completed).toMatchObject({ type: "response.completed", response: { previous_response_id: initial.id } });
  expect(completed.response.id).not.toBe(initial.id);
  expect((await post(next)).status).toBe(404);
  const last = { ...next, previous_response_id: completed.response.id, input: "error", stream: false };
  expect((await post(last)).status).toBe(502);
  expect((await post(last)).status).toBe(404);
  expect(calls).toBe(3);
  expect(JSON.stringify(logs)).not.toContain(initial.id);
});
