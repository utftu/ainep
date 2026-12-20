import { version } from "../../../package.json";

import { addWindow, type UsageGroup, type UsageGroups } from "../usage.ts";

export class CodexLoginRequired extends Error {}

type Window = { usedPercent: unknown; windowDurationMins: unknown; resetsAt: unknown };
type Snapshot = { limitId?: unknown; primary?: Window | null; secondary?: Window | null };

function parseLimits(result: { rateLimits?: Snapshot; rateLimitsByLimitId?: { codex?: Snapshot } }): UsageGroups {
  const snapshot = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
  if (!snapshot || (snapshot.limitId !== undefined && snapshot.limitId !== null && snapshot.limitId !== "codex")) {
    throw new Error("No Codex quota");
  }
  const codex: UsageGroup = { name: "Codex" };
  // A weekly-only account can report its weekly quota in primary.
  for (const window of [snapshot.primary, snapshot.secondary]) {
    if (window === null) {
      continue;
    }
    if (!window || typeof window.usedPercent !== "number" ||
      (window.windowDurationMins !== 300 && window.windowDurationMins !== 10080)) {
      throw new Error("Invalid Codex window");
    }
    addWindow({
      group: codex, key: window.windowDurationMins === 300 ? "five_hours" : "weekly",
      remaining: 100 - window.usedPercent, reset: window.resetsAt,
    });
  }
  if (!codex.five_hours && !codex.weekly) {
    throw new Error("No usage windows");
  }
  return { codex };
}

export async function readLimits(signal: AbortSignal, executable = "/usr/local/bin/codex"): Promise<UsageGroups> {
  signal.throwIfAborted();
  const child = Bun.spawn([executable, "app-server", "--listen", "stdio://", "-c", "analytics.enabled=false"], {
    cwd: "/tmp", stdin: "pipe", stdout: "pipe", stderr: "ignore",
    env: {
      HOME: "/home/bun", CODEX_HOME: "/home/bun/.codex", PATH: "/usr/local/bin:/usr/bin:/bin",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
    },
  });
  function stop(): void {
    child.kill("SIGKILL");
  }
  const reader = child.stdout.getReader();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const clientInfo = { name: "ainep", title: "ainep", version };
    child.stdin.write(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo, capabilities: { experimentalApi: true } } }) + "\n");
    await child.stdin.flush();
    let initialized = false;
    let pending = "";
    let size = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) {
        break;
      }
      size += chunk.length;
      if (size > 1024 * 1024) {
        throw new Error("Codex response too large");
      }
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const message = JSON.parse(line);
        if (typeof message.method === "string" && message.id === undefined) {
          continue;
        }
        if (message.id !== (initialized ? 2 : 1) || message.error || !message.result) {
          if (initialized && message.id === 2 && message.error?.message?.includes("authentication required")) {
            throw new CodexLoginRequired();
          }
          throw new Error("Unexpected Codex RPC response");
        }
        if (initialized) {
          return parseLimits(message.result);
        }
        initialized = true;
        child.stdin.write('{"method":"initialized"}\n');
        child.stdin.write('{"id":2,"method":"account/rateLimits/read","params":{"excludeResetCreditDetails":true}}\n');
        await child.stdin.flush();
      }
    }
    throw new Error("Codex exited without limits");
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    await reader.cancel().catch(() => undefined);
    await child.exited;
  }
}
