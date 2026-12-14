import type { Provider } from "../provider.ts";

export const workerPort = 8445;
export type Task = { model: "antigravity"; input: string; stream?: boolean };

export function checkTask(value: unknown): value is Task {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const task = value as Partial<Task>;
  for (const key in task) {
    if (key !== "model" && key !== "input" && key !== "stream") {
      return false;
    }
  }
  return task.model === "antigravity" && typeof task.input === "string" && task.input.trim().length > 0 &&
    (task.stream === undefined || typeof task.stream === "boolean");
}

export const antigravityProvider: Provider = {
  id: "antigravity", origin: `http://127.0.0.1:${workerPort}`, gatewayAuth: "bearer",
  routes: [{
    method: "POST", path: "/antigravity/openai/v1/responses", upstreamPath: "/responses", name: "responses",
    checkBody: checkTask, responseType: (body) => (body as Task).stream ? "sse" : "json",
  }],
  validateRequest(req) {
    if (new URL(req.url).search || ["x-api-key", "x-goog-api-key", "x-gateway-token"].some((key) => req.headers.has(key))) {
      return { status: 400, message: "Unsupported query or authentication header.", code: "unsupported_request" };
    }
  },
  async prepareRequest() {
    return new Headers({ "content-type": "application/json", "accept-encoding": "identity" });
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
