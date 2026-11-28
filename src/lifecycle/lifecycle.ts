export type Lifecycle = {
  readonly draining: boolean;
  readonly active: number;
  signal: AbortSignal;
  enter: () => () => void;
  shutdown: (close: () => Promise<void>) => Promise<void>;
};

export function checkGracePeriod(graceMs: number): boolean {
  return Number.isSafeInteger(graceMs) && graceMs >= 0 && graceMs <= 600000;
}

export function createProbe(req: Pick<Request, "method" | "url">, draining: boolean): Response | undefined {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return;
  }
  const url = new URL(req.url);
  if (url.search) {
    return;
  }
  const headers = { "cache-control": "no-store" };
  if (url.pathname === "/ping") {
    return new Response(req.method === "HEAD" ? null : "pong", {
      headers: { ...headers, "content-type": "text/plain; charset=utf-8" },
    });
  }
  if (url.pathname === "/ready") {
    return new Response(req.method === "HEAD" ? null : JSON.stringify(draining ? ["shutdown"] : []), {
      status: draining ? 503 : 200,
      headers: { ...headers, "content-type": "application/json;charset=utf-8" },
    });
  }
}

export function createLifecycle(graceMs: number): Lifecycle {
  const cancellation = new AbortController();
  const drained = Promise.withResolvers<void>();
  let active = 0;
  let draining = false;
  let closing: Promise<void> | undefined;
  return {
    get draining(): boolean {
      return draining;
    },
    get active(): number {
      return active;
    },
    signal: cancellation.signal,
    enter(): () => void {
      active++;
      let finished = false;
      return (): void => {
        if (finished) {
          return;
        }
        finished = true;
        active--;
        if (draining && active === 0) {
          drained.resolve();
        }
      };
    },
    shutdown(close): Promise<void> {
      if (closing !== undefined) {
        return closing;
      }
      draining = true;
      if (active === 0) {
        drained.resolve();
      }
      closing = (async (): Promise<void> => {
        // The grace period ends work; cleanup must finish before the process can exit.
        const timer = setTimeout(() => cancellation.abort(), graceMs);
        try {
          await drained.promise;
        } finally {
          clearTimeout(timer);
        }
        await close();
      })();
      return closing;
    },
  };
}
