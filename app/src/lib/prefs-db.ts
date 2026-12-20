import { DatabaseSync } from 'node:sqlite';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';

const DB_PATH = process.env.PREFS_DB_PATH ?? join('/app/prefs', 'mintlayer_prefs.sqlite');

let _db: DatabaseSync | null = null;

function db(): DatabaseSync {
  if (!_db) {
    if (DB_PATH !== ':memory:') {
      mkdirSync(dirname(DB_PATH), { recursive: true, mode: 0o700 });
      // SQLite derives side-file permissions from the database file.
      if (process.env.ML_RUNTIME === 'desktop' && process.platform !== 'win32') {
        closeSync(openSync(DB_PATH, 'a', 0o600));
      }
    }
    _db = new DatabaseSync(DB_PATH);
    _db.exec(`CREATE TABLE IF NOT EXISTS prefs (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);
  }
  return _db;
}

export function getPref<T>(key: string): T | null {
  const row = db().prepare('SELECT value FROM prefs WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    // Corrupt row (partial write etc.) - treat as missing rather than
    // crashing every request that reads this key.
    console.error(`[prefs] corrupt JSON for key "${key}", ignoring`);
    return null;
  }
}

export function deletePref(key: string): void {
  db().prepare('DELETE FROM prefs WHERE key = ?').run(key);
}

export function setPref<T>(key: string, value: T): void {
  db().prepare('INSERT OR REPLACE INTO prefs (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
}

let _txDepth = 0;

export function withPrefsTransaction<T>(fn: () => T): T {
  const database = db();
  const depth = _txDepth;
  const sp = `sp_${depth}`;
  database.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
  _txDepth++;
  try {
    const result = fn();
    database.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (err) {
    try {
      database.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}`);
      if (depth > 0) database.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch {
      /* ignore rollback error */
    }
    throw err;
  } finally {
    _txDepth--;
  }
}

export function getStringPref(key: string): string {
  return getPref<string>(key) ?? '';
}
