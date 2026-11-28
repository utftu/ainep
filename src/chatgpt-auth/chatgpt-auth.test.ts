import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getChatGptAccessToken, getChatGptStatus, logoutChatGpt, startChatGptLogin,
  type ChatGptAuthOptions, type ChatGptLogin,
} from "./chatgpt-auth.ts";
import { openChatGptStore } from "./storage.ts";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKey = { ...keys.publicKey.export({ format: "jwk" }), kid: "fixture-key", alg: "RS256", use: "sig" };
const permission = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

function createIdToken(claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const parts = [
    Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture-key", ...header })).toString("base64url"),
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
  ];
  const signature = sign("RSA-SHA256", Buffer.from(parts.join(".")), keys.privateKey).toString("base64url");
  return `${parts.join(".")}.${signature}`;
}

async function createFixture(): Promise<{
  directory: string;
  options: ChatGptAuthOptions;
  calls: { path: string; form: URLSearchParams; redirect: RequestRedirect | undefined }[];
  configure: (changes: Record<string, unknown>) => void;
  authorize: () => Promise<{ login: ChatGptLogin; authorization: URL; callback: (query?: Record<string, string>) => Promise<Response> }>;
  expire: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const directory = await mkdtemp(join(tmpdir(), "ainep-chatgpt-"));
  const calls: { path: string; form: URLSearchParams; redirect: RequestRedirect | undefined }[] = [];
  const logins: ChatGptLogin[] = [];
  let settings: Record<string, unknown> = {};
  let authorization: URL;
  const mock = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req): Promise<Response> {
      const path = new URL(req.url).pathname;
      if (path === "/.well-known/jwks.json") {
        return Response.json({ keys: settings.keys ?? [publicKey] }, { status: (settings.jwksStatus as number | undefined) ?? 200 });
      }
      if (path === "/.well-known/openid-configuration") {
        return Response.json({
          issuer: "https://auth.openai.com",
          revocation_endpoint: settings.revocationEndpoint ?? "https://auth.openai.com/api/accounts/oauth/revoke",
        });
      }
      if (settings.redirect) {
        return new Response(undefined, { status: 302, headers: { location: `${mock.url.origin}/leak` } });
      }
      if (path === "/api/accounts/oauth/revoke") {
        return new Response(undefined, { status: (settings.revokeStatus as number | undefined) ?? 200 });
      }
      if (settings.failure) {
        return Response.json({ error: settings.failure, error_description: "fixture-private-upstream-description" }, {
          status: (settings.status as number | undefined) ?? 400,
        });
      }
      const form = new URLSearchParams(await req.text());
      const refreshed = form.get("grant_type") === "refresh_token";
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: "https://auth.openai.com", aud: "oaiapp_fixture", sub: "fixture-subject",
        iat: now, exp: now + 3600, nonce: authorization.searchParams.get("nonce"),
        ...(settings.claims as Record<string, unknown> | undefined),
      };
      const idToken = createIdToken(claims, settings.header as Record<string, unknown> | undefined);
      return Response.json({
        access_token: refreshed ? "fixture-access-rotated" : "fixture-access-original",
        refresh_token: refreshed ? "fixture-refresh-rotated" : "fixture-refresh-original",
        id_token: settings.signatureInvalid ? `${idToken.slice(0, -10)}AAAAAAAAAA` : idToken,
        token_type: "Bearer", expires_in: 3600, scope: permission,
        ...(settings.tokens as Record<string, unknown> | undefined),
      });
    },
  });
  const request = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    expect(url.origin).toBe("https://auth.openai.com");
    calls.push({ path: url.pathname, form: new URLSearchParams(init?.body as string), redirect: init?.redirect });
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    return await fetch(`${mock.url.origin}${url.pathname}`, init);
  }) as typeof fetch;
  const options = { directory, request };
  return {
    directory, options, calls,
    configure(changes): void { settings = changes; },
    async authorize(): Promise<{ login: ChatGptLogin; authorization: URL; callback: (query?: Record<string, string>) => Promise<Response> }> {
      const login = await startChatGptLogin(options);
      logins.push(login);
      const redirect = await fetch(`${login.url}/authorize`, { redirect: "manual" });
      authorization = new URL(redirect.headers.get("location")!);
      const callbackUri = authorization.searchParams.get("redirect_uri")!;
      const query = { state: authorization.searchParams.get("state")!, code: "fixture-code", client_id: "oaiapp_fixture" };
      return {
        login, authorization,
        async callback(changes = {}): Promise<Response> {
          return await fetch(`${callbackUri}?${new URLSearchParams({ ...query, ...changes })}`);
        },
      };
    },
    async expire(): Promise<void> {
      const store = await openChatGptStore(directory);
      try {
        const credentials = store.credentials!;
        await store.save({ ...credentials, session: { ...credentials.session!, expiresAt: 1 } });
      } finally {
        await store.close();
      }
    },
    async close(): Promise<void> {
      for (const login of logins) {
        await login.close();
      }
      await mock.stop(true);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function signIn(fixture: Awaited<ReturnType<typeof createFixture>>): Promise<void> {
  const attempt = await fixture.authorize();
  expect((await attempt.callback()).status).toBe(200);
  expect(await attempt.login.completed).toEqual({ success: true, planEnabled: true });
  await attempt.login.close();
}

test("ChatGPT login validates signed identity and PKCE, stores private tokens, and reuses host/registration", async () => {
  const fixture = await createFixture();
  try {
    const attempt = await fixture.authorize();
    expect(attempt.authorization.origin).toBe("https://auth.openai.com");
    expect(attempt.authorization.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(attempt.authorization.searchParams.get("agent_name_hint")).toBe("ainep");
    expect(attempt.authorization.searchParams.get("scope")).toBe(permission);
    expect(attempt.authorization.searchParams.get("code_challenge_method")).toBe("S256");
    expect(new URL(attempt.authorization.searchParams.get("redirect_uri")!).hostname).toBe("127.0.0.1");
    const page = await fetch(attempt.login.url);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain("Continue with ChatGPT");
    await attempt.callback();
    expect(await attempt.login.completed).toEqual({ success: true, planEnabled: true });
    await attempt.login.close();
    const exchange = fixture.calls.find((call) => call.path.endsWith("/token"))!;
    expect(exchange.form.get("client_id")).toBe("oaiapp_fixture");
    expect(exchange.form.get("redirect_uri")).toBe(attempt.authorization.searchParams.get("redirect_uri"));
    expect(createHash("sha256").update(exchange.form.get("code_verifier")!).digest("base64url"))
      .toBe(attempt.authorization.searchParams.get("code_challenge")!);
    expect((await stat(join(fixture.directory, "credentials.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(fixture.directory)).mode & 0o777).toBe(0o700);
    expect(await getChatGptAccessToken(fixture.options)).toBe("fixture-access-original");
    expect(fixture.calls.filter((call) => call.path.endsWith("/token"))).toHaveLength(1);
    const next = await fixture.authorize();
    expect(next.authorization.searchParams.get("client_id")).toBe("oaiapp_fixture");
    expect(next.authorization.searchParams.get("agent_name_hint")).toBeNull();
    expect(next.authorization.searchParams.get("id_token_hint")).toBeTruthy();
    expect(next.authorization.searchParams.get("ext_agent_host_id")).toBe(attempt.authorization.searchParams.get("ext_agent_host_id"));
    expect(next.authorization.searchParams.get("nonce")).not.toBe(attempt.authorization.searchParams.get("nonce"));
    await next.login.close();
  } finally {
    await fixture.close();
  }
});

test("ChatGPT callback rejects wrong state, duplicates and issuer without consuming a valid attempt", async () => {
  const fixture = await createFixture();
  try {
    const attempt = await fixture.authorize();
    expect((await attempt.callback({ state: "wrong-state" })).status).toBe(400);
    expect((await attempt.callback({ iss: "https://untrusted.invalid" })).status).toBe(400);
    const callback = new URL(attempt.authorization.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: attempt.authorization.searchParams.get("state")!, code: "one" }).toString();
    callback.searchParams.append("code", "two");
    expect((await fetch(callback)).status).toBe(400);
    expect(fixture.calls).toHaveLength(0);
    await attempt.callback();
    expect(await attempt.login.completed).toEqual({ success: true, planEnabled: true });
    expect((await attempt.callback()).status).toBe(409);
    await attempt.login.close();
  } finally {
    await fixture.close();
  }
});

for (const [name, invalid] of [
  ["nonce", { claims: { nonce: "wrong-nonce" } }],
  ["audience", { claims: { aud: "other-client" } }],
  ["multiple audiences without authorized party", { claims: { aud: ["oaiapp_fixture", "other-client"] } }],
  ["incorrect authorized party", { claims: { aud: ["oaiapp_fixture"], azp: "other-client" } }],
  ["issuer", { claims: { iss: "https://untrusted.invalid" } }],
  ["expiry", { claims: { exp: 1 } }],
  ["not-before", { claims: { nbf: 9999999999 } }],
  ["algorithm", { header: { alg: "none" } }],
  ["critical extension", { header: { crit: ["unknown"] } }],
  ["signature", { signatureInvalid: true }],
  ["ambiguous signing key", { keys: [publicKey, publicKey] }],
] as const) {
  test(`ChatGPT rejects untrusted ID token: ${name}`, async () => {
    const fixture = await createFixture();
    try {
      fixture.configure(invalid);
      const attempt = await fixture.authorize();
      await attempt.callback();
      expect((await attempt.login.completed).success).toBe(false);
      await attempt.login.close();
      expect((await getChatGptStatus(fixture.options)).signedIn).toBe(false);
      expect(await readdir(fixture.directory)).toEqual(["host.json"]);
    } finally {
      await fixture.close();
    }
  });
}

test("ChatGPT validates a single audience array without azp and multiple audiences with the matching azp", async () => {
  const fixture = await createFixture();
  try {
    fixture.configure({ claims: { aud: ["oaiapp_fixture"] } });
    await signIn(fixture);
    fixture.configure({ claims: { aud: ["oaiapp_fixture", "other-client"], azp: "oaiapp_fixture" } });
    await signIn(fixture);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT denied or incomplete OAuth never exchanges a code or stores credentials", async () => {
  const fixture = await createFixture();
  try {
    const queries: Record<string, string>[] = [{ error: "access_denied" }, { client_id: "" }, { client_id: "dynamic_agent_client" }];
    for (const query of queries) {
      const attempt = await fixture.authorize();
      await attempt.callback(query);
      expect((await attempt.login.completed).success).toBe(false);
      await attempt.login.close();
    }
    expect(fixture.calls).toHaveLength(0);
    expect((await getChatGptStatus(fixture.options)).signedIn).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT retains identity-only sign-in but blocks plan use and requests consent next time", async () => {
  const fixture = await createFixture();
  try {
    fixture.configure({ tokens: { scope: "openid profile email offline_access" } });
    const attempt = await fixture.authorize();
    await attempt.callback();
    expect(await attempt.login.completed).toEqual({ success: true, planEnabled: false });
    await attempt.login.close();
    expect(await getChatGptStatus(fixture.options)).toMatchObject({ signedIn: true, planEnabled: false });
    await expect(getChatGptAccessToken(fixture.options)).rejects.toThrow("plan usage was not granted");
    const next = await fixture.authorize();
    expect(next.authorization.searchParams.get("client_id")).toBe("oaiapp_fixture");
    expect(next.authorization.searchParams.get("prompt")).toBe("consent");
    await next.login.close();
  } finally {
    await fixture.close();
  }
});

test("ChatGPT reauthorization cannot replace the selected account or its issued client", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    const before = await readFile(join(fixture.directory, "credentials.json"), "utf8");
    fixture.configure({ claims: { sub: "other-account" } });
    const attempt = await fixture.authorize();
    await attempt.callback();
    expect((await attempt.login.completed).success).toBe(false);
    await attempt.login.close();
    const next = await fixture.authorize();
    await next.callback({ client_id: "other-client" });
    expect((await next.login.completed).success).toBe(false);
    await next.login.close();
    expect(await readFile(join(fixture.directory, "credentials.json"), "utf8")).toBe(before);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT refresh atomically rotates tokens and serializes calls across instances and processes", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    await fixture.expire();
    const results = await Promise.allSettled([getChatGptAccessToken(fixture.options), getChatGptAccessToken(fixture.options)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await getChatGptAccessToken(fixture.options)).toBe("fixture-access-rotated");
    const refreshes = fixture.calls.filter((call) => call.form.get("grant_type") === "refresh_token");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.form.get("refresh_token")).toBe("fixture-refresh-original");
    expect(refreshes[0]!.form.get("scope")).toBeNull();
    const stored = JSON.parse(await readFile(join(fixture.directory, "credentials.json"), "utf8"));
    expect(stored.session.refreshToken).toBe("fixture-refresh-rotated");
    const store = await openChatGptStore(fixture.directory);
    try {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../proxy/main.ts"), "status", "chatgpt"], {
        cwd: fixture.directory, env: { AINEP_AUTH_DIR: fixture.directory }, stdout: "pipe", stderr: "pipe",
      });
      expect(await child.exited).toBe(1);
      expect(await new Response(child.stderr).text()).toContain("storage is busy");
    } finally {
      await store.close();
    }
    expect((await readdir(fixture.directory)).sort()).toEqual(["credentials.json", "host.json"]);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT terminal refresh failure clears tokens while transient failures retain them", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    await fixture.expire();
    const before = await readFile(join(fixture.directory, "credentials.json"), "utf8");
    fixture.configure({ failure: "server_error", status: 503 });
    await expect(getChatGptAccessToken(fixture.options)).rejects.toThrow("Credentials were retained");
    expect(await readFile(join(fixture.directory, "credentials.json"), "utf8")).toBe(before);
    fixture.configure({ failure: "invalid_client" });
    await expect(getChatGptAccessToken(fixture.options)).rejects.toThrow("Credentials were retained");
    expect(await readFile(join(fixture.directory, "credentials.json"), "utf8")).toBe(before);
    fixture.configure({ failure: "invalid_grant" });
    await expect(getChatGptAccessToken(fixture.options)).rejects.toThrow("expired or was revoked");
    const stored = await readFile(join(fixture.directory, "credentials.json"), "utf8");
    expect(stored).not.toContain("fixture-refresh");
    expect(stored).not.toContain("fixture-access");
    expect(stored).toContain("oaiapp_fixture");
    expect((await getChatGptStatus(fixture.options)).signedIn).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT fetches verification keys before rotating refresh tokens and retains credentials on network failures", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    await fixture.expire();
    const before = await readFile(join(fixture.directory, "credentials.json"), "utf8");
    const count = fixture.calls.length;
    fixture.configure({ jwksStatus: 503 });
    await expect(getChatGptAccessToken(fixture.options)).rejects.toThrow("Cannot verify OpenAI identity");
    expect(fixture.calls.slice(count).map((call) => call.path)).toEqual(["/.well-known/jwks.json"]);
    expect(await readFile(join(fixture.directory, "credentials.json"), "utf8")).toBe(before);
    const request = (async (_input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
      throw new Error("fixture-private-network-description");
    }) as typeof fetch;
    await expect(getChatGptAccessToken({ directory: fixture.directory, request })).rejects.toThrow("Credentials were retained");
    expect(await readFile(join(fixture.directory, "credentials.json"), "utf8")).toBe(before);
    fixture.configure({});
    expect(await getChatGptAccessToken(fixture.options)).toBe("fixture-access-rotated");
    expect(fixture.calls.slice(-2).map((call) => call.path)).toEqual(["/.well-known/jwks.json", "/api/accounts/oauth/token"]);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT refresh requires a replacement refresh token and does not expose malformed upstream responses", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    await fixture.expire();
    const before = await readFile(join(fixture.directory, "credentials.json"), "utf8");
    fixture.configure({ tokens: { refresh_token: null } });
    await expect(getChatGptAccessToken(fixture.options)).rejects.toThrow("Invalid OpenAI token response");
    expect(await readFile(join(fixture.directory, "credentials.json"), "utf8")).toBe(before);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT caller cancellation aborts real auth fetches, keeps fixture credentials and releases the lock", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    await fixture.expire();
    const before = await readFile(join(fixture.directory, "credentials.json"), "utf8");
    const entered = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const mock = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req): Promise<Response> {
        entered.resolve();
        return await new Promise<Response>((resolve) => {
          req.signal.addEventListener("abort", () => { cancelled.resolve(); resolve(new Response()); }, { once: true });
        });
      },
    });
    try {
      const request = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => await fetch(mock.url, init)) as typeof fetch;
      const controller = new AbortController();
      const pending = getChatGptAccessToken({ directory: fixture.directory, request, signal: controller.signal }).catch((error: unknown) => error);
      await entered.promise;
      controller.abort();
      const error = await pending;
      expect(error).toBeInstanceOf(Error);
      expect((error as { code: string }).code).toBe("unavailable");
      await cancelled.promise;
      expect(await readFile(join(fixture.directory, "credentials.json"), "utf8")).toBe(before);
      expect((await getChatGptStatus(fixture.options)).signedIn).toBe(true);
    } finally {
      await mock.stop(true);
    }
  } finally {
    await fixture.close();
  }
});

