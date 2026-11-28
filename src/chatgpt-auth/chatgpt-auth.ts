import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { createServer, H11 } from "h11";

import { ChatGptAuthError, type ChatGptCredentials, type ChatGptSession, type ChatGptStore, openChatGptStore } from "./storage.ts";

export type ChatGptAuthOptions = {
  directory: string;
  request?: typeof fetch;
  signal?: AbortSignal;
};

export type ChatGptLogin = {
  url: string;
  completed: Promise<ChatGptAuthResult>;
  close: () => Promise<void>;
};

export type ChatGptAuthResult = { success: true; planEnabled: boolean } | { success: false; message: string };

export type ChatGptStatus = { signedIn: boolean; planEnabled: boolean; expiresAt?: number };

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const scopes = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const invalidRefreshErrors = [
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
  "refresh_token_invalidated", "refresh_token_reused",
];

function checkRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 32768;
}

function checkBearer(value: unknown): value is string {
  if (!checkText(value)) {
    return false;
  }
  for (const char of value) {
    if (char.charCodeAt(0) <= 32 || char.charCodeAt(0) >= 127) {
      return false;
    }
  }
  return true;
}

function checkSecret(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function createPage(message: string, status = 200): Response {
  return new Response(message, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  if (Number(response.headers.get("content-length")) > 128 * 1024 || response.body === null) {
    await response.body?.cancel();
    throw new ChatGptAuthError("Invalid OpenAI authentication response.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read().catch(() => { throw new ChatGptAuthError("OpenAI authentication response was interrupted."); });
      if (chunk.done) {
        break;
      }
      length += chunk.value.byteLength;
      if (length > 128 * 1024) {
        await reader.cancel();
        throw new ChatGptAuthError("OpenAI authentication response is too large.");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ChatGptAuthError("Invalid OpenAI authentication response.");
  }
  if (!checkRecord(payload)) {
    throw new ChatGptAuthError("Invalid OpenAI authentication response.");
  }
  return payload;
}

async function requestAuth(options: {
  request: typeof fetch;
  path: string;
  form?: URLSearchParams;
  signal?: AbortSignal;
}): Promise<Response> {
  // Every credential-bearing request has a fixed origin and refuses redirects.
  return await options.request(`${issuer}${options.path}`, {
    method: options.form === undefined ? "GET" : "POST",
    headers: options.form === undefined ? { accept: "application/json" } : {
      accept: "application/json", "content-type": "application/x-www-form-urlencoded",
    },
    body: options.form,
    redirect: "manual",
    signal: options.signal === undefined ? AbortSignal.timeout(15000) : AbortSignal.any([options.signal, AbortSignal.timeout(15000)]),
  }).catch(() => { throw new ChatGptAuthError("OpenAI authentication is unavailable. Credentials were retained; retry later."); });
}

function decodeJwtPart(part: string): Record<string, unknown> {
  if (Buffer.from(part, "base64url").toString("base64url") !== part) {
    throw new ChatGptAuthError("Invalid OpenAI ID token.");
  }
  const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(part, "base64url")));
  if (!checkRecord(payload)) {
    throw new ChatGptAuthError("Invalid OpenAI ID token.");
  }
  return payload;
}

async function getSigningKeys(request: typeof fetch, signal?: AbortSignal): Promise<unknown[]> {
  const response = await requestAuth({ request, path: "/.well-known/jwks.json", signal });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new ChatGptAuthError("Cannot verify OpenAI identity. Retry later.");
  }
  const jwks = await readJson(response);
  if (!Array.isArray(jwks.keys)) {
    throw new ChatGptAuthError("Invalid OpenAI signing keys.");
  }
  return jwks.keys;
}

async function validateIdToken(options: {
  token: string;
  clientId: string;
  nonce?: string;
  subject?: string;
  request: typeof fetch;
  signingKeys?: unknown[];
  signal?: AbortSignal;
}): Promise<string> {
  const parts = options.token.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new ChatGptAuthError("Invalid OpenAI ID token.");
  }
  const header = decodeJwtPart(parts[0]!);
  const claims = decodeJwtPart(parts[1]!);
  if (header.alg !== "RS256" || !checkText(header.kid) || header.crit !== undefined) {
    throw new ChatGptAuthError("Unsupported OpenAI ID token signature.");
  }
  const signingKeys = options.signingKeys ?? await getSigningKeys(options.request, options.signal);
  const keys = signingKeys.filter((key) => checkRecord(key) && key.kid === header.kid && key.kty === "RSA" &&
    (key.alg === undefined || key.alg === "RS256") && (key.use === undefined || key.use === "sig"));
  if (keys.length !== 1) {
    throw new ChatGptAuthError("OpenAI identity signing key was not found.");
  }
  const key = createPublicKey({ key: keys[0] as JsonWebKey, format: "jwk" });
  if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
    !verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2]!, "base64url"))) {
    throw new ChatGptAuthError("Invalid OpenAI ID token signature.");
  }
  const now = Math.floor(Date.now() / 1000);
  const audience = claims.aud === options.clientId ||
    (Array.isArray(claims.aud) && claims.aud.includes(options.clientId) &&
      claims.aud.every((value) => typeof value === "string") && (claims.aud.length === 1 || claims.azp === options.clientId));
  if (claims.iss !== issuer) {
    throw new ChatGptAuthError("OpenAI ID token issuer did not match.");
  }
  if (!audience || (claims.azp !== undefined && claims.azp !== options.clientId)) {
    throw new ChatGptAuthError("OpenAI ID token audience did not match this client.");
  }
  if (!Number.isSafeInteger(claims.exp) || (claims.exp as number) <= now ||
    !Number.isSafeInteger(claims.iat) || (claims.iat as number) > now + 60 ||
    (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || (claims.nbf as number) > now))) {
    throw new ChatGptAuthError("OpenAI ID token validity period did not match. Check the system clock.");
  }
  if (options.nonce !== undefined && claims.nonce !== options.nonce) {
    throw new ChatGptAuthError("OpenAI ID token nonce did not match this login attempt.");
  }
  if (!checkText(claims.sub) || (options.subject !== undefined && claims.sub !== options.subject)) {
    throw new ChatGptAuthError("OpenAI ID token subject did not match the selected account.");
  }
  return claims.sub;
}

