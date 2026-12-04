import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { d, type Schema } from "desy";

export type GeminiAuthErrorCode = "required" | "busy" | "storage" | "unavailable" | "cancelled" | "scope_missing";

export class GeminiAuthError extends Error {
  code: GeminiAuthErrorCode;

  constructor(message: string, code: GeminiAuthErrorCode = "unavailable") {
    super(message);
    this.code = code;
  }
}

export type GeminiSession = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
};

export type GeminiCredentials = {
  version: 1;
  clientId: string;
  subject: string;
  session: GeminiSession;
};

export type GeminiStore = {
  credentials?: GeminiCredentials;
  save: (credentials: GeminiCredentials) => Promise<void>;
  clear: () => Promise<void>;
  close: () => Promise<void>;
};

export function getGeminiAuthDirectory(base?: string): string {
  const directory = base ?? join(homedir(), "apps", "ainep");
  if (!isAbsolute(directory)) {
    throw new GeminiAuthError("AINEP_AUTH_DIR must be an absolute path.", "storage");
  }
  return join(directory, "gemini");
}

function createObject(fields: Record<string, Schema<any>>): ReturnType<typeof d.object> {
  const schema = d.mixed();
  schema.test((value) => Array.isArray(value) ? "Expected an object" : "");
  return schema.object(Object.assign(Object.create(null), fields));
}

function checkOpaque(value: string): string {
  for (const character of value) {
    if (character.charCodeAt(0) <= 32 || character.charCodeAt(0) >= 127) {
      return "Expected a printable value without whitespace";
    }
  }
  return "";
}

const credentialsSchema = createObject({
  version: d.number().oneOf([1]),
  clientId: d.string().max(512).test(checkOpaque),
  subject: d.string().max(256).test(checkOpaque),
  session: createObject({
    accessToken: d.string().max(32768).test(checkOpaque),
    refreshToken: d.string().max(32768).test(checkOpaque),
    expiresAt: d.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    scopes: d.array(d.string().max(256).test(checkOpaque)).min(1).max(32),
  }),
});

async function prepareDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700) {
    throw new GeminiAuthError("Gemini storage directories must belong to this user and have mode 0700.", "storage");
  }
}

async function readCredentials(path: string): Promise<GeminiCredentials | undefined> {
  // NONBLOCK also rejects a named pipe without hanging before its file type can be checked.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return;
    }
    throw new GeminiAuthError("Cannot open protected Gemini credentials safely.", "storage");
  });
  if (file === undefined) {
    return;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
      (info.mode & 0o7777) !== 0o600 || info.size > 128 * 1024) {
      throw new GeminiAuthError("Gemini credentials must be an owner-only regular file with mode 0600.", "storage");
    }
    const buffer = Buffer.alloc(128 * 1024 + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    if (length > 128 * 1024) {
      throw new GeminiAuthError("Gemini credentials exceed the storage limit.", "storage");
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)));
    if (credentialsSchema.validate(value)) {
      throw new GeminiAuthError("Invalid Gemini credential storage.", "storage");
    }
    return value as GeminiCredentials;
  } finally {
    await file.close();
  }
}

async function writeCredentials(path: string, credentials: GeminiCredentials): Promise<void> {
  if (credentialsSchema.validate(credentials)) {
    throw new GeminiAuthError("Invalid Gemini credential storage.", "storage");
  }
  const json = JSON.stringify(credentials);
  if (Buffer.byteLength(json) > 128 * 1024) {
    throw new GeminiAuthError("Gemini credentials exceed the storage limit.", "storage");
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(json);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function releaseLock(file: FileHandle, path: string): Promise<void> {
  await file.close();
  await rm(path);
}

async function openStore(directory: string): Promise<GeminiStore> {
  if (!isAbsolute(directory) || resolve(directory) === dirname(resolve(directory))) {
    throw new GeminiAuthError("Gemini storage must be an absolute private subdirectory.", "storage");
  }
  // Check the shared auth root before creating the Gemini child, including a symlink root.
  await prepareDirectory(dirname(directory));
  await prepareDirectory(directory);
  const path = join(directory, "credentials.json");
  const lockPath = join(directory, "session.lock");
  const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") {
      throw new GeminiAuthError("Gemini storage is busy. Finish the other auth operation first.", "busy");
    }
    throw new GeminiAuthError("Cannot lock protected Gemini storage.", "storage");
  });
  try {
    const credentials = await readCredentials(path);
    let closed = false;
    return {
      credentials,
      async save(next): Promise<void> {
        if (closed) {
          throw new GeminiAuthError("Gemini storage is closed.", "storage");
        }
        await writeCredentials(path, next).catch((error: unknown) => {
          if (error instanceof GeminiAuthError) {
            throw error;
          }
          throw new GeminiAuthError("Cannot save protected Gemini credentials.", "storage");
        });
      },
      async clear(): Promise<void> {
        if (closed) {
          throw new GeminiAuthError("Gemini storage is closed.", "storage");
        }
        await rm(path, { force: true }).catch(() => { throw new GeminiAuthError("Cannot remove protected Gemini credentials.", "storage"); });
      },
      async close(): Promise<void> {
        if (!closed) {
          closed = true;
          await releaseLock(lock, lockPath).catch(() => { throw new GeminiAuthError("Cannot release the Gemini storage lock.", "storage"); });
        }
      },
    };
  } catch (error) {
    await releaseLock(lock, lockPath);
    throw error;
  }
}

export async function openGeminiStore(directory: string): Promise<GeminiStore> {
  return await openStore(directory).catch((error: unknown) => {
    if (error instanceof GeminiAuthError) {
      throw error;
    }
    throw new GeminiAuthError("Cannot use protected Gemini storage. Check ownership, permissions and credential format.", "storage");
  });
}
