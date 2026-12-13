import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const MAX_CHALLENGES = 1024;
const MAX_PER_ACCOUNT = 8;

export class AdmissionStoreUnavailable extends Error {}

export function openAdmissionStore(path, identity, initialize) {
  if (!initialize && !statSync(path).isFile()) throw new Error("Missing admission store");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 250");
    if (initialize) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS deployment (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          identity TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS challenge (
          id TEXT PRIMARY KEY,
          account_tag TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          message TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS challenge_account ON challenge (account_tag);
        CREATE INDEX IF NOT EXISTS challenge_expiry ON challenge (expires_at);
      `);
      db.prepare("INSERT OR IGNORE INTO deployment VALUES (1, ?)").run(identity);
    }
    if (db.prepare("SELECT identity FROM deployment WHERE singleton = 1").get()?.identity !== identity) {
      throw new Error("Admission store deployment mismatch");
    }

    const prune = db.prepare("DELETE FROM challenge WHERE expires_at <= ?");
    const insert = db.prepare(`
      INSERT INTO challenge (id, account_tag, expires_at, message)
      SELECT ?, ?, ?, ?
      WHERE (SELECT count(*) FROM challenge) < ?
        AND (SELECT count(*) FROM challenge WHERE account_tag = ?) < ?
    `);
    const read = db.prepare("SELECT message FROM challenge WHERE id = ? AND account_tag = ? AND expires_at > ?");
    const remove = db.prepare("DELETE FROM challenge WHERE id = ? AND account_tag = ? AND expires_at > ?");

    return {
      issue(id, tag, message, now) {
        try {
          // Pruning and checking both limits share one writer transaction across connections.
          db.exec("BEGIN IMMEDIATE");
          try {
            prune.run(now);
            const result = insert.run(
              id, tag, Number(message.expiresAt), JSON.stringify(message), MAX_CHALLENGES, tag, MAX_PER_ACCOUNT
            );
            db.exec("COMMIT");
            return result.changes === 1;
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        } catch {
          throw new AdmissionStoreUnavailable();
        }
      },
      read(id, tag, now) {
        try {
          const row = read.get(id, tag, now);
          return row && JSON.parse(row.message);
        } catch {
          throw new AdmissionStoreUnavailable();
        }
      },
      consume(id, tag, now) {
        try {
          return remove.run(id, tag, now).changes === 1;
        } catch {
          throw new AdmissionStoreUnavailable();
        }
      },
      close() { db.close(); }
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
