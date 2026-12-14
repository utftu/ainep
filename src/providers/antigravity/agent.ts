import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export class AgentLoginRequired extends Error {}

const settings = JSON.stringify({ permissions: { deny: [
  "command(*)", "unsandboxed(*)", "read_file(*)", "write_file(*)",
  "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)",
] } });

export async function* runTask(input: string, signal: AbortSignal, executable = "/usr/local/bin/agy"): AsyncGenerator<string> {
  const directory = await mkdtemp(join(tmpdir(), "ainep-task-"));
  try {
    signal.throwIfAborted();
    const child = spawn(executable, ["--input-format", "stream-json", "--output-format", "stream-json",
      "--disable-slash-commands", "--mode", "plan", "--settings", settings, "--log-file", "/dev/null"], {
      cwd: directory, detached: true, stdio: ["pipe", "pipe", "ignore"],
      env: { HOME: process.env.HOME, PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("error", () => resolve(null));
      child.once("close", resolve);
    });
    const stop = (): void => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          child.kill("SIGKILL");
        }
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      child.stdin.on("error", stop);
      child.stdin.end(JSON.stringify({ event: "user", message: { content: input } }) + "\n");
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let pending = "";
      let bytes = 0;
      let events = 0;
      let delivered = "";
      let result: string | undefined;
      // The final string is authoritative. Only agent text is eligible for client-visible deltas.
      for await (const chunk of child.stdout) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) {
          throw new Error("Agent output exceeded limit");
        }
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) {
            continue;
          }
          if (++events > 8192 || result !== undefined) {
            throw new Error("Unexpected agent event");
          }
          const event = JSON.parse(line);
          if (event.event === "step_update" && event.step_update?.step_type === "agent_response") {
            const delta = event.step_update.text_delta;
            if (typeof delta === "string" && delta.length > 0) {
              delivered += delta;
              yield delta;
            }
          } else if (event.event === "result") {
            if (event.result?.status === "ERROR" && event.result.error === "authentication failed or timed out") {
              throw new AgentLoginRequired();
            }
            if (event.result?.status !== "SUCCESS" || typeof event.result.response !== "string") {
              throw new Error("Agent task failed");
            }
            result = event.result.response;
          }
        }
      }
      pending += decoder.decode();
      if (pending.trim() || await exited !== 0 || !result || !result.startsWith(delivered)) {
        throw new Error("Incomplete agent response");
      }
      if (result.length > delivered.length) {
        yield result.slice(delivered.length);
      }
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      await exited;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
