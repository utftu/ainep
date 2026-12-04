import { getGeminiStatus, logoutGemini, startGeminiLogin } from "./gemini-auth.ts";
import { GeminiAuthError, getGeminiAuthDirectory } from "./storage.ts";

export async function runGeminiAuth(command: string, env: NodeJS.ProcessEnv): Promise<number> {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new GeminiAuthError("TLS certificate verification must stay enabled.");
  }
  const options = { directory: getGeminiAuthDirectory(env.AINEP_AUTH_DIR) };
  if (command === "status") {
    const status = await getGeminiStatus(options);
    console.log(status.signedIn
      ? `Gemini OAuth session saved; access token ${status.expired ? "expired" : "unexpired"}. Antigravity subscription access has not been checked.`
      : "Gemini signed out. Run ainep login gemini.");
    return 0;
  }
  if (command === "logout") {
    await logoutGemini(options);
    console.log("Gemini signed out locally. Google's shared authorization was not revoked.");
    return 0;
  }
  const cancellation = new AbortController();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const cancel = (): void => {
    cancellation.abort();
  };
  for (const signal of signals) {
    process.on(signal, cancel);
  }
  let login: Awaited<ReturnType<typeof startGeminiLogin>> | undefined;
  try {
    login = await startGeminiLogin({ ...options, signal: cancellation.signal });
    if (!cancellation.signal.aborted) {
      console.log(`Continue with Google: open ${login.url} in your browser. Press Ctrl+C to cancel.`);
      if (process.platform === "darwin") {
        const browser = Bun.spawn(["/usr/bin/open", login.url], { stdio: ["ignore", "ignore", "ignore"] });
        await browser.exited;
      }
    }
    const result = await login.completed;
    if (!result.success) {
      console.error(result.message);
      return 1;
    }
    console.log("Gemini OAuth authorization saved. Antigravity subscription access has not been checked.");
    return 0;
  } finally {
    for (const signal of signals) {
      process.off(signal, cancel);
    }
    await login?.close();
  }
}
