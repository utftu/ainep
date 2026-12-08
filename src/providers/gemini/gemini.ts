import type { Provider, ProviderError, ProviderRoute } from "../provider.ts";
import { checkGeminiRequest } from "./schema.ts";

const pathPattern = /^\/gemini\/(v1|v1beta)\/models\/([A-Za-z0-9][A-Za-z0-9._-]*):(generateContent|streamGenerateContent)$/;

function matchRoute(url: URL): ProviderRoute | undefined {
  const match = pathPattern.exec(url.pathname);
  if (!match) {
    return;
  }
  const version = match[1] === "v1" ? "v1" : "v1beta";
  const model = match[2]!;
  const name = match[3]!;
  return {
    method: "POST", path: url.pathname, name, upstreamPath: `/${version}/models/${model}:${name}`,
    responseType: url.searchParams.get("alt") === "sse" ? "sse" : "json",
    checkBody: (value) => checkGeminiRequest(value, version) &&
      (value.model === undefined || value.model === `models/${model}`),
  };
}

export function createGeminiProvider(apiKey?: string): Provider {
  return {
    id: "gemini", origin: "https://generativelanguage.googleapis.com", gatewayAuth: "gemini",
    routes: [], matchRoute,
    validateRequest(req): ProviderError | undefined {
      const url = new URL(req.url);
      if (url.search && url.search !== "?alt=json" &&
        !(url.pathname.endsWith(":streamGenerateContent") && url.search === "?alt=sse")) {
        return { status: 400, message: "Unsupported Gemini query parameter." };
      }
    },
    async prepareRequest(req): Promise<Headers | ProviderError> {
      if (!apiKey || !/^[!-~]+$/.test(apiKey) || apiKey.includes(",")) {
        return { status: 503, message: "Gemini API key is not configured on the gateway." };
      }
      return new Headers({
        "x-goog-api-key": apiKey, "content-type": "application/json", "accept-encoding": "identity",
        accept: new URL(req.url).search === "?alt=sse" ? "text/event-stream" : "application/json",
      });
    },
    buildResponseHeaders(response): Headers {
      const headers = new Headers({ "cache-control": "no-store" });
      for (const name of ["content-type", "retry-after", "x-goog-request-id"]) {
        const value = response.headers.get(name);
        if (value !== null) {
          headers.set(name, value);
        }
      }
      return headers;
    },
  };
}

const errorNames: Record<number, string> = {
  400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 404: "NOT_FOUND",
  413: "RESOURCE_EXHAUSTED", 415: "INVALID_ARGUMENT", 429: "RESOURCE_EXHAUSTED",
  499: "CANCELLED", 502: "UNAVAILABLE", 503: "UNAVAILABLE", 504: "DEADLINE_EXCEEDED",
};

export function createGeminiError({ status, message }: ProviderError): Response {
  return Response.json({ error: { code: status, message, status: errorNames[status] ?? "INTERNAL" } }, {
    status, headers: { "cache-control": "no-store" },
  });
}
