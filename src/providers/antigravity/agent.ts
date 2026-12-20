import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";

import { runAcp } from "./acp/acp.ts";
import type { Continuation } from "./acp/sessions.ts";
import { AgentLoginRequired, type Task } from "./antigravity.ts";

const permissions = { deny: [
  "command(*)", "unsandboxed(*)", "read_file(*)", "write_file(*)",
  "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)",
] };

const execute = promisify(execFile);

export async function readCommand({ command, signal, executable = "/usr/local/bin/agy" }: {
  command: "usage" | "models"; signal: AbortSignal; executable?: string;
}): Promise<string> {
  signal.throwIfAborted();
  const args = command === "usage" ? ["usage", "--json"] : ["models"];
  const result = await execute(executable, args, {
    cwd: "/tmp", signal, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, encoding: "utf8",
    env: { HOME: process.env.HOME, PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
  }).catch((error: unknown) => {
    const { stderr } = error as { stderr?: string };
    if (stderr?.includes("Please sign in to view account usage") || stderr?.includes("Please sign in to view available models") ||
      stderr?.includes("Verify your account to continue")) {
      throw new AgentLoginRequired();
    }
    throw new Error("Antigravity command failed");
  });
  signal.throwIfAborted();
  return result.stdout;
}

async function* readLines(stream: Readable, limit: number): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let bytes = 0;
  let events = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) {
      throw new Error("Agent output exceeded limit");
    }
    const piece = decoder.decode(chunk, { stream: true });
    pending += piece;
    if (!piece.includes("\n")) {
      continue;
    }
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      if (++events > 8192) {
        throw new Error("Unexpected agent event");
      }
      yield line;
    }
  }
  if ((pending + decoder.decode()).trim()) {
    throw new Error("Incomplete agent event");
  }
}

export async function* runTask({ task, signal, continuation, executable = "/usr/local/bin/agy", home = process.env.HOME }: {
  task: Task; signal: AbortSignal; continuation?: Continuation; executable?: string; home?: string;
}): AsyncGenerator<string> {
  const directory = await mkdtemp(join(tmpdir(), "ainep-task-"));
  let profile: string | undefined;
  try {
    signal.throwIfAborted();
    if (!home) {
      throw new Error("Missing agent home");
    }
    const root = join(home, ".gemini", "antigravity-cli");
    await mkdir(root, { recursive: true, mode: 0o700 });
    profile = await mkdtemp(join(root, "ainep-"));
    await writeFile(join(profile, "settings.json"), JSON.stringify({
      permissions, agentMode: "plan", toolPermission: "strict", disableSlashCommands: true, allowNonWorkspaceAccess: false,
    }), { mode: 0o600 });
    const args = ["acp", "--stdio", "--include-default-customizations=false", "--cli_dir_name", basename(profile)];
    signal.throwIfAborted();
    const child = spawn(executable, [...args, "--log-file", "/dev/null"], {
      cwd: directory, detached: true, stdio: ["pipe", "pipe", "ignore"],
      env: { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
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
      yield* runAcp({
        input: task.input, model: task.model, cwd: directory, stdin: child.stdin, continuation,
        lines: readLines(child.stdout, 24 * 1024 * 1024),
      });
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      await exited;
    }
  } finally {
    await Promise.all([
      rm(directory, { recursive: true, force: true }),
      profile && rm(profile, { recursive: true, force: true }),
    ]);
  }
}
