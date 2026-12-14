import { checkTask, workerPort } from "./antigravity.ts";
import { AgentLoginRequired, runTask } from "./agent.ts";

function taskError(error: unknown) {
  if (error instanceof AgentLoginRequired) {
    return { status: 503, code: "antigravity_auth_required", message: "Sign in with agy acp --login in the Antigravity container." };
  }
  return { status: 502, code: "server_error", message: "Antigravity could not complete the task." };
}

function httpError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message, type: status === 400 ? "invalid_request_error" : "server_error" } }, {
    status, headers: status === 429 ? { "retry-after": "1" } : {},
  });
}

function taskResponse(input: string, stream: boolean, signal: AbortSignal, execute: typeof runTask,
  cancel: () => void, release: () => void): Promise<Response> | Response {
  const id = "resp_" + crypto.randomUUID();
  const itemId = "msg_" + crypto.randomUUID();
  const createdAt = Math.floor(Date.now() / 1000);
  let text = "";
  const part = () => ({ type: "output_text", text, annotations: [] });
  const item = (done: boolean) => ({
    type: "message", id: itemId, role: "assistant", status: done ? "completed" : "in_progress", content: done ? [part()] : [],
  });
  const response = (status: "completed" | "in_progress" | "failed", error: { code: string; message: string } | null = null) => ({
    object: "response", id, model: "antigravity", created_at: createdAt, status,
    error, incomplete_details: null, instructions: null,
    output: status === "completed" ? [item(true)] : [], parallel_tool_calls: false,
    tools: [], tool_choice: "none", metadata: {}, usage: null,
  });
  const chunks = execute(input, signal);
  if (!stream) {
    return (async () => {
      try {
        for await (const delta of chunks) {
          text += delta;
        }
        return Response.json(response("completed"));
      } catch (error) {
        const failure = taskError(error);
        return httpError(failure.status, failure.code, failure.message);
      } finally {
        release();
      }
    })();
  }
  let sequence = 0;
  const encoder = new TextEncoder();
  const event = (type: string, fields: object) => encoder.encode(
    `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`,
  );
  async function* events() {
    try {
      yield event("response.created", { response: response("in_progress") });
      yield event("response.in_progress", { response: response("in_progress") });
      yield event("response.output_item.added", { output_index: 0, item: item(false) });
      const position = { output_index: 0, item_id: itemId, content_index: 0 };
      yield event("response.content_part.added", { ...position, part: part() });
      for await (const delta of chunks) {
        text += delta;
        yield event("response.output_text.delta", { ...position, delta, logprobs: [] });
      }
      yield event("response.output_text.done", { ...position, text, logprobs: [] });
      yield event("response.content_part.done", { ...position, part: part() });
      yield event("response.output_item.done", { output_index: 0, item: item(true) });
      yield event("response.completed", { response: response("completed") });
    } catch (error) {
      const { code, message } = taskError(error);
      yield event("response.failed", { response: response("failed", { code, message }) });
    }
  }
  const iterator = events();
  return new Response(new ReadableStream({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) {
        release();
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
    async cancel() {
      cancel();
      try {
        await iterator.return(undefined);
      } finally {
        release();
      }
    },
  }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
}

export function startWorker(port = workerPort, execute = runTask) {
  let active: AbortController | undefined;
  const shutdown = new AbortController();
  const server = Bun.serve({
    hostname: "127.0.0.1", port, development: false, idleTimeout: 0, maxRequestBodySize: 16 * 1024 * 1024,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.hostname !== "127.0.0.1" || req.headers.has("origin")) {
        return new Response(null, { status: 403 });
      }
      if (req.method === "HEAD" && url.pathname === "/ready") {
        return new Response(null, { status: 200 });
      }
      if (req.method !== "POST" || url.pathname !== "/responses" || url.search) {
        return new Response(null, { status: 404 });
      }
      if (req.headers.get("content-type") !== "application/json") {
        return new Response(null, { status: 415 });
      }
      if (active) {
        return httpError(429, "agent_busy", "Antigravity is processing another task.");
      }
      const controller = new AbortController();
      active = controller;
      const release = () => {
        if (active === controller) {
          active = undefined;
        }
      };
      try {
        const task: unknown = await req.json();
        if (!checkTask(task)) {
          throw new Error();
        }
        const signal = AbortSignal.any([req.signal, controller.signal, shutdown.signal, AbortSignal.timeout(600_000)]);
        return taskResponse(task.input, task.stream === true, signal, execute, () => controller.abort(), release);
      } catch {
        release();
        return httpError(400, "invalid_request", "Expected an Antigravity text task.");
      }
    },
    error: () => httpError(502, "server_error", "Antigravity worker failed."),
  });
  return { url: server.url, async stop() { shutdown.abort(); await server.stop(true); } };
}