function parseSession(payload: Record<string, unknown>, previous?: ChatGptSession): ChatGptSession {
  const expiresIn = payload.expires_in;
  if (!checkBearer(payload.access_token) || !checkBearer(payload.refresh_token) ||
    payload.token_type !== "Bearer" || !Number.isSafeInteger(expiresIn) || (expiresIn as number) <= 0 ||
    (expiresIn as number) > 86400 || (payload.id_token !== undefined && !checkText(payload.id_token)) ||
    (payload.scope !== undefined && typeof payload.scope !== "string") ||
    (previous === undefined && (typeof payload.scope !== "string" || !checkText(payload.id_token)))) {
    throw new ChatGptAuthError("Invalid OpenAI token response. Sign in again if token rotation already occurred.");
  }
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    idToken: (payload.id_token as string | undefined) ?? previous?.idToken,
    scopes: typeof payload.scope === "string" ? payload.scope.split(" ").filter((scope) => scope.length > 0) : previous!.scopes,
    expiresAt: Date.now() + (expiresIn as number) * 1000,
  };
}

function checkPlan(session: ChatGptSession): boolean {
  return session.scopes.includes("chatgpt.tokens.use.direct") && session.scopes.includes("resource.invoke");
}

function formatAuthFailure(error: unknown): string {
  return error instanceof ChatGptAuthError ? error.message : "ChatGPT authentication failed. Check protected storage and retry.";
}

