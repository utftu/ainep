import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function startCli(options: { directory: string; command: string; env?: Record<string, string> }): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  return Bun.spawn([process.execPath, join(import.meta.dir, "../proxy/main.ts"), options.command, "chatgpt"], {
    cwd: options.directory,
    env: { AINEP_AUTH_DIR: options.directory, ...options.env },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
}

test("ChatGPT CLI status and logout work without a gateway token and never print private paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainep-auth-cli-"));
  try {
    for (const command of ["status", "logout"]) {
      const child = startCli({ directory, command });
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect(code).toBe(0);
      expect(stdout).toContain("signed out");
      expect(stderr).toBe("");
      expect(stdout).not.toContain(directory);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("ChatGPT CLI rejects disabled TLS and malformed credentials without exposing their content", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainep-auth-cli-"));
  try {
    const unsafe = startCli({ directory, command: "login", env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } });
    expect(await unsafe.exited).toBe(1);
    expect(await new Response(unsafe.stderr).text()).toContain("verification must stay enabled");
    await writeFile(join(directory, "credentials.json"), "fixture-private-token-and-invalid-json", { mode: 0o600 });
    const malformed = startCli({ directory, command: "status" });
    expect(await malformed.exited).toBe(1);
    const stderr = await new Response(malformed.stderr).text();
    expect(stderr).not.toContain("fixture-private");
    expect(stderr).not.toContain(directory);
    expect(stderr).toContain("Check protected storage");
    expect((await readdir(directory)).sort()).toEqual(["credentials.json", "host.json"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
