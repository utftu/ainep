import { constants } from "node:fs";
import { mkdir, open, rename, rm, lstat, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { d, type Schema } from "desy";

export type ChatGptAuthErrorCode = "required" | "plan_disabled" | "busy" | "storage" | "unavailable";

export class ChatGptAuthError extends Error {
  code: ChatGptAuthErrorCode;

  constructor(message: string, code: ChatGptAuthErrorCode = "unavailable") {
    super(message);
    this.code = code;
  }
}

export function getChatGptAuthDirectory(override?: string): string {
  return override ?? join(homedir(), "apps", "ainep");
}

export type ChatGptSession = {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  scopes: string[];
  expiresAt: number;
};

export type ChatGptCredentials = {
  version: 1;
  clientId: string;
  subject: string;
  session?: ChatGptSession;
};

export type ChatGptStore = {
  hostId: string;
  credentials?: ChatGptCredentials;
  save: (credentials: ChatGptCredentials) => Promise<void>;
  close: () => Promise<void>;
};

function createObject(fields: Record<string, Schema<any>>): ReturnType<typeof d.object> {
  const schema = d.mixed();
  schema.test((value) => Array.isArray(value) ? "Expected an object" : "");
  return schema.object(Object.assign(Object.create(null), fields));
}

const token = d.string().max(32768);
const sessionSchema = createObject({
  accessToken: token,
  refreshToken: token,
  idToken: d.mixed().oneOf([token]).undefinable(),
  scopes: d.array(d.string().max(256)),
  expiresAt: d.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
const credentialsSchema = createObject({
  version: d.number().oneOf([1]),
  clientId: d.string().max(512).test((value) => value === "dynamic_agent_client" ? "Expected an issued client ID" : ""),
  subject: d.string().max(512),
  session: d.mixed().oneOf([sessionSchema]).undefinable(),
});
const hostSchema = createObject({ version: d.number().oneOf([1]), hostId: d.string().max(256) });

async function readProtected(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return;
    }
    throw new ChatGptAuthError("Cannot open ChatGPT storage safely. Check ownership and permissions.", "storage");
  });
  if (file === undefined) {
    return;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 ||
      stat.uid !== process.getuid?.() || stat.size > 128 * 1024) {
      throw new ChatGptAuthError("ChatGPT storage must be an owner-only regular file with mode 0600.", "storage");
    }
    return JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

async function writeProtected(path: string, value: unknown): Promise<void> {
  // Rename a fully written private file so readers never see half of a rotating token pair.
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function unlockStore(file: FileHandle, path: string): Promise<void> {
  await file.close();
  await rm(path);
}

export async function openChatGptStore(directory: string): Promise<ChatGptStore> {
  if (!isAbsolute(directory)) {
    throw new ChatGptAuthError("AINEP_AUTH_DIR must be an absolute path.", "storage");
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new ChatGptAuthError("ChatGPT storage directory must belong to this user and have mode 0700.", "storage");
  }
  const lockPath = join(directory, "session.lock");
  // Fail closed across processes; a crashed owner's lock requires explicit operator recovery.
  const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") {
      throw new ChatGptAuthError("ChatGPT storage is busy. Retry after the other auth operation finishes.", "busy");
    }
    throw error;
  });
  try {
    let host = await readProtected(join(directory, "host.json"));
    if (host === undefined) {
      host = { version: 1, hostId: `urn:uuid:${randomUUID()}` };
      await writeProtected(join(directory, "host.json"), host);
    }
    if (hostSchema.validate(host)) {
      throw new ChatGptAuthError("Invalid ChatGPT host storage.", "storage");
    }
    const credentials = await readProtected(join(directory, "credentials.json"));
    if (credentials !== undefined && credentialsSchema.validate(credentials)) {
      throw new ChatGptAuthError("Invalid ChatGPT credential storage.", "storage");
    }
    let closed = false;
    return {
      hostId: (host as { hostId: string }).hostId,
      credentials: credentials as ChatGptCredentials | undefined,
      async save(next): Promise<void> {
        if (closed) {
          throw new ChatGptAuthError("ChatGPT storage is closed.", "storage");
        }
        await writeProtected(join(directory, "credentials.json"), next);
      },
      async close(): Promise<void> {
        if (!closed) {
          closed = true;
          await unlockStore(lock, lockPath);
        }
      },
    };
  } catch (error) {
    await unlockStore(lock, lockPath);
    throw error;
  }
}