async function exchangeCode(options: {
  store: ChatGptStore;
  request: typeof fetch;
  query: URLSearchParams;
  redirectUri: string;
  verifier: string;
  nonce: string;
}): Promise<ChatGptAuthResult> {
  const previous = options.store.credentials;
  const clientId = options.query.get("client_id") ?? previous?.clientId;
  if (!clientId || clientId === "dynamic_agent_client" || clientId.length > 512 ||
    (previous !== undefined && clientId !== previous.clientId)) {
    return { success: false, message: "OpenAI did not return the expected issued client ID." };
  }
  const response = await requestAuth({
    request: options.request, path: "/api/accounts/oauth/token",
    form: new URLSearchParams({
      grant_type: "authorization_code", client_id: clientId, code: options.query.get("code")!,
      code_verifier: options.verifier, redirect_uri: options.redirectUri, resource,
    }),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    return { success: false, message: "OpenAI rejected the code exchange. Start a new login attempt." };
  }
  const session = parseSession(await readJson(response));
  const subject = await validateIdToken({
    token: session.idToken!, clientId, nonce: options.nonce,
    subject: previous?.subject, request: options.request,
  });
  await options.store.save({ version: 1, clientId, subject, session });
  return { success: true, planEnabled: checkPlan(session) };
}

export async function startChatGptLogin(options: ChatGptAuthOptions): Promise<ChatGptLogin> {
  const store = await openChatGptStore(options.directory);
  try {
    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const completed = Promise.withResolvers<ChatGptAuthResult>();
    let processing: Promise<ChatGptAuthResult> | undefined;
    let closing: Promise<void> | undefined;
    let closed = false;
    const h11 = new H11();
    const authorization = new URL(`${issuer}/api/accounts/authorize`);
    h11.use(({ req }) => {
      const url = new URL(req.url);
      if (req.method !== "GET" || url.origin !== server.url.origin || req.url.length > 16384 ||
        !["/", "/authorize", "/auth/callback"].includes(url.pathname)) {
        return createPage("Invalid authentication request.", 400);
      }
    });
    h11.get("/", () => createPage('<!doctype html><meta charset="utf-8"><title>ainep</title><h1>ainep</h1><a href="/authorize">Continue with ChatGPT</a>'));
    h11.get("/authorize", () => new Response(undefined, {
      status: 302, headers: { location: authorization.href, "cache-control": "no-store", "referrer-policy": "no-referrer" },
    }));
    h11.get("/auth/callback", async ({ req }) => {
      const query = new URL(req.url).searchParams;
      if (["state", "code", "client_id", "error", "iss"].some((name) => query.getAll(name).length > 1) ||
        !checkSecret(query.get("state") ?? "", state) ||
        (query.has("iss") && query.get("iss") !== issuer)) {
        return createPage("Invalid authentication callback.", 400);
      }
      if (closed || processing !== undefined) {
        return createPage("Authentication callback was already used.", 409);
      }
      if (query.has("error") || !query.get("code")) {
        processing = Promise.resolve({ success: false, message: "ChatGPT authorization was declined or incomplete." });
      } else {
        processing = exchangeCode({
          store, request: options.request ?? fetch, query,
          redirectUri: `${server.url.origin}/auth/callback`, verifier, nonce,
        }).catch((error: unknown) => ({ success: false, message: formatAuthFailure(error) }));
      }
      const result = await processing;
      completed.resolve(result);
      return createPage(result.success ? "Authorization saved. Return to the terminal." : "Authorization failed. Return to the terminal.");
    });
    h11.onError = () => createPage("Authentication request failed.", 500);
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, development: false,
      maxRequestBodySize: 1024, idleTimeout: 30,
      ...createServer({ h11 }),
    });
    const registration = store.credentials;
    authorization.search = new URLSearchParams({
      client_id: registration?.clientId ?? "dynamic_agent_client",
      ext_agent_host_id: store.hostId,
      response_type: "code", redirect_uri: `${server.url.origin}/auth/callback`,
      scope: scopes, resource, state, nonce,
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    if (registration === undefined) {
      authorization.searchParams.set("agent_name_hint", "ainep");
    } else if (registration.session?.idToken !== undefined) {
      authorization.searchParams.set("id_token_hint", registration.session.idToken);
    }
    if (registration?.session !== undefined && !checkPlan(registration.session)) {
      authorization.searchParams.set("prompt", "consent");
    }
    return {
      url: server.url.origin,
      completed: completed.promise,
      async close(): Promise<void> {
        if (closing === undefined) {
          closed = true;
          closing = (async (): Promise<void> => {
            await processing;
            completed.resolve({ success: false, message: "ChatGPT authorization was cancelled." });
            try {
              await server.stop(processing === undefined);
            } finally {
              await store.close();
            }
          })();
        }
        await closing;
      },
    };
  } catch (error) {
    await store.close();
    throw error;
  }
}

async function readAccessToken(options: ChatGptAuthOptions): Promise<string> {
  if (options.signal?.aborted) {
    throw new ChatGptAuthError("ChatGPT authentication was cancelled.");
  }
  const store = await openChatGptStore(options.directory);
  try {
    const credentials = store.credentials;
    const session = credentials?.session;
    if (session === undefined || credentials === undefined) {
      throw new ChatGptAuthError("ChatGPT is signed out. Run ainep login chatgpt.", "required");
    }
    if (!checkPlan(session)) {
      throw new ChatGptAuthError("ChatGPT plan usage was not granted. Run ainep login chatgpt and allow plan usage.", "plan_disabled");
    }
    if (session.expiresAt > Date.now() + 60000) {
      return session.accessToken;
    }
    const request = options.request ?? fetch;
    // Load verification keys before consuming a rotating refresh token.
    const signingKeys = await getSigningKeys(request, options.signal);
    const response = await requestAuth({
      request, path: "/api/accounts/oauth/token", signal: options.signal,
      form: new URLSearchParams({
        grant_type: "refresh_token", client_id: credentials.clientId,
        refresh_token: session.refreshToken, resource,
      }),
    });
    const payload = await readJson(response);
    if (response.status !== 200) {
      if (response.status >= 400 && response.status < 500 &&
        typeof payload.error === "string" && invalidRefreshErrors.includes(payload.error)) {
        await store.save({ version: 1, clientId: credentials.clientId, subject: credentials.subject });
        throw new ChatGptAuthError("ChatGPT session expired or was revoked. Run ainep login chatgpt.", "required");
      }
      throw new ChatGptAuthError("OpenAI rejected token refresh. Credentials were retained; retry later.");
    }
    const next = parseSession(payload, session);
    if (payload.id_token !== undefined) {
      await validateIdToken({ token: next.idToken!, clientId: credentials.clientId, subject: credentials.subject, request, signingKeys, signal: options.signal })
        .catch(() => { throw new ChatGptAuthError("Invalid refreshed OpenAI identity. Sign in again."); });
    }
    await store.save({ ...credentials, session: next });
    if (!checkPlan(next)) {
      throw new ChatGptAuthError("ChatGPT plan usage is disabled. Run ainep login chatgpt.", "plan_disabled");
    }
    return next.accessToken;
  } finally {
    await store.close();
  }
}

export async function getChatGptAccessToken(options: ChatGptAuthOptions): Promise<string> {
  return await readAccessToken(options).catch((error: unknown) => {
    if (error instanceof ChatGptAuthError) {
      throw error;
    }
    throw new ChatGptAuthError("Cannot use protected ChatGPT storage.", "storage");
  });
}

export async function getChatGptStatus(options: ChatGptAuthOptions): Promise<ChatGptStatus> {
  const store = await openChatGptStore(options.directory);
  try {
    const session = store.credentials?.session;
    return { signedIn: session !== undefined, planEnabled: session !== undefined && checkPlan(session), expiresAt: session?.expiresAt };
  } finally {
    await store.close();
  }
}

export async function logoutChatGpt(options: ChatGptAuthOptions): Promise<{ revoked: boolean }> {
  const store = await openChatGptStore(options.directory);
  try {
    const credentials = store.credentials;
    if (credentials?.session === undefined) {
      return { revoked: true };
    }
    const request = options.request ?? fetch;
    // Discovery is fixed and its endpoint must stay on the known authentication origin.
    const revoked = await (async (): Promise<boolean> => {
      const discovery = await requestAuth({ request, path: "/.well-known/openid-configuration" });
      if (discovery.status !== 200) {
        await discovery.body?.cancel();
        return false;
      }
      const metadata = await readJson(discovery);
      if (metadata.issuer !== issuer || metadata.revocation_endpoint !== `${issuer}/api/accounts/oauth/revoke`) {
        return false;
      }
      const response = await requestAuth({
        request, path: "/api/accounts/oauth/revoke",
        form: new URLSearchParams({ token: credentials.session!.refreshToken, token_type_hint: "refresh_token", client_id: credentials.clientId }),
      });
      await response.body?.cancel();
      return response.status === 200;
    })().catch(() => false);
    await store.save({ version: 1, clientId: credentials.clientId, subject: credentials.subject });
    return { revoked };
  } finally {
    await store.close();
  }
}
