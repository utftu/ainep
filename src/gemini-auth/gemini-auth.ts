import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, H11 } from "h11";

import { GeminiAuthError, type GeminiCredentials, type GeminiSession, type GeminiStore, openGeminiStore } from "./storage.ts";

type GeminiOAuthClient = { id: string; secret: string };

export type GeminiAuthOptions = {
  client?: GeminiOAuthClient;
  directory: string;
  request?: typeof fetch;
  signal?: AbortSignal;
};

export type GeminiLoginOptions = GeminiAuthOptions & {
  // Programmatic loopback port override for isolated tests; the CLI uses the registered candidate.
  port?: number;
};

export type GeminiAuthResult = { success: true } | { success: false; message: string };

export type GeminiLogin = {
  url: string;
  completed: Promise<GeminiAuthResult>;
  close: () => Promise<void>;
};

export type GeminiStatus = {
  signedIn: boolean;
  expiresAt?: number;
  expired?: boolean;
  antigravityAccess: "unverified";
};

const authorizationUrl = "https://accounts.google.com/o/oauth2/v2/auth";
const tokenUrl = "https://oauth2.googleapis.com/token";
const userInfoUrl = "https://www.googleapis.com/oauth2/v2/userinfo?alt=json";
const scopes = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/aicode",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];

function checkRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkOpaque(value: unknown, maximum = 32768): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) {
    return false;
  }
  for (const character of value) {
    if (character.charCodeAt(0) <= 32 || character.charCodeAt(0) >= 127) {
      return false;
    }
  }
  return true;
}

function checkState(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new GeminiAuthError("Gemini authentication was cancelled.", "cancelled");
  }
}

function formatFailure(error: unknown): string {
  return error instanceof GeminiAuthError ? error.message : "Gemini authentication failed. Check protected storage and retry.";
}

function readClient(options: GeminiAuthOptions): GeminiOAuthClient {
  const id = options.client ? options.client.id : Bun.env.GEMINI_OAUTH_CLIENT_ID;
  const secret = options.client ? options.client.secret : Bun.env.GEMINI_OAUTH_CLIENT_SECRET;
  if (!checkOpaque(id, 512) || !checkOpaque(secret, 4096)) {
    throw new GeminiAuthError("Configure GEMINI_OAUTH_CLIENT_ID and GEMINI_OAUTH_CLIENT_SECRET for Gemini login and refresh.");
  }
  return { id, secret };
}

function checkClient(credentials: GeminiCredentials | undefined, clientId: string): void {
  if (credentials !== undefined && credentials.clientId !== clientId) {
    throw new GeminiAuthError("Unsupported Gemini OAuth client in storage. Sign out locally and sign in again.", "required");
  }
}

