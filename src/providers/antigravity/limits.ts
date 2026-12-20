import { addWindow, type UsageGroup, type UsageGroups } from "../usage.ts";

import { readCommand } from "./agent.ts";

function parseReset(value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    throw new Error("Invalid Antigravity reset");
  }
  return Math.floor(Date.parse(value) / 1000);
}

function parseGroups(output: string): UsageGroups {
  const result = JSON.parse(output);
  const entries = result?.command?.data?.groups;
  if (result?.status !== "SUCCESS" || result.command?.name !== "usage" || !Array.isArray(entries) || !entries.length) {
    throw new Error("Missing Antigravity usage");
  }

  const groups: UsageGroups = {};
  for (const entry of entries) {
    if (!Array.isArray(entry?.buckets) || !entry.buckets.length) {
      throw new Error("Missing Antigravity windows");
    }
    // Only the pinned CLI's quota identifiers determine public group keys.
    const first = entry.buckets[0]?.id;
    const prefix = first === "gemini-weekly" || first === "gemini-5h" ? "gemini" : "3p";
    const key = prefix === "gemini" ? "gemini" : "third_party";
    if (groups[key]) {
      throw new Error("Duplicate Antigravity group");
    }
    const group: UsageGroup = { name: key === "gemini" ? "Gemini Models" : "Claude and GPT models" };
    for (const bucket of entry.buckets) {
      const window = bucket?.window;
      const fraction = bucket?.remaining_fraction;
      if ((window !== "5h" && window !== "weekly") || bucket.id !== prefix + "-" + window ||
        typeof fraction !== "number" || fraction < 0 || fraction > 1) {
        throw new Error("Invalid Antigravity window");
      }
      addWindow({
        group, key: window === "5h" ? "five_hours" : "weekly",
        remaining: fraction * 100, reset: parseReset(bucket.reset_time),
      });
    }
    groups[key] = group;
  }
  return groups;
}

export async function readLimits(signal: AbortSignal, executable = "/usr/local/bin/agy"): Promise<UsageGroups> {
  const output = await readCommand({ command: "usage", signal, executable });
  return parseGroups(output);
}