test("ChatGPT never follows credential-bearing redirects", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    await fixture.expire();
    fixture.configure({ redirect: true });
    await expect(getChatGptAccessToken(fixture.options)).rejects.toThrow();
    expect(fixture.calls.some((call) => call.path === "/leak")).toBe(false);
    expect((await getChatGptStatus(fixture.options)).signedIn).toBe(true);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT logout revokes the refresh token and retains the registration and host", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    const host = await readFile(join(fixture.directory, "host.json"), "utf8");
    expect(await logoutChatGpt(fixture.options)).toEqual({ revoked: true });
    const revocation = fixture.calls.find((call) => call.path.endsWith("/revoke"))!;
    expect(revocation.form.get("token")).toBe("fixture-refresh-original");
    expect(revocation.form.get("client_id")).toBe("oaiapp_fixture");
    expect(revocation.form.get("token_type_hint")).toBe("refresh_token");
    expect((await getChatGptStatus(fixture.options)).signedIn).toBe(false);
    const next = await fixture.authorize();
    expect(next.authorization.searchParams.get("client_id")).toBe("oaiapp_fixture");
    expect(next.authorization.searchParams.get("id_token_hint")).toBeNull();
    await next.login.close();
    expect(await readFile(join(fixture.directory, "host.json"), "utf8")).toBe(host);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT logout reports unconfirmed revocation and never sends tokens to discovery-selected hosts", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    fixture.configure({ revocationEndpoint: "https://untrusted.invalid/revoke" });
    expect(await logoutChatGpt(fixture.options)).toEqual({ revoked: false });
    expect(fixture.calls.some((call) => call.path.endsWith("/revoke"))).toBe(false);
    expect((await getChatGptStatus(fixture.options)).signedIn).toBe(false);
    await signIn(fixture);
    fixture.configure({ revokeStatus: 503 });
    expect(await logoutChatGpt(fixture.options)).toEqual({ revoked: false });
    expect((await getChatGptStatus(fixture.options)).signedIn).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT protected storage rejects unsafe files, symlinks and corrupt schemas", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    const path = join(fixture.directory, "credentials.json");
    const original = await readFile(path, "utf8");
    await chmod(path, 0o644);
    await expect(getChatGptStatus(fixture.options)).rejects.toThrow("0600");
    await chmod(path, 0o600);
    await writeFile(path, JSON.stringify({ version: 1, clientId: "dynamic_agent_client", subject: "fixture-subject" }));
    await expect(getChatGptStatus(fixture.options)).rejects.toThrow("Invalid ChatGPT credential storage");
    await rm(path);
    const target = join(fixture.directory, "fixture.json");
    await writeFile(target, original, { mode: 0o600 });
    await symlink(target, path);
    await expect(getChatGptStatus(fixture.options)).rejects.toThrow("safely");
    expect(await readFile(target, "utf8")).toBe(original);
    await expect(getChatGptStatus({ directory: "relative" })).rejects.toThrow("absolute path");
  } finally {
    await fixture.close();
  }
});

test("ChatGPT cancelling login releases its listener and lock without changing existing credentials", async () => {
  const fixture = await createFixture();
  try {
    await signIn(fixture);
    const before = await readFile(join(fixture.directory, "credentials.json"), "utf8");
    const attempt = await fixture.authorize();
    await attempt.login.close();
    expect(await attempt.login.completed).toEqual({ success: false, message: "ChatGPT authorization was cancelled." });
    expect(await readFile(join(fixture.directory, "credentials.json"), "utf8")).toBe(before);
    expect((await getChatGptStatus(fixture.options)).signedIn).toBe(true);
  } finally {
    await fixture.close();
  }
});

test("ChatGPT CLI-style close flushes the browser callback response on success and failure", async () => {
  const fixture = await createFixture();
  try {
    for (const success of [true, false]) {
      fixture.configure(success ? {} : { claims: { nonce: "incorrect-fixture-nonce" } });
      const attempt = await fixture.authorize();
      const callback = attempt.callback();
      const result = await attempt.login.completed;
      const closing = attempt.login.close();
      const response = await callback;
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(success ? "Authorization saved" : "Authorization failed");
      expect(result.success).toBe(success);
      await closing;
    }
  } finally {
    await fixture.close();
  }
});