function parseSession(payload: Record<string, unknown>, options: { startedAt: number; previous?: GeminiSession }): GeminiSession {
  const previous = options.previous;
  const refreshToken = payload.refresh_token ?? previous?.refreshToken;
  const expiresIn = payload.expires_in;
  if (!checkOpaque(payload.access_token) || !checkOpaque(refreshToken) ||
    (payload.refresh_token !== undefined && !checkOpaque(payload.refresh_token)) ||
    payload.token_type !== "Bearer" || !Number.isSafeInteger(expiresIn) ||
    (expiresIn as number) < 1 || (expiresIn as number) > 86400 ||
    (payload.scope !== undefined && (typeof payload.scope !== "string" || payload.scope.length > 8192))) {
    throw new GeminiAuthError("Invalid Google token response. Start a new login if token rotation occurred.");
  }
  // OAuth omits scope when it is unchanged; a fresh grant then has the requested scopes.
  const granted = typeof payload.scope === "string"
    ? [...new Set(payload.scope.split(" ").filter((scope) => scope.length > 0))]
    : previous?.scopes ?? [...scopes];
  if (granted.length > 32 || granted.some((scope) => !checkOpaque(scope, 256))) {
    throw new GeminiAuthError("Invalid Google token permissions.");
  }
  if (scopes.some((scope) => !granted.includes(scope))) {
    throw new GeminiAuthError("Google did not grant the required Gemini permissions. Sign in again.", "scope_missing");
  }
  const expiresAt = options.startedAt + (expiresIn as number) * 1000;
  if (expiresAt <= Date.now()) {
    throw new GeminiAuthError("Google returned an expired access token. Sign in again.");
  }
  return { accessToken: payload.access_token, refreshToken, expiresAt, scopes: granted };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  if (response.body === null || Number(response.headers.get("content-length")) > 128 * 1024 ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    await response.body?.cancel();
    throw new GeminiAuthError("Invalid Google authentication response.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      length += chunk.value.byteLength;
      if (length > 128 * 1024) {
        await reader.cancel();
        throw new GeminiAuthError("Google authentication response exceeds the size limit.");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  if (!checkRecord(value)) {
    throw new GeminiAuthError("Invalid Google authentication response.");
  }
  return value;
}

async function requestJson(options: {
  request: typeof fetch;
  url: typeof tokenUrl | typeof userInfoUrl;
  signal?: AbortSignal;
  form?: URLSearchParams;
  accessToken?: string;
}): Promise<{ status: number; payload: Record<string, unknown> }> {
  checkCancellation(options.signal);
  const signal = AbortSignal.any([AbortSignal.timeout(15000), ...(options.signal === undefined ? [] : [options.signal])]);
  const headers = new Headers({ accept: "application/json" });
  if (options.form !== undefined) {
    headers.set("content-type", "application/x-www-form-urlencoded");
  }
  if (options.accessToken !== undefined) {
    headers.set("authorization", `Bearer ${options.accessToken}`);
  }
  return await (async (): Promise<{ status: number; payload: Record<string, unknown> }> => {
    const response = await options.request(options.url, {
      method: options.form === undefined ? "GET" : "POST", headers,
      body: options.form, redirect: "manual", signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new GeminiAuthError("Google authentication redirects are not allowed.");
    }
    const payload = await readJson(response);
    checkCancellation(options.signal);
    return { status: response.status, payload };
  })().catch((error: unknown) => {
    checkCancellation(options.signal);
    if (error instanceof GeminiAuthError) {
      throw error;
    }
    throw new GeminiAuthError("Google authentication request failed. Credentials were not changed.");
  });
}

async function getSubject(options: { request: typeof fetch; accessToken: string; signal?: AbortSignal }): Promise<string> {
  const result = await requestJson({ ...options, url: userInfoUrl });
  if (result.status !== 200 || !checkOpaque(result.payload.id, 256)) {
    throw new GeminiAuthError("Google account identity could not be verified. Credentials were not changed.");
  }
  return result.payload.id;
}

async function exchangeCode(options: {
  client: GeminiOAuthClient;
  store: GeminiStore;
  request: typeof fetch;
  code: string;
  verifier: string;
  redirectUri: string;
  signal: AbortSignal;
}): Promise<GeminiAuthResult> {
  const startedAt = Date.now();
  const result = await requestJson({
    request: options.request, url: tokenUrl, signal: options.signal,
    form: new URLSearchParams({
      grant_type: "authorization_code", client_id: options.client.id, client_secret: options.client.secret,
      code: options.code, code_verifier: options.verifier, redirect_uri: options.redirectUri,
    }),
  });
  if (result.status !== 200) {
    throw new GeminiAuthError("Google rejected the authorization code. Start a new login attempt.");
  }
  // A new login must return its own offline grant; never combine tokens from separate accounts.
  const session = parseSession(result.payload, { startedAt });
  const subject = await getSubject({ request: options.request, accessToken: session.accessToken, signal: options.signal });
  if (options.store.credentials !== undefined && options.store.credentials.subject !== subject) {
    throw new GeminiAuthError("Google account changed. Sign out locally before selecting another account.");
  }
  checkCancellation(options.signal);
  await options.store.save({ version: 1, clientId: options.client.id, subject, session });
  return { success: true };
}

function createPage(message: string, status = 200): Response {
  return new Response(message, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
      "referrer-policy": "no-referrer", "connection": "close",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

async function startLogin(options: GeminiLoginOptions): Promise<GeminiLogin> {
  checkCancellation(options.signal);
  const client = readClient(options);
  const port = options.port ?? 51121;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new GeminiAuthError("Invalid Gemini loopback callback port.");
  }
  const store = await openGeminiStore(options.directory);
  try {
    checkCancellation(options.signal);
    checkClient(store.credentials, client.id);
    const cancellation = new AbortController();
    const signal = AbortSignal.any([cancellation.signal, ...(options.signal === undefined ? [] : [options.signal])]);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const authorization = new URL(authorizationUrl);
    const completed = Promise.withResolvers<GeminiAuthResult>();
    let processing: Promise<GeminiAuthResult> | undefined;
    let closing: Promise<void> | undefined;
    let closed = false;
    const h11 = new H11();
    h11.use(({ req }) => {
      const url = new URL(req.url);
      const origins = [`http://localhost:${server.port}`, `http://127.0.0.1:${server.port}`, `http://[::1]:${server.port}`];
      if (req.method !== "GET" || !origins.includes(url.origin) || req.url.length > 16384 ||
        !["/", "/authorize", "/oauth-callback"].includes(url.pathname) ||
        (url.pathname !== "/oauth-callback" && url.search !== "")) {
        return createPage("Invalid authentication request.", 400);
      }
    });
    h11.get("/", () => createPage('<!doctype html><meta charset="utf-8"><title>ainep Gemini</title><h1>ainep</h1><a href="/authorize">Continue with Google</a>'));
    h11.get("/authorize", () => {
      if (closed || processing !== undefined) {
        return createPage("Authorization attempt was already used.", 409);
      }
      return new Response(undefined, {
        status: 302, headers: { location: authorization.href, "cache-control": "no-store", "referrer-policy": "no-referrer", connection: "close" },
      });
    });
    h11.get("/oauth-callback", async ({ req }) => {
      const query = new URL(req.url).searchParams;
      const names = new Set<string>();
      for (const [name] of query) {
        if (names.has(name) || !["state", "code", "error", "error_description", "error_uri", "error_subtype", "scope", "authuser", "prompt", "hd", "iss"].includes(name)) {
          return createPage("Invalid authentication callback.", 400);
        }
        names.add(name);
      }
      if (!checkState(query.get("state") ?? "", state) ||
        (query.has("iss") && query.get("iss") !== "https://accounts.google.com") ||
        (query.has("error") && query.has("code"))) {
        return createPage("Invalid authentication callback.", 400);
      }
      if (closed || processing !== undefined) {
        return createPage("Authentication callback was already used.", 409);
      }
      const code = query.get("code");
      processing = query.has("error") || !checkOpaque(code)
        ? Promise.resolve({ success: false, message: "Google authorization was declined or incomplete." })
        : exchangeCode({ client, store, request: options.request ?? fetch, code, verifier, redirectUri, signal })
          .catch((error: unknown) => ({ success: false, message: formatFailure(error) }));
      const result = await processing;
      completed.resolve(result);
      return createPage(result.success ? "Authorization saved. Return to the terminal." : "Authorization failed. Return to the terminal.", result.success ? 200 : 400);
    });
    h11.onError = () => createPage("Authentication request failed.", 500);
    const settings = { development: false, maxRequestBodySize: 1024, idleTimeout: 30, ...createServer({ h11 }) };
    const server = Bun.serve({ hostname: "127.0.0.1", port, ...settings });
    const ipv6 = await (async (): Promise<ReturnType<typeof Bun.serve> | undefined> => {
      return Bun.serve({ hostname: "::1", port: server.port, ...settings });
    })().catch(async (error: NodeJS.ErrnoException) => {
      if (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") {
        return;
      }
      await server.stop(true);
      throw error;
    });
    const redirectUri = `http://localhost:${server.port}/oauth-callback`;
    authorization.search = new URLSearchParams({
      client_id: client.id, response_type: "code", redirect_uri: redirectUri,
      scope: scopes.join(" "), access_type: "offline", prompt: "consent", state,
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    const login: GeminiLogin = {
      url: server.url.origin,
      completed: completed.promise,
      async close(): Promise<void> {
        if (closing === undefined) {
          closed = true;
          signal.removeEventListener("abort", cancel);
          cancellation.abort();
          closing = (async (): Promise<void> => {
            await processing;
            completed.resolve({ success: false, message: "Gemini authorization was cancelled." });
            try {
              await Promise.all([server.stop(processing === undefined), ipv6?.stop(processing === undefined)]);
            } finally {
              await store.close();
            }
          })();
        }
        await closing;
      },
    };
    function cancel(): void {
      login.close().catch(() => { completed.resolve({ success: false, message: "Cannot close protected Gemini storage." }); });
    }
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) {
      await login.close();
    }
    return login;
  } catch (error) {
    await store.close();
    throw error;
  }
}

export async function startGeminiLogin(options: GeminiLoginOptions): Promise<GeminiLogin> {
  return await startLogin(options).catch((error: unknown) => {
    if (error instanceof GeminiAuthError) {
      throw error;
    }
    if ((error as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
      throw new GeminiAuthError("Gemini callback port is already in use. Close the other login listener and retry.");
    }
    throw new GeminiAuthError("Cannot start Gemini authorization. Check protected storage and loopback listener permissions.");
  });
}

export async function getGeminiAccessToken(options: GeminiAuthOptions): Promise<string> {
  return await (async (): Promise<string> => {
    checkCancellation(options.signal);
    const store = await openGeminiStore(options.directory);
    try {
      checkCancellation(options.signal);
      const credentials = store.credentials;
      if (credentials === undefined) {
        throw new GeminiAuthError("Gemini is signed out. Run ainep login gemini.", "required");
      }
      const client = readClient(options);
      checkClient(credentials, client.id);
      const session = credentials.session;
      if (scopes.some((scope) => !session.scopes.includes(scope))) {
        throw new GeminiAuthError("Stored Google permissions are incomplete. Run ainep login gemini.", "scope_missing");
      }
      if (session.expiresAt > Date.now() + 60000) {
        return session.accessToken;
      }
      const request = options.request ?? fetch;
      const startedAt = Date.now();
      const result = await requestJson({
        request, url: tokenUrl, signal: options.signal,
        form: new URLSearchParams({ grant_type: "refresh_token", client_id: client.id, client_secret: client.secret, refresh_token: session.refreshToken }),
      });
      if (result.status !== 200) {
        if (result.status === 400 && result.payload.error === "invalid_grant") {
          await store.clear();
          throw new GeminiAuthError("Google session expired or was revoked. Run ainep login gemini.", "required");
        }
        throw new GeminiAuthError("Google rejected token refresh. Credentials were retained; retry later.");
      }
      const next = parseSession(result.payload, { startedAt, previous: session });
      const subject = await getSubject({ request, accessToken: next.accessToken, signal: options.signal });
      if (subject !== credentials.subject) {
        throw new GeminiAuthError("Refreshed Google account identity did not match. Credentials were not changed.");
      }
      checkCancellation(options.signal);
      await store.save({ ...credentials, session: next });
      return next.accessToken;
    } finally {
      await store.close();
    }
  })().catch((error: unknown) => {
    if (error instanceof GeminiAuthError) {
      throw error;
    }
    throw new GeminiAuthError("Cannot use protected Gemini storage.", "storage");
  });
}

export async function getGeminiStatus(options: GeminiAuthOptions): Promise<GeminiStatus> {
  checkCancellation(options.signal);
  const store = await openGeminiStore(options.directory);
  try {
    const session = store.credentials?.session;
    return { signedIn: session !== undefined, expiresAt: session?.expiresAt, expired: session === undefined ? undefined : session.expiresAt <= Date.now(), antigravityAccess: "unverified" };
  } finally {
    await store.close();
  }
}

export async function logoutGemini(options: GeminiAuthOptions): Promise<void> {
  checkCancellation(options.signal);
  const store = await openGeminiStore(options.directory);
  try {
    checkCancellation(options.signal);
    // Local-only logout leaves Google's shared grant and official client sessions intact.
    await store.clear();
  } finally {
    await store.close();
  }
}
