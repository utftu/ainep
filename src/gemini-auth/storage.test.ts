import { expect, test } from "bun:test";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { type GeminiCredentials, getGeminiAuthDirectory, openGeminiStore } from "./storage.ts";

function createCredentials(): GeminiCredentials {
  return {
    version: 1, clientId: "fixture-public-client", subject: "fixture-subject",
    session: { accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: Date.now() + 3600000, scopes: ["fixture-scope"] },
  };
}

test("Gemini storage resolves an isolated child without reading or migrating ChatGPT credentials", () => {
  expect(getGeminiAuthDirectory()).toBe(join(homedir(), "apps", "ainep", "gemini"));
  expect(getGeminiAuthDirectory("/fixture/auth")).toBe("/fixture/auth/gemini");
  expect(() => getGeminiAuthDirectory("relative")).toThrow("absolute");
  expect(() => getGeminiAuthDirectory("")).toThrow("absolute");
});

test("Gemini store locks all operations, writes atomically and rejects use after close", async () => {
  const base = await mkdtemp(join(tmpdir(), "ainep-gemini-storage-"));
  const directory = join(base, "gemini");
  try {
    const store = await openGeminiStore(directory);
    await expect(openGeminiStore(directory)).rejects.toMatchObject({ code: "busy" });
    await store.save(createCredentials());
    expect((await readdir(directory)).sort()).toEqual(["credentials.json", "session.lock"]);
    await Promise.all([store.close(), store.close()]);
    await expect(store.save(createCredentials())).rejects.toMatchObject({ code: "storage" });
    await expect(store.clear()).rejects.toMatchObject({ code: "storage" });
    const next = await openGeminiStore(directory);
    expect(next.credentials).toMatchObject({ subject: "fixture-subject" });
    const previous = await readFile(join(directory, "credentials.json"), "utf8");
    await expect(next.save({ ...createCredentials(), session: { ...createCredentials().session, refreshToken: "" } })).rejects.toMatchObject({ code: "storage" });
    await expect(next.save({ ...createCredentials(), session: {
      ...createCredentials().session, accessToken: "\\".repeat(32768), refreshToken: "\\".repeat(32768),
    } })).rejects.toMatchObject({ code: "storage" });
    expect(await readFile(join(directory, "credentials.json"), "utf8")).toBe(previous);
    await next.clear();
    await next.close();
    expect(await readdir(directory)).toEqual([]);
    await writeFile(join(directory, "session.lock"), "fixture-stale-lock", { mode: 0o600 });
    await expect(openGeminiStore(directory)).rejects.toMatchObject({ code: "busy" });
    expect(await readFile(join(directory, "session.lock"), "utf8")).toBe("fixture-stale-lock");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("Gemini store rejects insecure directories, including a symlink auth root before creating a child", async () => {
  const base = await mkdtemp(join(tmpdir(), "ainep-gemini-storage-"));
  try {
    const shared = join(base, "shared");
    await mkdir(shared, { mode: 0o755 });
    await expect(openGeminiStore(join(shared, "gemini"))).rejects.toMatchObject({ code: "storage" });
    expect(await readdir(shared)).toEqual([]);
    const target = join(base, "target");
    await mkdir(target, { mode: 0o700 });
    const alias = join(base, "alias");
    await symlink(target, alias);
    await expect(openGeminiStore(join(alias, "gemini"))).rejects.toMatchObject({ code: "storage" });
    expect(await readdir(target)).toEqual([]);
    const directory = join(base, "gemini");
    await symlink(target, directory);
    await expect(openGeminiStore(directory)).rejects.toMatchObject({ code: "storage" });
    await expect(openGeminiStore("relative")).rejects.toMatchObject({ code: "storage" });
    await expect(openGeminiStore("/")).rejects.toMatchObject({ code: "storage" });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

for (const mode of ["symlink", "hardlink", "permissions", "directory", "fifo"] as const) {
  test(`Gemini store rejects a credential ${mode} without modifying its target`, async () => {
    const base = await mkdtemp(join(tmpdir(), "ainep-gemini-storage-"));
    const directory = join(base, "gemini");
    await mkdir(directory, { mode: 0o700 });
    const path = join(directory, "credentials.json");
    const target = join(base, "outside.json");
    const contents = JSON.stringify(createCredentials());
    try {
      await writeFile(target, contents, { mode: 0o600 });
      if (mode === "symlink") {
        await symlink(target, path);
      } else if (mode === "hardlink") {
        await link(target, path);
      } else if (mode === "directory") {
        await mkdir(path, { mode: 0o700 });
      } else if (mode === "fifo") {
        const child = Bun.spawn(["mkfifo", path], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        expect(await child.exited).toBe(0);
      } else {
        await writeFile(path, contents, { mode: 0o600 });
        await chmod(path, 0o644);
      }
      await expect(openGeminiStore(directory)).rejects.toMatchObject({ code: "storage" });
      expect(await readFile(target, "utf8")).toBe(contents);
      expect(await readdir(directory)).toEqual(["credentials.json"]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
}

test("Gemini store rejects malformed, oversized, invalid UTF-8 and unknown protocol fields, releasing the lock", async () => {
  const base = await mkdtemp(join(tmpdir(), "ainep-gemini-storage-"));
  const directory = join(base, "gemini");
  await mkdir(directory, { mode: 0o700 });
  const path = join(directory, "credentials.json");
  const fixture = createCredentials();
  const values = [
    "fixture-private-not-json", "x".repeat(128 * 1024 + 1),
    new Uint8Array([123, 34, 255, 34, 58, 49, 125]),
    JSON.stringify({ ...fixture, unexpectedProtocolField: true }),
    JSON.stringify({ ...fixture, session: { ...fixture.session, accessToken: null } }),
    JSON.stringify({ ...fixture, session: { ...fixture.session, expiresAt: 1.5 } }),
    JSON.stringify({ ...fixture, session: { ...fixture.session, scopes: [] } }),
    JSON.stringify([fixture]),
  ];
  try {
    for (const value of values) {
      await writeFile(path, value, { mode: 0o600 });
      const error = await openGeminiStore(directory).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: "storage" });
      expect(String(error)).not.toContain("fixture-private");
      expect(String(error)).not.toContain(base);
      expect(await readdir(directory)).toEqual(["credentials.json"]);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
