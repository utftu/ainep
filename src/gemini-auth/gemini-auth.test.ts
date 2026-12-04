import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createGeminiFixture, signInGemini } from "./fixture.ts";
import { getGeminiAccessToken, getGeminiStatus, logoutGemini, startGeminiLogin } from "./gemini-auth.ts";
import { openGeminiStore } from "./storage.ts";

test("Gemini login uses independent state/PKCE, fixed Google endpoints, verified account and a private separate store", async () => {
  const fixture = await createGeminiFixture();
  try {
    await writeFile(join(fixture.base, "credentials.json"), "fixture-chatgpt-credentials-untouched", { mode: 0o600 });
    const attempt = await fixture.authorize();
    expect(attempt.authorization.origin).toBe("https://accounts.google.com");
    expect(attempt.authorization.pathname).toBe("/o/oauth2/v2/auth");
    expect(attempt.authorization.searchParams.get("client_id")).toBe("fixture-client-id");
    expect(attempt.authorization.searchParams.get("access_type")).toBe("offline");
    expect(attempt.authorization.searchParams.get("prompt")).toBe("consent");
    expect(attempt.authorization.searchParams.get("code_challenge_method")).toBe("S256");
    expect(attempt.authorization.searchParams.get("state")).toHaveLength(43);
    expect(attempt.authorization.searchParams.get("scope")?.split(" ")).toHaveLength(6);
    const redirect = new URL(attempt.authorization.searchParams.get("redirect_uri")!);
    expect(redirect.hostname).toBe("localhost");
    expect(redirect.pathname).toBe("/oauth-callback");
    const page = await fetch(attempt.login.url);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain("Continue with Google");
    expect((await attempt.callback()).status).toBe(200);
    expect(await attempt.login.completed).toEqual({ success: true });
    await attempt.login.close();
    const exchange = fixture.calls[0]!;
    expect(exchange.form.get("grant_type")).toBe("authorization_code");
    expect(exchange.form.get("redirect_uri")).toBe(redirect.href);
    expect(createHash("sha256").update(exchange.form.get("code_verifier")!).digest("base64url"))
      .toBe(attempt.authorization.searchParams.get("code_challenge")!);
    expect(exchange.form.get("code_verifier")).not.toBe(attempt.authorization.searchParams.get("state"));
    expect(attempt.authorization.href).not.toContain(exchange.form.get("code_verifier")!);
    expect(fixture.calls[1]!.authorization).toBe("Bearer fixture-access-original");
    expect((await fixture.credentials()).subject).toBe("fixture-google-subject");
    expect((await stat(fixture.options.directory)).mode & 0o7777).toBe(0o700);
    expect((await stat(join(fixture.options.directory, "credentials.json"))).mode & 0o7777).toBe(0o600);
    expect(await readdir(fixture.options.directory)).toEqual(["credentials.json"]);
    expect(await readFile(join(fixture.base, "credentials.json"), "utf8")).toBe("fixture-chatgpt-credentials-untouched");
    const calls = fixture.calls.length;
    expect(await getGeminiAccessToken(fixture.options)).toBe("fixture-access-original");
    expect(await getGeminiStatus(fixture.options)).toMatchObject({ signedIn: true, expired: false, antigravityAccess: "unverified" });
    expect(fixture.calls).toHaveLength(calls);
  } finally {
    await fixture.close();
  }
});

test("Gemini callback rejects bad host, method, path, duplicate parameters, issuer and state without consuming the attempt", async () => {
  const fixture = await createGeminiFixture();
  try {
    const attempt = await fixture.authorize();
    expect((await attempt.callback({ state: "wrong-state" })).status).toBe(400);
    expect((await attempt.callback({ iss: "https://untrusted.invalid" })).status).toBe(400);
    expect((await attempt.callback({ unknown_protocol_field: "fixture" })).status).toBe(400);
    expect((await fetch(new URL("/oauth-callback/extra", attempt.login.url))).status).toBe(400);
    expect((await fetch(attempt.callbackUrl, { method: "POST", body: "fixture" })).status).toBe(400);
    expect((await fetch(attempt.login.url, { headers: { host: "untrusted.invalid" } })).status).toBe(400);
    expect((await fetch(`${attempt.login.url}/authorize?redirect_uri=https://untrusted.invalid`)).status).toBe(400);
    for (const name of ["state", "code", "scope"]) {
      const url = new URL(attempt.callbackUrl);
      url.search = new URLSearchParams({ state: attempt.authorization.searchParams.get("state")!, code: "fixture", scope: "fixture" }).toString();
      url.searchParams.append(name, "duplicate");
      expect((await fetch(url)).status).toBe(400);
    }
    expect(fixture.calls).toHaveLength(0);
    expect((await attempt.callback()).status).toBe(200);
    expect((await attempt.callback()).status).toBe(409);
    expect((await fetch(`${attempt.login.url}/authorize`)).status).toBe(409);
    await attempt.login.close();
  } finally {
    await fixture.close();
  }
});

