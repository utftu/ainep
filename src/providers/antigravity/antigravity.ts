import { createHmac } from "node:crypto";

import type { Provider } from "../provider.ts";

import { checkInput, type MessageInput } from "./input.ts";

export class AgentLoginRequired extends Error {}

export const workerPort = 8445;
export type Task = { model: string; input: string | MessageInput; stream?: boolean; previous_response_id?: string };

export function checkModel(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(value);
}

export function checkTask(value: unknown): value is Task {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const task = value as Partial<Task>;
  for (const key in task) {
    if (key !== "model" && key !== "input" && key !== "stream" && key !== "previous_response_id") {
      return false;
    }
  }
  if (task.previous_response_id !== undefined && (typeof task.previous_response_id !== "string" ||
    !/^resp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(task.previous_response_id))) {
    return false;
  }
  return checkModel(task.model) && checkInput(task.input) &&
    (task.stream === undefined || typeof task.stream === "boolean");
}

export const antigravityProvider: Provider = {
  id: "antigravity", origin: `http://127.0.0.1:${workerPort}`, gatewayAuth: "bearer",
  routes: [{
    method: "GET", path: "/antigravity/openai/v1/models", upstreamPath: "/models", name: "models", responseType: "json",
  }, {
    method: "GET", path: "/antigravity/openai/v1/usage", upstreamPath: "/usage", name: "usage", responseType: "json",
  }, {
    method: "POST", path: "/antigravity/openai/v1/responses", upstreamPath: "/responses", name: "responses",
    checkBody: checkTask, responseType: (body) => (body as Task).stream ? "sse" : "json",
  }],
  validateRequest(req) {
    if (new URL(req.url).search || ["x-api-key", "x-goog-api-key", "x-gateway-token"].some((key) => req.headers.has(key))) {
      return { status: 400, message: "Unsupported query or authentication header.", code: "unsupported_request" };
    }
  },
  async prepareRequest(req) {
    const headers = new Headers({ "content-type": "application/json", "accept-encoding": "identity" });
    if (req.method === "POST") {
      const project = req.headers.get("x-ainep-project") ?? "";
      const owner = createHmac("sha256", req.headers.get("authorization")!.slice(7))
        .update("ainep:antigravity:v1:" + project).digest("hex");
      headers.set("x-ainep-owner", owner);
    }
    return headers;
  },
  buildResponseHeaders(response) {
    const headers = new Headers({ "cache-control": "no-store" });
    for (const key of ["content-type", "retry-after"]) {
      const value = response.headers.get(key);
      if (value !== null) {
        headers.set(key, value);
      }
    }
    return headers;
  },
};
