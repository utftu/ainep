import { createHash, timingSafeEqual } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Server, TLSOptions } from "bun";
import { createServer, H11, type WsData } from "h11";

import { checkGracePeriod, createLifecycle, createProbe, type Lifecycle } from "../lifecycle/lifecycle.ts";
import { getChatGptAccessToken } from "../chatgpt-auth/chatgpt-auth.ts";
import { getChatGptAuthDirectory } from "../chatgpt-auth/storage.ts";
import { createChatGptProvider, type ChatGptTokenSource } from "../providers/chatgpt/chatgpt.ts";
import { createGeminiError, createGeminiProvider } from "../providers/gemini/gemini.ts";
import { claudeProvider } from "../providers/claude/claude.ts";
import type { Provider, ProviderError, ProviderRoute } from "../providers/provider.ts";

import { sanitizeBody } from "../privacy/privacy.ts";

export class ProxyConfigurationError extends Error {}

export type ProxyOptions = {
  gatewayToken: string;
  geminiApiKey?: string;
  hostname?: string;
  port?: number;
  tls?: TLSOptions;
  upstreamOrigins?: Record<string, string>;
  maxBodyBytes?: number;
  requestTimeoutMs?: number;
  maxInFlight?: number;
  shutdownGraceMs?: number;
  closeConnections?: boolean;
  chatGptAuthDirectory?: string;
  chatGptAccessToken?: ChatGptTokenSource;
  log?: (event: ProxyEvent) => void;
};

export type ProxyServer = Server<WsData> & { shutdown: () => Promise<void>; drain: () => Promise<void> };

export type ProxyEvent = {
  provider: string;
  route: string;
  status: number;
  durationMs: number;
};

function checkLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

function checkToken(token: string): boolean {
  if (token.length < 32) {
    return false;
  }
  for (const char of token) {
    const code = char.charCodeAt(0);
    if (code <= 32 || code >= 127) {
      return false;
    }
  }
  return true;
}

