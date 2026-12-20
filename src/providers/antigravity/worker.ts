import { createReadCache, type CacheOptions } from "../cache.ts";
import { createUsageCache, type UsageOptions } from "../usage.ts";

import { MissingSession, openSessions, type Sessions } from "./acp/sessions.ts";
import { AgentLoginRequired, checkTask, type Task, workerPort } from "./antigravity.ts";
import { runTask } from "./agent.ts";
import { countInputBytes, maxInputBytes } from "./input.ts";
import { readLimits } from "./limits.ts";
import { type Model, readModels } from "./models.ts";

function taskError(error: unknown) {
  if (error instanceof MissingSession) {
    return { status: 404, code: "previous_response_not_found", message: "The previous Antigravity response is unavailable or already used." };
  }
  if (error instanceof AgentLoginRequired) {
    return { status: 503, code: "antigravity_auth_required", message: "Sign in with agy acp --login in the Antigravity container." };
  }
  return { status: 502, code: "server_error", message: "Antigravity could not complete the task." };
}

function httpError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message, type: status === 400 || status === 404 || status === 409 ? "invalid_request_error" : "server_error" } }, {
    status, headers: status === 429 ? { "retry-after": "1" } : {},
  });
}

function modelError(error: unknown): Response {
  if (error instanceof AgentLoginRequired) {
    const failure = taskError(error);
    return httpError(failure.status, failure.code, failure.message);
  }
  return httpError(502, "antigravity_models_unavailable", "Antigravity models are temporarily unavailable.");
}

function taskResponse({ task, signal, execute, cancel, release, owner, sessionId, sessions }: {
  owner: string; sessionId?: string; sessions: Sessions;
  task: Task; signal: AbortSignal; execute: typeof runTask; cancel: () => void; release: () => void;
}): Promise<Response> | Response {
  const id = "resp_" + crypto.randomUUID();
  const itemId = "msg_" + crypto.randomUUID();
  const createdAt = Math.floor(Date.now() / 1000);
  let text = "";
  const part = () => ({ type: "output_text", text, annotations: [] });
  const item = (done: boolean) => ({
    type: "message", id: itemId, role: "assistant", status: done ? "completed" : "in_progress", content: done ? [part()] : [],
  });
  const response = (status: "completed" | "in_progress" | "failed", error: { code: string; message: string } | null = null) => ({
    object: "response", id, previous_response_id: task.previous_response_id ?? null, model: task.model, created_at: createdAt, status,
    error, incomplete_details: null, instructions: null,
    output: status === "completed" ? [item(true)] : [], parallel_tool_calls: false,
    tools: [], tool_choice: "none", metadata: {}, usage: null,
  });
  const previous = task.previous_response_id;
  async function* generate(): AsyncGenerator<string> {
    let current: string | undefined;
    const continuation = {
      sessionId,
      begin(next: string): void {
        signal.throwIfAborted();
        // ACP mutates the conversation even if the client disconnects mid-turn.
        if (previous) sessions.consume(previous, owner);
        current = next;
      },
    };
    yield* execute({ task, signal, continuation });
    signal.throwIfAborted();
    if (!current) throw new Error("Missing agent session");
    sessions.save({ response: id, owner, model: task.model, session: current });
  }
  const chunks = generate();
  if (!task.stream) {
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
      // An SSE comment keeps the gateway connection alive while the CLI is silent.
      const heartbeat = setInterval(() => {
        if (!signal.aborted && (controller.desiredSize ?? 0) > 0) {
          controller.enqueue(encoder.encode(": keep-alive\n\n"));
        }
      }, 15_000);
      try {
        const next = await iterator.next();
        if (next.done) {
          release();
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } finally {
        clearInterval(heartbeat);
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

type WorkerOptions = {
  sessionDirectory?: string;
  port?: number;
  execute?: typeof runTask;
  usage?: UsageOptions;
  models?: CacheOptions<Model[]>;
};

export function startWorker({
  port = workerPort, sessionDirectory, execute = runTask, usage = { read: readLimits }, models = { read: readModels },
}: WorkerOptions = {}) {
  const sessions = openSessions(sessionDirectory);
  const cache = createUsageCache(usage);
  const catalog = createReadCache(models);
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
      if (req.method === "GET" && url.pathname === "/models" && !url.search && req.body === null) {
        try {
          const models = await catalog.get(req.signal);
          return Response.json({ models }, { headers: { "cache-control": "no-store" } });
        } catch (error) {
          return modelError(error);
        }
      }
      if (req.method === "GET" && url.pathname === "/usage" && !url.search && req.body === null) {
        try {
          return Response.json(await cache.get(req.signal), { headers: { "cache-control": "no-store" } });
        } catch (error) {
          if (error instanceof AgentLoginRequired) {
            const failure = taskError(error);
            return httpError(failure.status, failure.code, failure.message);
          }
          return httpError(502, "antigravity_usage_unavailable", "Antigravity usage is temporarily unavailable.");
        }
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
        const bytes = countInputBytes(task.input);
        if (bytes > maxInputBytes) {
          release();
          return Response.json({
            error: {
              type: "invalid_request_error", code: "input_too_large",
              message: `Antigravity input text is ${bytes} UTF-8 bytes. Maximum is ${maxInputBytes} bytes.`,
              limit_bytes: maxInputBytes, actual_bytes: bytes,
            },
          }, { status: 413 });
        }
        const owner = req.headers.get("x-ainep-owner") ?? "local";
        const previous = task.previous_response_id;
        const saved = previous ? sessions.find(previous, owner) : undefined;
        if (previous && !saved) {
          release();
          const failure = taskError(new MissingSession());
          return httpError(failure.status, failure.code, failure.message);
        }
        if (saved && saved.model !== task.model) {
          release();
          return httpError(409, "previous_response_model_mismatch", "Continue with the original model or start a new conversation.");
        }
        const signal = AbortSignal.any([req.signal, controller.signal, shutdown.signal, AbortSignal.timeout(600_000)]);
        if (task.model !== "antigravity") {
          const available = await catalog.get(signal).catch(modelError);
          if (available instanceof Response) {
            release();
            return available;
          }
          if (!available.some((model) => model.slug === task.model)) {
            release();
            return httpError(400, "unsupported_model", "Select an available Antigravity model.");
          }
        }
        signal.throwIfAborted();
        return taskResponse({ task, signal, execute, sessions, owner, sessionId: saved?.session, cancel: () => controller.abort(), release });
      } catch {
        release();
        return httpError(400, "invalid_request", "Expected an Antigravity task with text or inline images.");
      }
    },
    error: () => httpError(502, "server_error", "Antigravity worker failed."),
  });
  return {
    url: server.url,
    async stop(): Promise<void> {
      shutdown.abort();
      await Promise.all([catalog.stop(), cache.stop(), server.stop(true)]);
      sessions.close();
    },
  };
}
