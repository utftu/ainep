import { ChatGptAuthError, type ChatGptAuthErrorCode } from "../../chatgpt-auth/storage.ts";
import type { Provider, ProviderError } from "../provider.ts";

import { checkChatGptRequest } from "./schema.ts";

export type ChatGptTokenSource = (signal: AbortSignal) => Promise<string>;

const authErrors: Record<ChatGptAuthErrorCode, { code: string; message: string }> = {
  required: { code: "chatgpt_auth_required", message: "ChatGPT authorization is required." },
  plan_disabled: { code: "chatgpt_plan_disabled", message: "ChatGPT plan usage is not enabled." },
  busy: { code: "chatgpt_auth_busy", message: "ChatGPT authorization storage is busy. Retry later." },
  storage: { code: "chatgpt_auth_storage_error", message: "ChatGPT authorization storage is unavailable." },
  unavailable: { code: "chatgpt_auth_unavailable", message: "ChatGPT authorization is temporarily unavailable." },
};

function formatAuthError(error: unknown): ProviderError {
  const reason = error instanceof ChatGptAuthError ? authErrors[error.code] : authErrors.unavailable;
  return { status: 503, ...reason };
}

function checkToken(token: string): boolean {
  if (token.length === 0 || token.length > 32768) {
    return false;
  }
  for (const char of token) {
    if (char.charCodeAt(0) <= 32 || char.charCodeAt(0) >= 127 || char === ",") {
      return false;
    }
  }
  return true;
}

export function validateChatGptRequest(req: Request): ProviderError | undefined {
  if (req.headers.has("x-api-key") || req.headers.has("x-gateway-token")) {
    return { status: 401, code: "gateway_unauthorized", message: "Use only the gateway Bearer credential." };
  }
  const beta = req.headers.get("openai-beta");
  if (beta !== null && (req.method !== "POST" || beta !== "responses_multi_agent=v1")) {
    return { status: 400, code: "unsupported_request", message: "Unsupported OpenAI beta header." };
  }
  if (new URL(req.url).search !== "") {
    return { status: 400, code: "unsupported_request", message: "Query parameters are not supported." };
  }
  return;
}

const subscriptionHeaders = new Set([
  "x-codex-primary-used-percent", "x-codex-primary-window-minutes", "x-codex-primary-reset-at",
  "x-codex-secondary-used-percent", "x-codex-secondary-window-minutes", "x-codex-secondary-reset-at",
]);

function buildResponseHeaders(response: Response): Headers {
  const headers = new Headers({ "cache-control": "no-store" });
  for (const [name, value] of response.headers) {
    if (["content-type", "x-request-id", "retry-after"].includes(name) || name.startsWith("x-ratelimit-") || subscriptionHeaders.has(name)) {
      headers.set(name, value);
    }
  }
  return headers;
}

export function createChatGptProvider(options: { getAccessToken: ChatGptTokenSource }): Provider {
  return {
    id: "chatgpt", origin: "https://api.openai.com", gatewayAuth: "bearer",
    routes: [
      { name: "models", method: "GET", path: "/chatgpt/v1/models", upstreamPath: "/v1/models", responseType: "json" },
      { name: "responses", method: "POST", path: "/chatgpt/v1/responses", upstreamPath: "/v1/responses", responseType: "sse", checkBody: checkChatGptRequest },
    ],
    validateRequest: validateChatGptRequest,
    async prepareRequest(req, signal): Promise<Headers | ProviderError> {
      const token = await options.getAccessToken(signal).catch(formatAuthError);
      if (typeof token !== "string") {
        return token;
      }
      if (!checkToken(token) || token === req.headers.get("authorization")?.slice(7)) {
        return { status: 503, ...authErrors.storage };
      }
      // Build fresh headers: the caller's gateway credential never becomes provider OAuth.
      const headers = new Headers({
        authorization: `Bearer ${token}`, accept: req.method === "POST" ? "text/event-stream" : "application/json", "accept-encoding": "identity",
      });
      if (req.method === "POST") {
        headers.set("content-type", "application/json");
        if (req.headers.get("openai-beta") === "responses_multi_agent=v1") {
          headers.set("openai-beta", "responses_multi_agent=v1");
        }
      }
      return headers;
    },
    buildResponseHeaders,
  };
}
