import { statSync } from "node:fs";

import { createUsageCache, type UsageOptions } from "../usage.ts";

import { codexPort } from "./codex.ts";
import { CodexLoginRequired, readLimits } from "./limits.ts";

type Options = Partial<UsageOptions> & { port?: number };

function getSessionVersion(): number {
  // Compare metadata only, so logout or a replacement login invalidates a cached answer.
  const file = statSync("/home/bun/.codex/auth.json", { throwIfNoEntry: false });
  if (!file) {
    throw new CodexLoginRequired();
  }
  return file.ctimeMs;
}

function createError(status: number, code: string, message: string): Response {
  return Response.json({ type: "error", error: { type: "gateway_error", code, message } }, {
    status, headers: { "cache-control": "no-store" },
  });
}

export function startCodexWorker({ port = codexPort, read = readLimits, session = getSessionVersion, now, timeoutMs }: Options = {}) {
  const usage = createUsageCache({ read, session, now, timeoutMs });
  const server = Bun.serve({
    hostname: "127.0.0.1", port, development: false, maxRequestBodySize: 1024, idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.hostname !== "127.0.0.1" || req.headers.has("origin")) {
        return new Response(null, { status: 403 });
      }
      if (req.method === "HEAD" && url.pathname === "/ready" && !url.search) {
        return new Response(null);
      }
      if (req.method !== "GET" || url.pathname !== "/usage" || url.search || req.body !== null) {
        return new Response(null, { status: 404 });
      }
      try {
        return Response.json(await usage.get(req.signal), { headers: { "cache-control": "no-store" } });
      } catch (error) {
        if (error instanceof CodexLoginRequired) {
          return createError(503, "codex_auth_required", "Sign in with Codex in the usage container.");
        }
        return createError(502, "codex_usage_unavailable", "Codex usage is temporarily unavailable.");
      }
    },
    error: () => createError(502, "codex_usage_unavailable", "Codex usage is temporarily unavailable."),
  });
  return {
    url: server.url,
    async stop(): Promise<void> {
      await Promise.all([usage.stop(), server.stop(true)]);
    },
  };
}
