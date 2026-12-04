import { expect } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type GeminiCredentials, openGeminiStore } from "./storage.ts";
import { type GeminiAuthOptions, type GeminiLogin, startGeminiLogin } from "./gemini-auth.ts";

type Call = { url: URL; form: URLSearchParams; authorization: string | null };

export type GeminiFixture = {
  base: string;
  options: GeminiAuthOptions;
  calls: Call[];
  configure: (changes: Record<string, unknown>) => void;
  authorize: (signal?: AbortSignal) => Promise<{
    login: GeminiLogin;
    authorization: URL;
    callbackUrl: URL;
    callback: (changes?: Record<string, string>) => Promise<Response>;
  }>;
  block: (path: "/token" | "/userinfo") => { entered: Promise<void>; release: () => void };
  expire: () => Promise<void>;
  credentials: () => Promise<GeminiCredentials>;
  close: () => Promise<void>;
};

export async function createGeminiFixture(): Promise<GeminiFixture> {
  const base = await mkdtemp(join(tmpdir(), "ainep-gemini-"));
  const directory = join(base, "gemini");
  const calls: Call[] = [];
  const logins: GeminiLogin[] = [];
  const gates: { path: string; entered: ReturnType<typeof Promise.withResolvers<void>>; done: ReturnType<typeof Promise.withResolvers<void>> }[] = [];
  let settings: Record<string, unknown> = {};
  let authorization: URL;
  const mock = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req): Promise<Response> {
      const path = new URL(req.url).pathname;
      const gate = gates.find((item) => item.path === path);
      if (gate !== undefined) {
        gate.entered.resolve();
        await gate.done.promise;
      }
      const specialPath = settings.specialPath ?? "/token";
      if (path === specialPath && settings.redirect) {
        return new Response(undefined, { status: 302, headers: { location: `${mock.url.origin}/leak` } });
      }
      if (path === specialPath && settings.oversized) {
        return new Response(`{"padding":"${"x".repeat(150000)}"}`, { headers: { "content-type": "application/json" } });
      }
      if (path === specialPath && settings.malformed) {
        return new Response("fixture-private-invalid-json", { headers: { "content-type": "application/json" } });
      }
      if (path === specialPath && settings.badUtf8) {
        return new Response(new Uint8Array([123, 34, 120, 34, 58, 34, 255, 34, 125]), { headers: { "content-type": "application/json" } });
      }
      if (path === "/userinfo") {
        return Response.json({ id: "fixture-google-subject", email: "fixture@example.invalid", ...settings.identity as object }, {
          status: (settings.identityStatus as number | undefined) ?? 200,
        });
      }
      if (path !== "/token") {
        throw new Error("Unexpected fixture request");
      }
      const form = new URLSearchParams(await req.text());
      expect(form.get("client_id")).toBe("fixture-client-id");
      expect(form.get("client_secret")).toBe("fixture-client-secret");
      const refreshed = form.get("grant_type") === "refresh_token";
      if (settings.failure) {
        return Response.json({ error: settings.failure, error_description: "fixture-private-upstream-message" }, {
          status: (settings.status as number | undefined) ?? 400,
        });
      }
      return Response.json({
        access_token: refreshed ? "fixture-access-refreshed" : "fixture-access-original",
        ...(refreshed ? {} : { refresh_token: "fixture-refresh-original" }),
        expires_in: 3600, token_type: "Bearer", scope: authorization.searchParams.get("scope"),
        ...(refreshed ? settings.refreshed as object : settings.tokens as object),
      });
    },
  });
  const request = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const token = url.href === "https://oauth2.googleapis.com/token";
    expect(token || url.href === "https://www.googleapis.com/oauth2/v2/userinfo?alt=json").toBe(true);
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init?.headers).has("x-gateway-token")).toBe(false);
    expect(new Headers(init?.headers).has("x-api-key")).toBe(false);
    calls.push({ url, form: new URLSearchParams(init?.body as URLSearchParams), authorization: new Headers(init?.headers).get("authorization") });
    return await fetch(`${mock.url.origin}${token ? "/token" : "/userinfo"}`, init);
  }) as typeof fetch;
  const options = { directory, request, client: { id: "fixture-client-id", secret: "fixture-client-secret" } };
  return {
    base, options, calls,
    configure(changes): void { settings = changes; },
    async authorize(signal): Promise<Awaited<ReturnType<GeminiFixture["authorize"]>>> {
      const login = await startGeminiLogin({ ...options, port: 0, signal });
      logins.push(login);
      const redirect = await fetch(`${login.url}/authorize`, { redirect: "manual" });
      expect(redirect.status).toBe(302);
      authorization = new URL(redirect.headers.get("location")!);
      const callbackUrl = new URL("/oauth-callback", login.url);
      const query = { state: authorization.searchParams.get("state")!, code: "fixture-authorization-code" };
      return {
        login, authorization, callbackUrl,
        async callback(changes = {}): Promise<Response> {
          const url = new URL(callbackUrl);
          url.search = new URLSearchParams({ ...query, ...changes }).toString();
          return await fetch(url);
        },
      };
    },
    block(path): { entered: Promise<void>; release: () => void } {
      const gate = { path, entered: Promise.withResolvers<void>(), done: Promise.withResolvers<void>() };
      gates.push(gate);
      return { entered: gate.entered.promise, release: (): void => { gate.done.resolve(); } };
    },
    async expire(): Promise<void> {
      const store = await openGeminiStore(directory);
      try {
        await store.save({ ...store.credentials!, session: { ...store.credentials!.session, expiresAt: 1 } });
      } finally {
        await store.close();
      }
    },
    async credentials(): Promise<GeminiCredentials> {
      return JSON.parse(await readFile(join(directory, "credentials.json"), "utf8"));
    },
    async close(): Promise<void> {
      for (const gate of gates) {
        gate.done.resolve();
      }
      await Promise.all(logins.map((login) => login.close()));
      await mock.stop(true);
      await rm(base, { recursive: true, force: true });
    },
  };
}

export async function signInGemini(fixture: GeminiFixture): Promise<void> {
  const attempt = await fixture.authorize();
  const response = await attempt.callback();
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("Authorization saved");
  expect(await attempt.login.completed).toEqual({ success: true });
  await attempt.login.close();
}
