import { readCommand } from "./agent.ts";
import { checkModel } from "./antigravity.ts";

export type Model = { slug: string; display_name: string };

export async function readModels(signal: AbortSignal, executable = "/usr/local/bin/agy"): Promise<Model[]> {
  const output = await readCommand({ command: "models", signal, executable });
  const models: Model[] = [];
  const ids = new Set<string>();
  // The pinned CLI writes tab-separated rows to stdout and progress to stderr.
  for (const row of output.split(/\r?\n/)) {
    if (row === "") {
      continue;
    }
    const [id, name, extra] = row.split("\t");
    if (!checkModel(id) || id === "antigravity" || ids.has(id) || extra !== undefined ||
      !name || !/^[A-Za-z0-9][A-Za-z0-9 .()_+-]{0,159}$/.test(name)) {
      throw new Error("Invalid Antigravity model catalog");
    }
    ids.add(id);
    models.push({ slug: id, display_name: name });
  }
  if (!models.length) {
    throw new Error("Empty Antigravity model catalog");
  }
  return models;
}
