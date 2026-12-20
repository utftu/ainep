import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export class MissingSession extends Error {}

export type Continuation = { sessionId?: string; begin: (id: string) => void };

export function openSessions(directory?: string) {
  if (directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
  }
  const path = directory ? join(directory, "sessions.sqlite") : ":memory:";
  const db = new Database(path, { create: true, strict: true });
  if (directory) chmodSync(path, 0o600);
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    response TEXT PRIMARY KEY, owner TEXT NOT NULL, model TEXT NOT NULL, session TEXT NOT NULL UNIQUE
  )`);
  const select = db.query<{ model: string; session: string }, [string, string]>(
    "SELECT model, session FROM sessions WHERE response = ? AND owner = ?",
  );
  const remove = db.query("DELETE FROM sessions WHERE response = ? AND owner = ?");
  const insert = db.query("INSERT INTO sessions (response, owner, model, session) VALUES (?, ?, ?, ?)");
  const prune = db.query("DELETE FROM sessions WHERE rowid <= (SELECT rowid FROM sessions ORDER BY rowid DESC LIMIT 1 OFFSET 4096)");

  return {
    find(response: string, owner: string) {
      return select.get(response, owner);
    },
    consume(response: string, owner: string): void {
      if (!remove.run(response, owner).changes) throw new MissingSession();
    },
    save: db.transaction(({ response, owner, model, session }: {
      response: string; owner: string; model: string; session: string;
    }): void => {
      insert.run(response, owner, model, session);
      prune.run();
    }),
    close(): void {
      db.close();
    },
  };
}

export type Sessions = ReturnType<typeof openSessions>;
