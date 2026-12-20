import { validateChatGptRequest } from "../chatgpt/chatgpt.ts";
import type { Provider } from "../provider.ts";

export const codexPort = 8446;

export const codexProvider: Provider = {
  id: "codex", origin: `http://127.0.0.1:${codexPort}`, gatewayAuth: "bearer",
  routes: [{ name: "usage", method: "GET", path: "/chatgpt/v1/usage", upstreamPath: "/usage", responseType: "json" }],
  validateRequest: validateChatGptRequest,
  async prepareRequest() {
    // The worker has its own login. Neither gateway nor inference credentials cross this boundary.
    return new Headers({ accept: "application/json", "accept-encoding": "identity" });
  },
  buildResponseHeaders() {
    return new Headers({ "content-type": "application/json", "cache-control": "no-store" });
  },
};
