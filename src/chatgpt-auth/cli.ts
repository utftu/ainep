import { getChatGptStatus, logoutChatGpt, startChatGptLogin } from "./chatgpt-auth.ts";
import { ChatGptAuthError, getChatGptAuthDirectory } from "./storage.ts";

export async function runChatGptAuth(command: string, env: NodeJS.ProcessEnv): Promise<number> {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new ChatGptAuthError("TLS certificate verification must stay enabled.");
  }
  const options = { directory: getChatGptAuthDirectory(env.AINEP_AUTH_DIR) };
  if (command === "status") {
    const status = await getChatGptStatus(options);
    console.log(status.signedIn
      ? `ChatGPT signed in; plan usage ${status.planEnabled ? "enabled" : "disabled"}.`
      : "ChatGPT signed out. Run ainep login chatgpt.");
    return 0;
  }
  if (command === "logout") {
    const result = await logoutChatGpt(options);
    console.log(result.revoked
      ? "ChatGPT signed out."
      : "ChatGPT signed out locally. Remote revocation was not confirmed; disconnect ainep in ChatGPT settings.");
    return 0;
  }
  const login = await startChatGptLogin(options);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const cancel = (): void => {
    login.close().catch(() => { process.exitCode = 1; });
  };
  for (const signal of signals) {
    process.on(signal, cancel);
  }
  try {
    // Only a local landing page is shown; authorization URLs can contain a retained ID token.
    console.log(`Continue with ChatGPT: open ${login.url} in your browser. Press Ctrl+C to cancel.`);
    if (process.platform === "darwin") {
      const browser = Bun.spawn(["/usr/bin/open", login.url], { stdio: ["ignore", "ignore", "ignore"] });
      await browser.exited;
    }
    const result = await login.completed;
    if (!result.success) {
      console.error(result.message);
      return 1;
    }
    console.log(result.planEnabled
      ? "ChatGPT authorization saved; plan usage enabled."
      : "ChatGPT authorization saved; plan usage was not granted. Run ainep login chatgpt to enable it.");
    return 0;
  } finally {
    for (const signal of signals) {
      process.off(signal, cancel);
    }
    await login.close();
  }
}