test("Gemini callback accepts Google's normal optional fields and localhost authority", async () => {
  const fixture = await createGeminiFixture();
  try {
    const attempt = await fixture.authorize();
    const callback = new URL(attempt.authorization.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: attempt.authorization.searchParams.get("state")!, code: "fixture", authuser: "0", scope: "fixture", prompt: "consent", iss: "https://accounts.google.com" }).toString();
    expect((await fetch(callback)).status).toBe(200);
    expect(await attempt.login.completed).toEqual({ success: true });
    await attempt.login.close();
  } finally {
    await fixture.close();
  }
});

test("Gemini denied authorization consumes no token request and cancellation releases its lock", async () => {
  const fixture = await createGeminiFixture();
  try {
    const denied = await fixture.authorize();
    const callback = new URL(denied.callbackUrl);
    callback.search = new URLSearchParams({ state: denied.authorization.searchParams.get("state")!, error: "access_denied", error_description: "fixture-private-message" }).toString();
    const response = await fetch(callback);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("fixture-private");
    expect((await denied.login.completed).success).toBe(false);
    await denied.login.close();
    expect(fixture.calls).toHaveLength(0);
    const cancelled = await fixture.authorize();
    await Promise.all([cancelled.login.close(), cancelled.login.close()]);
    expect((await cancelled.login.completed).success).toBe(false);
    expect(await readdir(fixture.options.directory)).toEqual([]);
    expect(await getGeminiStatus(fixture.options)).toMatchObject({ signedIn: false });
    await expect(getGeminiAccessToken(fixture.options)).rejects.toMatchObject({ code: "required" });
  } finally {
    await fixture.close();
  }
});

test("Gemini accepts an omitted unchanged scope but never reuses a prior login's refresh token", async () => {
  const fixture = await createGeminiFixture();
  try {
    fixture.configure({ tokens: { scope: undefined } });
    await signInGemini(fixture);
    const saved = await fixture.credentials();
    expect(saved.session.scopes).toHaveLength(6);
    fixture.configure({ tokens: { refresh_token: undefined } });
    const attempt = await fixture.authorize();
    expect((await attempt.callback()).status).toBe(400);
    expect((await attempt.login.completed).success).toBe(false);
    await attempt.login.close();
    expect(await fixture.credentials()).toEqual(saved);
  } finally {
    await fixture.close();
  }
});

for (const [name, configuration] of [
  ["absent refresh token", { tokens: { refresh_token: undefined } }],
  ["whitespace in access token", { tokens: { access_token: "fixture private" } }],
  ["null refresh token", { tokens: { refresh_token: null } }],
  ["missing required scope", { tokens: { scope: "https://www.googleapis.com/auth/userinfo.email" } }],
  ["non-Bearer token", { tokens: { token_type: "DPoP" } }],
  ["invalid lifetime", { tokens: { expires_in: -1 } }],
  ["missing account identity", { identity: { id: undefined } }],
  ["userinfo rejection", { identityStatus: 401 }],
  ["token redirect", { redirect: true }],
  ["userinfo redirect", { redirect: true, specialPath: "/userinfo" }],
  ["oversized response", { oversized: true }],
  ["invalid JSON", { malformed: true }],
  ["invalid UTF-8", { badUtf8: true }],
] as const) {
  test(`Gemini login rejects ${name} and retains no unverified credentials`, async () => {
    const fixture = await createGeminiFixture();
    try {
      fixture.configure(configuration);
      const attempt = await fixture.authorize();
      expect((await attempt.callback()).status).toBe(400);
      const result = await attempt.login.completed;
      expect(result.success).toBe(false);
      expect(JSON.stringify(result)).not.toContain("fixture-private");
      await attempt.login.close();
      expect(await readdir(fixture.options.directory)).toEqual([]);
    } finally {
      await fixture.close();
    }
  });
}

test("Gemini re-login never mixes a new account with an existing grant and keeps a valid old session on failure", async () => {
  const fixture = await createGeminiFixture();
  try {
    await signInGemini(fixture);
    const saved = await fixture.credentials();
    fixture.configure({ identity: { id: "fixture-different-subject" } });
    const attempt = await fixture.authorize();
    await attempt.callback();
    expect((await attempt.login.completed).success).toBe(false);
    await attempt.login.close();
    expect(await fixture.credentials()).toEqual(saved);
    await logoutGemini(fixture.options);
    await signInGemini(fixture);
    expect((await fixture.credentials()).subject).toBe("fixture-different-subject");
  } finally {
    await fixture.close();
  }
});

