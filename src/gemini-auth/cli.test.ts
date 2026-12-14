import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openGeminiStore } from "./storage.ts";

async function runCli(options: { base: string; args: string[]; env?: Record<string, string> }): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../proxy/main.ts"), ...options.args], {
    cwd: options.base, env: { AINEP_AUTH_DIR: options.base, ...options.env },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

test("Gemini CLI status/logout require no gateway token, keep private output and use only the Gemini child", async () => {
  const base = await mkdtemp(join(tmpdir(), "ainep-gemini-cli-"));
  try {
    await writeFile(join(base, "credentials.json"), "fixture-chatgpt-private", { mode: 0o600 });
    for (const command of ["status", "logout"]) {
      const result = await runCli({ base, args: [command, "gemini"] });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("signed out");
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toContain(base);
      expect(result.stdout).not.toContain("fixture-chatgpt");
    }
    expect((await readdir(base)).sort()).toEqual(["credentials.json", "gemini"]);
    const store = await openGeminiStore(join(base, "gemini"));
    await store.save({
      version: 1, clientId: "fixture-client-id", subject: "fixture-private-subject",
      session: { accessToken: "fixture-private-access", refreshToken: "fixture-private-refresh", expiresAt: 1, scopes: ["fixture-scope"] },
    });
    await store.close();
    const result = await runCli({ base, args: ["status", "gemini"] });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("access token expired");
    expect(result.stdout).toContain("subscription access has not been checked");
    expect(result.stdout).not.toContain("fixture-private");
    expect(result.stdout).not.toContain(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("Gemini CLI rejects disabled TLS, relative storage and malformed files without exposing credentials", async () => {
  const base = await mkdtemp(join(tmpdir(), "ainep-gemini-cli-"));
  try {
    const tls = await runCli({ base, args: ["login", "gemini"], env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } });
    expect(tls.code).toBe(1);
    expect(tls.stderr).toContain("verification must stay enabled");
    expect(await readdir(base)).toEqual([]);
    const unconfigured = await runCli({ base, args: ["login", "gemini"], env: { GEMINI_OAUTH_CLIENT_SECRET: "", GEMINI_OAUTH_CLIENT_ID: "fixture-private-id" } });
    expect(unconfigured.code).toBe(1);
    expect(unconfigured.stderr).toContain("GEMINI_OAUTH_CLIENT_SECRET");
    expect(unconfigured.stderr).not.toContain("fixture-private-id");
    expect(await readdir(base)).toEqual([]);
    const relative = await runCli({ base, args: ["status", "gemini"], env: { AINEP_AUTH_DIR: "fixture-private-relative-path" } });
    expect(relative.code).toBe(1);
    expect(relative.stderr).not.toContain("fixture-private");
    await runCli({ base, args: ["status", "gemini"] });
    await writeFile(join(base, "gemini", "credentials.json"), "fixture-private-invalid-json", { mode: 0o600 });
    const malformed = await runCli({ base, args: ["status", "gemini"] });
    expect(malformed.code).toBe(1);
    expect(malformed.stderr).not.toContain("fixture-private");
    expect(malformed.stderr).not.toContain(base);
    expect(malformed.stderr).toContain("protected Gemini storage");
    expect(await readdir(join(base, "gemini"))).toEqual(["credentials.json"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("Gemini CLI help distinguishes experimental OAuth from Antigravity tasks and unsupported arguments never start login", async () => {
  const base = await mkdtemp(join(tmpdir(), "ainep-gemini-cli-"));
  try {
    const help = await runCli({ base, args: ["--help"] });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("login <chatgpt|gemini>");
    expect(help.stdout).toContain("localhost:51121/oauth-callback");
    expect(help.stdout).toContain("/antigravity/openai/v1/responses");
    expect(help.stdout).not.toContain("GEMINI_API_KEY");
    for (const args of [["login", "gemini", "extra"], ["login", "unrecognized-provider"]]) {
      const result = await runCli({ base, args });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Unsupported arguments");
    }
    expect(await readdir(base)).toEqual([]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("Gemini login cancellation through SIGTERM closes listeners and releases the process lock", async () => {
  const base = await mkdtemp(join(tmpdir(), "ainep-gemini-signal-"));
  const directory = join(base, "gemini");
  const source = `
    const { startGeminiLogin } = await import(process.env.GEMINI_FIXTURE_MODULE);
    const cancellation = new AbortController();
    process.on("SIGTERM", () => cancellation.abort());
    const login = await startGeminiLogin({
      client: { id: "fixture-client-id", secret: "fixture-client-secret" },
      directory: process.env.GEMINI_FIXTURE_DIRECTORY, port: 0, signal: cancellation.signal,
      request: async () => { throw new Error("Unexpected fixture network request"); },
    });
    console.log("fixture-ready");
    await login.completed;
    await login.close();
  `;
  const child = Bun.spawn([process.execPath, "--eval", source], {
    cwd: base, env: { GEMINI_FIXTURE_MODULE: join(import.meta.dir, "gemini-auth.ts"), GEMINI_FIXTURE_DIRECTORY: directory },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  try {
    const reader = child.stdout.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("fixture-ready");
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe("");
    await reader.cancel();
    expect(await readdir(directory)).toEqual([]);
    const store = await openGeminiStore(directory);
    await store.close();
  } finally {
    child.kill();
    await child.exited;
    await rm(base, { recursive: true, force: true });
  }
});
