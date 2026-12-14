import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startProxy } from "../../proxy/proxy.ts";
import { runTask } from "./agent.ts";
import { startWorker } from "./worker.ts";

const token = "synthetic-gateway-token-for-antigravity";
const fixture = `const {message} = JSON.parse(await Bun.stdin.text());
const emit = (event) => console.log(JSON.stringify(event));
if (process.env.GATEWAY_TOKEN || !process.argv.includes("--disable-slash-commands")) process.exit(3);
const text = message.content;
if (text === "login") {
  emit({event:"result",result:{status:"ERROR",error:"authentication failed or timed out"}});
  process.exit(1);
}
if (text === "pending") {
  emit({event:"step_update",step_update:{step_type:"agent_response",text_delta:"waiting"}});
  await Bun.sleep(20000);
}
emit({event:"step_update",step_update:{step_type:"tool",text_delta:"private fixture diagnostic"}});
emit({event:"step_update",step_update:{step_type:"agent_response",text_delta:"ok "}});
if (text === "missing") process.exit(0);
if (text === "broken") console.log("invalid agent output");
emit({event:"result",result:{status:text === "error" ? "ERROR" : "SUCCESS",response:"ok " + text}});
if (text === "bad-exit") process.exit(1);
`;
let directory: string;
let gateway: ReturnType<typeof startProxy>;
let worker: ReturnType<typeof startWorker>;
let calls = 0;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ainep-fake-agy-"));
  const path = join(directory, "agy");
  await Bun.write(path, "#!" + process.execPath + "\n" + fixture);
  await chmod(path, 0o700);
  calls = 0;
  worker = startWorker(0, (input, signal) => {
    calls++;
    return runTask(input, signal, path);
  });
  gateway = startProxy({ gatewayToken: token, upstreamOrigins: { antigravity: worker.url.origin }, port: 0 });
});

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
});

test("missing CLI login has a stable error and releases the worker", async () => {
  const task = { model: "antigravity", input: "login" };
  const res = await post(task);
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: { code: "antigravity_auth_required" } });
  const wire = await (await post({ ...task, stream: true })).text();
  expect(wire).toContain("response.failed");
  expect(wire).toContain("antigravity_auth_required");
  expect(wire).not.toContain("authentication failed or timed out");
  expect((await post({ ...task, input: "retry" })).status).toBe(200);
});

test("missing terminal event, invalid stdout, unsuccessful result or exit fail the task", async () => {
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
