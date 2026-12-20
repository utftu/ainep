import { createReadCache } from "./cache.ts";

type UsageWindow = {
  used_percent: number;
  remaining_percent: number;
  resets_at: number | null;
};

export type UsageGroup = { name: string; five_hours?: UsageWindow; weekly?: UsageWindow };
export type UsageGroups = { codex?: UsageGroup; gemini?: UsageGroup; third_party?: UsageGroup };
type Usage = { checked_at: number; groups: UsageGroups };

export type UsageOptions = {
  read: (signal: AbortSignal) => Promise<UsageGroups>;
  now?: () => number;
  session?: () => number;
  timeoutMs?: number;
};

export function addWindow({ group, key, remaining, reset }: {
  group: UsageGroup;
  key: "five_hours" | "weekly";
  remaining: number;
  reset: unknown;
}): void {
  if (group[key] || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) {
    throw new Error("Invalid usage window");
  }
  if (reset !== null && (typeof reset !== "number" || !Number.isSafeInteger(reset) || reset <= 0)) {
    throw new Error("Invalid reset time");
  }
  const thousandths = Math.round(remaining * 1000);
  group[key] = {
    used_percent: (100000 - thousandths) / 1000,
    remaining_percent: thousandths / 1000,
    resets_at: reset,
  };
}

function getExpiry(usage: Usage): number {
  let expires = usage.checked_at + 300;
  for (const group of Object.values(usage.groups)) {
    for (const window of [group.five_hours, group.weekly]) {
      if (window && window.resets_at !== null) {
        expires = Math.min(expires, window.resets_at);
      }
    }
  }
  return expires * 1000;
}

export function createUsageCache({ read, now = Date.now, session, timeoutMs }: UsageOptions) {
  return createReadCache({
    now, session, timeoutMs, expiresAt: getExpiry,
    async read(signal): Promise<Usage> {
      const groups = await read(signal);
      return { checked_at: Math.floor(now() / 1000), groups };
    },
  });
}
