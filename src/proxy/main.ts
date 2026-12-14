#!/usr/bin/env bun
import { readFileSync } from "node:fs";

import { version } from "../../package.json";

import { runChatGptAuth } from "../chatgpt-auth/cli.ts";
import { ChatGptAuthError, getChatGptAuthDirectory } from "../chatgpt-auth/storage.ts";
import { ConnectConfigurationError, startConnectProxy } from "../connect/connect.ts";
import { startGateway } from "../gateway/gateway.ts";
import { runGeminiAuth } from "../gemini-auth/cli.ts";
import { GeminiAuthError } from "../gemini-auth/storage.ts";
import { startWorker } from "../providers/antigravity/worker.ts";
import { RunConfigurationError, runClaude } from "../run/run.ts";

import { ProxyConfigurationError } from "./proxy.ts";

function readTlsFile(path: string, variable: string): Buffer {
  try {
    return readFileSync(path);
  } catch {
    throw new ProxyConfigurationError(`Cannot read ${variable}. Check the file path and permissions.`);
  }
}

function handleShutdown(server: { shutdown: () => Promise<void> }): void {
  let stopping = false;
  const stop = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    server.shutdown().catch(() => {
      console.error("Gateway shutdown failed. Check storage and listener permissions.");
      process.exitCode = 1;
    }).finally(() => {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(`Usage: ainep [connect | run claude [args...] | login <chatgpt|gemini> | logout <chatgpt|gemini> | status <chatgpt|gemini> | --help | --version]

Start the gateway. Available providers: /claude, /chatgpt and /antigravity/openai
Antigravity worker (pod loopback only): ainep antigravity-worker

Configure Claude Code: ANTHROPIC_BASE_URL=https://your-gateway/claude

Environment variables:
  GATEWAY_TOKEN   Required gateway access token (at least 32 characters)
  GATEWAY_HOST    Listener address (default: 127.0.0.1)
  GATEWAY_PORT    Listener port (default: 8443; connect: 8444)
  TLS_CERT_FILE  TLS certificate path (required for non-loopback listeners)
  TLS_KEY_FILE   TLS private key path (required for non-loopback listeners)
  SHUTDOWN_GRACE_MS  Grace period before cancellation (default: 25000)
  GATEWAY_MAX_IN_FLIGHT  Concurrent API requests across providers (default: 16)
  GATEWAY_REQUEST_TIMEOUT_MS  Full API request deadline (default: 600000)

Health probes: GET/HEAD /ping (pong), /ready ([] or 503 ["shutdown"]).

The default gateway serves API and authenticated CONNECT tunnels on the same listener.
The connect command is available for a standalone CONNECT listener.
Proxy username: ainep; password: GATEWAY_TOKEN. Requires Bun >=1.3.0.

Client launcher: ainep run claude [args...]
  GATEWAY_URL       Required API gateway origin, without /claude
  CONNECT_PROXY_URL Optional CONNECT origin override (default: GATEWAY_URL)
  GATEWAY_TOKEN     Required shared gateway token
HTTPS required except on loopback. Settings apply only to the child process.
Claude must be installed in PATH. Arguments and terminal are passed through.

ChatGPT authorization: ainep login chatgpt | logout chatgpt | status chatgpt
  AINEP_AUTH_DIR Absolute private storage directory (default: ~/apps/ainep)
Login opens a loopback page for browser authorization. No GATEWAY_TOKEN required.
ChatGPT API: GET /chatgpt/v1/models, POST /chatgpt/v1/responses
Client Authorization: Bearer GATEWAY_TOKEN. OpenAI OAuth stays on the server.

Experimental Gemini authorization: ainep login gemini | logout gemini | status gemini
  Storage: AINEP_AUTH_DIR/gemini (default: ~/apps/ainep/gemini)
  Login callback: http://localhost:51121/oauth-callback; browser opens a local landing page.
No GATEWAY_TOKEN required. Logout is local only. Subscription access is unverified.
Antigravity tasks: POST /antigravity/openai/v1/responses. Sign in with agy acp --login in the worker container.`);
    return;
  }
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
    console.log(version);
    return;
  }
  if (args.length === 1 && args[0] === "antigravity-worker") {
    const worker = startWorker();
    process.once("SIGTERM", () => void worker.stop());
    process.once("SIGINT", () => void worker.stop());
    return;
  }
  if (args[0] === "run" && args[1] === "claude") {
    process.exitCode = await runClaude(args.slice(2), Bun.env);
    return;
  }
  if (args.length === 2 && ["login", "logout", "status"].includes(args[0]!) && args[1] === "chatgpt") {
    // Keep raw filesystem/network failures out of CLI diagnostics, including private paths.
    process.exitCode = await runChatGptAuth(args[0]!, Bun.env).catch((error: unknown) => {
      console.error(error instanceof ChatGptAuthError ? error.message : "ChatGPT authentication failed. Check protected storage and retry.");
      return 1;
    });
    return;
  }
  if (args.length === 2 && ["login", "logout", "status"].includes(args[0]!) && args[1] === "gemini") {
    process.exitCode = await runGeminiAuth(args[0]!, Bun.env).catch((error: unknown) => {
      console.error(error instanceof GeminiAuthError ? error.message : "Gemini authentication failed. Check protected storage and retry.");
      return 1;
    });
    return;
  }
  if (args.length !== 0 && !(args.length === 1 && args[0] === "connect")) {
    console.error("Unsupported arguments. Run ainep --help.");
    process.exitCode = 1;
    return;
  }

  if (!Bun.env.GATEWAY_TOKEN) {
    throw new ProxyConfigurationError("GATEWAY_TOKEN is required. Generate one with: openssl rand -hex 32. Set it in the environment or a .env file in the working directory.");
  }
  const cert = Bun.env.TLS_CERT_FILE;
  const key = Bun.env.TLS_KEY_FILE;
  if ((cert === undefined) !== (key === undefined)) {
    throw new ProxyConfigurationError("TLS_CERT_FILE and TLS_KEY_FILE must be set together");
  }

  const tls = cert !== undefined && key !== undefined ? { cert: readTlsFile(cert, "TLS_CERT_FILE"), key: readTlsFile(key, "TLS_KEY_FILE") } : undefined;
  if (args[0] === "connect") {
    const server = await startConnectProxy({
      gatewayToken: Bun.env.GATEWAY_TOKEN!,
      hostname: Bun.env.GATEWAY_HOST ?? "127.0.0.1",
      port: Number(Bun.env.GATEWAY_PORT ?? "8444"),
      tls,
      shutdownGraceMs: Number(Bun.env.SHUTDOWN_GRACE_MS ?? "25000"),
    });
    handleShutdown(server);
    console.log(`CONNECT proxy listening on ${server.url}`);
    return;
  }
  const server = await startGateway({
    gatewayToken: Bun.env.GATEWAY_TOKEN ?? "",
    hostname: Bun.env.GATEWAY_HOST ?? "127.0.0.1",
    port: Number(Bun.env.GATEWAY_PORT ?? "8443"),
    tls,
    chatGptAuthDirectory: getChatGptAuthDirectory(Bun.env.AINEP_AUTH_DIR),
    log: (event) => console.log(JSON.stringify(event)),
    shutdownGraceMs: Number(Bun.env.SHUTDOWN_GRACE_MS ?? "25000"),
    maxInFlight: Number(Bun.env.GATEWAY_MAX_IN_FLIGHT ?? "16"),
    requestTimeoutMs: Number(Bun.env.GATEWAY_REQUEST_TIMEOUT_MS ?? "600000"),
  });
  handleShutdown(server);
  console.log(`Proxy listening on ${server.url.origin}`);
}

try {
  await main();
} catch (error) {
  // Startup failures must not dump environment values or secret file contents.
  if (error instanceof RunConfigurationError) {
    console.error(`Client startup failed: ${error.message}`);
  } else if (error instanceof ProxyConfigurationError || error instanceof ConnectConfigurationError) {
    console.error(`Proxy startup failed: ${error.message}`);
  } else if ((error as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
    console.error("Proxy startup failed: GATEWAY_PORT is already in use. Choose another port.");
  } else {
    console.error("Proxy startup failed. Check listener permissions and TLS certificate/key validity. Run ainep --help for configuration.");
  }
  process.exitCode = 1;
}
