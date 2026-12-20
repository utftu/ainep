export type CacheOptions<T> = {
  read: (signal: AbortSignal) => Promise<T>;
  now?: () => number;
  session?: () => number;
  timeoutMs?: number;
  expiresAt?: (value: T) => number;
};

export function createReadCache<T>({
  read, now = Date.now, session = () => 0, timeoutMs = 20_000, expiresAt,
}: CacheOptions<T>) {
  let cached: { value: T; expires: number; version: number } | undefined;
  let active: { result: Promise<T>; controller: AbortController; clients: number; version: number } | undefined;

  async function refresh(controller: AbortController, version: number): Promise<T> {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
    const value = await read(signal);
    signal.throwIfAborted();
    if (session() !== version) {
      throw new Error("Session changed during read");
    }
    const expires = expiresAt ? expiresAt(value) : now() + 300_000;
    cached = { value, expires, version };
    return value;
  }

  async function get(signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const version = session();
    if (cached?.version === version && now() < cached.expires) {
      return cached.value;
    }
    cached = undefined;
    if (active && active.version !== version) {
      throw new Error("Login changed");
    }
    if (!active) {
      const controller = new AbortController();
      const result = refresh(controller, version).finally(() => { active = undefined; });
      active = { controller, result, clients: 0, version };
    }
    const request = active;
    request.clients++;
    // A disconnected client must not cancel another client's read.
    function disconnect(): void {
      request.clients--;
      if (request.clients === 0) {
        request.controller.abort();
      }
    }
    signal.addEventListener("abort", disconnect, { once: true });
    try {
      return await request.result;
    } finally {
      signal.removeEventListener("abort", disconnect);
    }
  }

  async function stop(): Promise<void> {
    const pending = active;
    pending?.controller.abort();
    await pending?.result.catch(() => undefined);
  }

  return { get, stop };
}