test("Gemini refresh preserves an unchanged refresh token, supports rotation and checks account identity", async () => {
  const fixture = await createGeminiFixture();
  try {
    await signInGemini(fixture);
    await fixture.expire();
    fixture.configure({ refreshed: { scope: undefined } });
    expect(await getGeminiAccessToken(fixture.options)).toBe("fixture-access-refreshed");
    expect((await fixture.credentials()).session.refreshToken).toBe("fixture-refresh-original");
    const refresh = fixture.calls.find((call) => call.form.get("grant_type") === "refresh_token")!;
    expect(refresh.form.get("refresh_token")).toBe("fixture-refresh-original");
    expect(refresh.form.has("code_verifier")).toBe(false);
    await fixture.expire();
    fixture.configure({ refreshed: { refresh_token: "fixture-refresh-rotated" } });
    await getGeminiAccessToken(fixture.options);
    expect((await fixture.credentials()).session.refreshToken).toBe("fixture-refresh-rotated");
    await fixture.expire();
    const saved = await fixture.credentials();
    fixture.configure({ identity: { id: "fixture-different-subject" } });
    await expect(getGeminiAccessToken(fixture.options)).rejects.toThrow("identity did not match");
    expect(await fixture.credentials()).toEqual(saved);
  } finally {
    await fixture.close();
  }
});

test("Gemini refresh retains storage on transient errors and clears only a terminal invalid grant", async () => {
  const fixture = await createGeminiFixture();
  try {
    await signInGemini(fixture);
    await fixture.expire();
    const saved = await fixture.credentials();
    for (const changes of [{ failure: "temporarily_unavailable", status: 503 }, { failure: "rate_limited", status: 429 }, { redirect: true }, { refreshed: { scope: "incomplete" } }]) {
      fixture.configure(changes);
      await expect(getGeminiAccessToken(fixture.options)).rejects.toBeInstanceOf(Error);
      expect(await fixture.credentials()).toEqual(saved);
      expect(await readdir(fixture.options.directory)).toEqual(["credentials.json"]);
    }
    fixture.configure({ failure: "invalid_grant" });
    await expect(getGeminiAccessToken(fixture.options)).rejects.toMatchObject({ code: "required" });
    expect(await readdir(fixture.options.directory)).toEqual([]);
    expect((await getGeminiStatus(fixture.options)).signedIn).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("Gemini login and refresh hold the lock, cancel upstream and never save after cancellation", async () => {
  const fixture = await createGeminiFixture();
  try {
    const gate = fixture.block("/token");
    const cancellation = new AbortController();
    const attempt = await fixture.authorize(cancellation.signal);
    const callback = attempt.callback().catch(() => undefined);
    await gate.entered;
    await expect(getGeminiStatus(fixture.options)).rejects.toMatchObject({ code: "busy" });
    await expect(logoutGemini(fixture.options)).rejects.toMatchObject({ code: "busy" });
    expect((await attempt.callback()).status).toBe(409);
    cancellation.abort();
    expect((await attempt.login.completed).success).toBe(false);
    await attempt.login.close();
    await callback;
    expect(await readdir(fixture.options.directory)).toEqual([]);
    gate.release();
    await signInGemini(fixture);
    await fixture.expire();
    const saved = await fixture.credentials();
    const nextGate = fixture.block("/userinfo");
    const nextCancellation = new AbortController();
    const refresh = getGeminiAccessToken({ ...fixture.options, signal: nextCancellation.signal });
    const rejected = refresh.catch((error: unknown) => error);
    await nextGate.entered;
    await expect(getGeminiAccessToken(fixture.options)).rejects.toMatchObject({ code: "busy" });
    nextCancellation.abort();
    expect(await rejected).toMatchObject({ code: "cancelled" });
    nextGate.release();
    expect(await fixture.credentials()).toEqual(saved);
    expect(await readdir(fixture.options.directory)).toEqual(["credentials.json"]);
  } finally {
    await fixture.close();
  }
});

test("Gemini status and local logout never call Google or touch another provider", async () => {
  const fixture = await createGeminiFixture();
  try {
    await writeFile(join(fixture.base, "credentials.json"), "fixture-chatgpt-private", { mode: 0o600 });
    await signInGemini(fixture);
    await fixture.expire();
    const count = fixture.calls.length;
    expect(await getGeminiStatus(fixture.options)).toMatchObject({ signedIn: true, expired: true, antigravityAccess: "unverified" });
    await logoutGemini(fixture.options);
    await logoutGemini(fixture.options);
    expect(fixture.calls).toHaveLength(count);
    expect(await readFile(join(fixture.base, "credentials.json"), "utf8")).toBe("fixture-chatgpt-private");
    expect(await readdir(fixture.options.directory)).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("Gemini abort before login and an occupied loopback port leave no lock", async () => {
  const fixture = await createGeminiFixture();
  const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (): Response => new Response("fixture") });
  try {
    await expect(startGeminiLogin({ ...fixture.options, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "cancelled" });
    await expect(startGeminiLogin({ ...fixture.options, port: occupied.port })).rejects.toThrow("already in use");
    expect(await readdir(fixture.options.directory)).toEqual([]);
    const store = await openGeminiStore(fixture.options.directory);
    await store.close();
  } finally {
    await occupied.stop(true);
    await fixture.close();
  }
});