function createError(req: Request, error: ProviderError): Response {
  if (new URL(req.url).pathname.startsWith("/gemini/")) {
    return createGeminiError(error);
  }
  const { status, message, code } = error;
  return Response.json({ type: "error", error: { type: "gateway_error", message, code } }, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function createCancellationError(req: Request, shutdown: AbortSignal): Response {
  if (req.signal.aborted) {
    return createError(req, { status: 499, message: "Client disconnected", code: "client_disconnected" });
  }
  if (shutdown.aborted) {
    return createError(req, { status: 503, message: "Gateway is shutting down", code: "gateway_shutdown" });
  }
  return createError(req, { status: 504, message: "Request deadline exceeded", code: "upstream_timeout" });
}

function authenticate({ req, expectedHash, scheme }: { req: Request; expectedHash: Buffer; scheme: Provider["gatewayAuth"] }): boolean {
  const authorization = req.headers.get("authorization");
  const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
  let token = scheme === "x-gateway-token" ? req.headers.get("x-gateway-token") : bearer;
  if (scheme === "gemini") {
    const key = req.headers.get("x-goog-api-key");
    if ((key !== null && authorization !== null) || req.headers.has("x-api-key") || req.headers.has("x-gateway-token")) {
      return false;
    }
    token = key ?? bearer;
  }
  if (token === null || token === undefined) {
    return false;
  }
  const actualHash = createHash("sha256").update(token).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

async function readBody({ req, maxBodyBytes, signal, shutdown }: { req: Request; maxBodyBytes: number; signal: AbortSignal; shutdown: AbortSignal }): Promise<Buffer<ArrayBuffer> | Response> {
  if (Number(req.headers.get("content-length")) > maxBodyBytes) {
    return createError(req, { status: 413, message: "Request body is too large", code: "body_too_large" });
  }
  if (req.body === null) {
    return createError(req, { status: 400, message: "Request body is required", code: "unsupported_request" });
  }
  // Read the original Request: h11's size-limit module currently drops its AbortSignal.
  const reader = req.body.getReader();
  const cancel = (): void => { reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (signal.aborted) {
    cancel();
  }
  try {
    while (true) {
      const chunk = await reader.read().catch(() => undefined);
      if (signal.aborted) {
        return createCancellationError(req, shutdown);
      }
      if (chunk === undefined) {
        return createError(req, { status: 400, message: "Request body could not be read", code: "unsupported_request" });
      }
      if (chunk.done) {
        return Buffer.concat(chunks, size);
      }
      size += chunk.value.byteLength;
      if (size > maxBodyBytes) {
        await reader.cancel().catch(() => undefined);
        return createError(req, { status: 413, message: "Request body is too large", code: "body_too_large" });
      }
      chunks.push(chunk.value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function trackResponse(body: ReadableStream<Uint8Array>, options: { signal: AbortSignal; finish: () => void }): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let finished = false;
  let cancelling = false;
  let cancelled: Promise<void> | undefined;
  function finish(): void {
    if (finished) {
      return;
    }
    finished = true;
    options.signal.removeEventListener("abort", cancel);
    options.finish();
  }
  function cancel(): Promise<void> {
    if (!cancelling) {
      cancelling = true;
      cancelled = reader.cancel().catch(() => undefined).finally(finish);
    }
    return cancelled!;
  }
  options.signal.addEventListener("abort", cancel, { once: true });
  if (options.signal.aborted) {
    cancel();
  }
  return new ReadableStream({
    async pull(controller): Promise<void> {
      const chunk = await reader.read().catch(() => undefined);
      if (chunk === undefined) {
        controller.error(new Error("Response stream interrupted"));
        if (!cancelling) {
          finish();
        }
      } else if (chunk.done) {
        controller.close();
        if (!cancelling) {
          finish();
        }
      } else {
        controller.enqueue(chunk.value);
      }
    },
    async cancel(): Promise<void> {
      await cancel();
    },
  });
}

async function handleRequest(req: Request, options: Omit<Parameters<typeof forwardRequest>[1], "signal" | "expire"> & { requestTimeoutMs: number; maxInFlight: number }, lifecycle: Lifecycle): Promise<Response> {
  if (lifecycle.draining) {
    return createError(req, { status: 503, message: "Gateway is shutting down", code: "gateway_shutdown" });
  }
  if (lifecycle.active >= options.maxInFlight) {
    const response = createError(req, { status: 429, message: "Gateway is busy. Retry later", code: "gateway_busy" });
    response.headers.set("retry-after", "1");
    return response;
  }
  const leave = lifecycle.enter();
  const deadline = new AbortController();
  const expiresAt = performance.now() + options.requestTimeoutMs;
  const timer = setTimeout(() => deadline.abort(), options.requestTimeoutMs);
  const signal = AbortSignal.any([req.signal, lifecycle.signal, deadline.signal]);
  function expire(): void {
    if (performance.now() >= expiresAt) {
      deadline.abort();
    }
  }
  function finish(): void {
    clearTimeout(timer);
    leave();
  }
  let streaming = false;
  try {
    const response = await forwardRequest(req, { ...options, signal, expire });
    if (response.body === null) {
      return response;
    }
    const responseSignal = signal.aborted ? AbortSignal.any([req.signal, lifecycle.signal]) : signal;
    const body = trackResponse(response.body, { signal: responseSignal, finish });
    streaming = true;
    return new Response(body, { status: response.status, headers: response.headers });
  } finally {
    if (!streaming) {
      finish();
    }
  }
}

function streamResponse(body: ReadableStream<Uint8Array>, cancellation: AbortController): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  // Explicit cancellation is necessary when Bun has already sent response headers.
  return new ReadableStream({
    async pull(controller): Promise<void> {
      const chunk = await reader.read().catch(() => undefined);
      if (chunk === undefined) {
        controller.error(new Error("Upstream stream interrupted"));
        return;
      }
      if (chunk.done) {
        controller.close();
        return;
      }
      controller.enqueue(chunk.value);
    },
    async cancel(): Promise<void> {
      cancellation.abort();
      await reader.cancel().catch(() => undefined);
    },
  });
}

function checkSsePrefix(prefix: string): boolean | undefined {
  const lines = prefix.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === "" || line.startsWith(":")) {
      continue;
    }
    const complete = i < lines.length - 1;
    if (line.startsWith("event:")) {
      if (!complete) {
        return;
      }
      const event = line.slice(6).trim();
      if (event !== "error" && !event.startsWith("response.")) {
        return false;
      }
      continue;
    }
    if (line.startsWith("data:") && line.slice(5).trimStart().startsWith("{")) {
      return true;
    }
    if (complete) {
      return false;
    }
    return;
  }
  return;
}

async function recognizeSse(body: ReadableStream<Uint8Array<ArrayBuffer>>): Promise<ReadableStream<Uint8Array<ArrayBuffer>> | undefined> {
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  let recognized = false;
  while (bytes < 16384) {
    const chunk = await reader.read().catch(() => undefined);
    if (chunk === undefined || chunk.done) {
      break;
    }
    chunks.push(chunk.value);
    bytes += chunk.value.byteLength;
    const prefix = new TextDecoder().decode(Buffer.concat(chunks)).slice(0, 16384);
    const result = checkSsePrefix(prefix);
    if (result !== undefined) {
      recognized = result;
      break;
    }
  }
  if (!recognized) {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    return;
  }
  // Some real plan responses omit Content-Type. Recognize the framing and replay every byte.
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller): void {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
    },
    async pull(controller): Promise<void> {
      const chunk = await reader.read().catch(() => undefined);
      if (chunk === undefined) {
        controller.error(new Error("Upstream stream interrupted"));
        reader.releaseLock();
        return;
      }
      if (chunk.done) {
        controller.close();
        reader.releaseLock();
        return;
      }
      controller.enqueue(chunk.value);
    },
    async cancel(): Promise<void> {
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    },
  });
}

async function forwardRequest(req: Request, options: {
  upstreamOrigin: string;
  provider: Provider;
  route: ProviderRoute;
  maxBodyBytes: number;
  shutdown: AbortSignal;
  signal: AbortSignal;
  expire: () => void;
}): Promise<Response> {
  const signal = options.signal;
  if (signal.aborted) {
    return createCancellationError(req, options.shutdown);
  }
  const incoming = new URL(req.url);
  const invalid = options.provider.validateRequest(req);
  if (invalid !== undefined) {
    return createError(req, invalid);
  }
  let bytes: Buffer<ArrayBuffer> | undefined;
  if (options.route.method === "POST") {
    if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return createError(req, { status: 415, message: "Expected application/json", code: "unsupported_content" });
    }
    const body = await readBody({ req, maxBodyBytes: options.maxBodyBytes, signal, shutdown: options.shutdown });
    if (body instanceof Response) {
      return body;
    }
    const sanitized = await sanitizeBody({
      body, checkBody: options.route.checkBody,
      encoding: req.headers.get("content-encoding") ?? undefined, maxBodyBytes: options.maxBodyBytes,
    });
    options.expire();
    if (signal.aborted) {
      return createCancellationError(req, options.shutdown);
    }
    if ("status" in sanitized) {
      const code = sanitized.status === 413 ? "body_too_large" : sanitized.status === 415 ? "unsupported_content" : "unsupported_request";
      return createError(req, { ...sanitized, code });
    }
    bytes = sanitized.body;
  } else if (req.body !== null || req.headers.has("transfer-encoding") || Number(req.headers.get("content-length")) > 0) {
    return createError(req, { status: 400, message: "GET request body is not supported", code: "unsupported_request" });
  }

  // Only a matched route and provider-validated query reach the fixed origin.
  const upstream = new URL(options.upstreamOrigin);
  upstream.pathname = options.route.upstreamPath;
  upstream.search = incoming.search;
  options.expire();
  if (signal.aborted) {
    return createCancellationError(req, options.shutdown);
  }
  const cancellation = new AbortController();
  const headers = await options.provider.prepareRequest(req, signal);
  options.expire();
  if (signal.aborted) {
    return createCancellationError(req, options.shutdown);
  }
  if (!(headers instanceof Headers)) {
    return createError(req, headers);
  }
  const response = await fetch(upstream, {
    method: options.route.method,
    headers,
    body: bytes,
    redirect: "manual",
    signal: AbortSignal.any([signal, cancellation.signal]),
  }).catch(() => undefined);

  if (response === undefined) {
    if (signal.aborted) {
      return createCancellationError(req, options.shutdown);
    }
    return createError(req, { status: 502, message: "Upstream request failed", code: "upstream_error" });
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return createError(req, { status: 502, message: "Upstream redirects are not allowed", code: "upstream_error" });
  }
  let responseBody = response.body;
  const responseHeaders = options.provider.buildResponseHeaders(response);
  if (response.ok && options.route.responseType !== undefined) {
    const expected = options.route.responseType === "sse" ? "text/event-stream" : "application/json";
    let contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType === undefined && options.provider.id === "chatgpt" && options.route.responseType === "sse" && responseBody !== null) {
      responseBody = await recognizeSse(responseBody) ?? null;
      if (responseBody !== null) {
        contentType = expected;
        responseHeaders.set("content-type", expected);
      }
    }
    if (signal.aborted) {
      await responseBody?.cancel().catch(() => undefined);
      return createCancellationError(req, options.shutdown);
    }
    if (contentType !== expected || responseBody === null) {
      await responseBody?.cancel();
      return createError(req, { status: 502, message: "Unsupported upstream response format", code: "upstream_error" });
    }
  }

  return new Response(responseBody === null ? null : streamResponse(responseBody, cancellation), {
    status: response.status,
    headers: responseHeaders,
  });
}

export function startProxy(options: ProxyOptions): ProxyServer {
  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 8443;
  const directory = getChatGptAuthDirectory(options.chatGptAuthDirectory);
  if (!isAbsolute(directory)) {
    throw new ProxyConfigurationError("AINEP_AUTH_DIR must be an absolute path");
  }
  if (options.geminiApiKey === options.gatewayToken) {
    throw new ProxyConfigurationError("Gemini and gateway credentials must be distinct");
  }
  const providers = [createGeminiProvider(options.geminiApiKey), claudeProvider, createChatGptProvider({
    getAccessToken: options.chatGptAccessToken ?? ((signal) => getChatGptAccessToken({ directory, signal })),
  })];
  const maxBodyBytes = options.maxBodyBytes ?? 16 * 1024 * 1024;
  const requestTimeoutMs = options.requestTimeoutMs ?? 10 * 60 * 1000;
  const maxInFlight = options.maxInFlight ?? 16;
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) {
    throw new ProxyConfigurationError("GATEWAY_MAX_IN_FLIGHT must be a positive safe integer");
  }
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 2147483647) {
    throw new ProxyConfigurationError("GATEWAY_REQUEST_TIMEOUT_MS must be an integer between 1 and 2147483647");
  }
  const shutdownGraceMs = options.shutdownGraceMs ?? 25000;
  if (!checkGracePeriod(shutdownGraceMs)) {
    throw new ProxyConfigurationError("SHUTDOWN_GRACE_MS must be an integer between 0 and 600000");
  }
  const lifecycle = createLifecycle(shutdownGraceMs);

  if (!checkToken(options.gatewayToken)) {
    throw new ProxyConfigurationError("GATEWAY_TOKEN must contain at least 32 printable ASCII characters without spaces");
  }
  if (Bun.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new ProxyConfigurationError("TLS certificate verification must stay enabled");
  }
  if (!checkLoopback(hostname) && (!options.tls?.cert || !options.tls?.key)) {
    throw new ProxyConfigurationError("Non-loopback listeners require a TLS certificate and key");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new ProxyConfigurationError("Invalid port or body limit");
  }

  const gatewayHash = createHash("sha256").update(options.gatewayToken).digest();
  const h11 = new H11();
  type Destination = { provider: Provider; upstreamOrigin: string };
  type Match = Destination & { route: ProviderRoute };
  const routes = new Map<string, Match>();
  const dynamic: Destination[] = [];
  const matched = new WeakMap<Request, Match>();
  for (const id in options.upstreamOrigins) {
    if (!providers.some((provider) => provider.id === id)) {
      throw new ProxyConfigurationError("Unknown upstream provider override");
    }
  }
  h11.use(({ req }) => {
    const probe = createProbe(req, lifecycle.draining);
    if (probe !== undefined) {
      return probe;
    }
    const url = new URL(req.url);
    let match = routes.get(url.pathname);
    if (match === undefined) {
      for (const destination of dynamic) {
        const route = destination.provider.matchRoute!(url);
        if (route !== undefined) {
          match = { ...destination, route };
          break;
        }
      }
    }
    if (match !== undefined) {
      matched.set(req, match);
    }
    const scheme = match?.provider.gatewayAuth ?? (url.pathname.startsWith("/gemini/") ? "gemini" : undefined);
    const authorized = scheme === undefined
      ? authenticate({ req, expectedHash: gatewayHash, scheme: "x-gateway-token" }) || authenticate({ req, expectedHash: gatewayHash, scheme: "bearer" })
      : authenticate({ req, expectedHash: gatewayHash, scheme });
    if (!authorized) {
      return createError(req, { status: 401, message: "Unauthorized", code: "gateway_unauthorized" });
    }
    if (lifecycle.draining) {
      return createError(req, { status: 503, message: "Gateway is shutting down", code: "gateway_shutdown" });
    }
    if (match === undefined || req.method !== match.route.method) {
      return createError(req, { status: 404, message: "Route not supported" });
    }
    return handleRequest(req, {
      ...match, requestTimeoutMs, maxBodyBytes, maxInFlight, shutdown: lifecycle.signal,
    }, lifecycle);
  });
  for (const provider of providers) {
    const upstream = new URL(options.upstreamOrigins?.[provider.id] ?? provider.origin);
    if (upstream.username || upstream.password || upstream.pathname !== "/" || upstream.search || upstream.hash) {
      throw new ProxyConfigurationError("Upstream must be an origin without credentials, path, query or fragment");
    }
    if (upstream.protocol !== "https:" && !(upstream.protocol === "http:" && checkLoopback(upstream.hostname))) {
      throw new ProxyConfigurationError("Upstream must use HTTPS; HTTP is allowed only for a local test server");
    }
    const destination = { upstreamOrigin: upstream.origin, provider };
    if (provider.matchRoute) {
      dynamic.push(destination);
    }
    for (const route of provider.routes) {
      routes.set(route.path, { ...destination, route });
    }
  }
  h11.onNotFound = ({ req }) => createError(req, { status: 404, message: "Route not supported" });
  h11.onError = ({ req }) => createError(req, { status: 500, message: "Request could not be processed" });
  h11.ee.on("response", ({ req, res, ms }) => {
    if (options.closeConnections) {
      res.headers.set("connection", "close");
    }
    if (createProbe(req, false) !== undefined) {
      return;
    }
    const match = matched.get(req);
    options.log?.({ provider: match?.provider.id ?? "rejected", route: match?.route.name ?? "rejected", status: res.status, durationMs: Math.round(ms) });
  });

  const server = Bun.serve({
    development: false,
    hostname: options.hostname ?? "127.0.0.1", port: options.port ?? 8443, tls: options.tls,
    maxRequestBodySize: maxBodyBytes,
    idleTimeout: 60,
    ...createServer({ h11 }),
  });
  let stopping: Promise<void> | undefined;
  function drain(): Promise<void> {
    return lifecycle.shutdown(async (): Promise<void> => {});
  }
  return Object.assign(server, {
    drain,
    shutdown(): Promise<void> {
      if (stopping === undefined) {
        stopping = drain().then(async () => { await server.stop(lifecycle.signal.aborted); });
      }
      return stopping;
    },
  });
}
