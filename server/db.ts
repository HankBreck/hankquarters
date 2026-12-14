import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export const MIGRATIONS_DIR = join(import.meta.dir, "..", "migrations");
const BACKUPS_KEPT = 30;

export function dbPath(dataDir: string): string {
  return join(dataDir, "hq.db");
}

export function openDb(dataDir: string, migrationsDir = MIGRATIONS_DIR): Database {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(dbPath(dataDir), { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  migrate(db, dataDir, migrationsDir);
  return db;
}

export function migrationFiles(migrationsDir = MIGRATIONS_DIR): string[] {
  return readdirSync(migrationsDir)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();
}

export function appliedMigrations(db: Database): string[] {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  return db
    .query<{ version: string }, []>("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((r) => r.version);
}

/**
 * Applies pending migrations, each in its own transaction. A database that already holds
 * data is backed up first, so a migration that succeeds but turns out wrong can be undone.
 */
export function migrate(db: Database, dataDir: string, migrationsDir = MIGRATIONS_DIR): string[] {
  const applied = new Set(appliedMigrations(db));
  const pending = migrationFiles(migrationsDir).filter((f) => !applied.has(f));
  if (pending.length === 0) return [];
  if (applied.size > 0) backupDb(db, dataDir, "pre-migrate");
  for (const file of pending) {
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    db.transaction(() => {
      db.exec(sql);
      db.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [
        file,
        new Date().toISOString(),
      ]);
    })();
  }
  return pending;
}

/** Consistent online copy: safe while other connections keep reading and writing. */
export function snapshotDb(db: Database, targetPath: string): void {
  rmSync(targetPath, { force: true });
  db.run("VACUUM INTO ?", [targetPath]);
}

export function backupDb(db: Database, dataDir: string, label: string): string {
  const dir = join(dataDir, "backups");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `${stamp}-${label}.db`);
  snapshotDb(db, path);
  const old = readdirSync(dir).filter((f) => f.endsWith(".db")).sort();
  for (const f of old.slice(0, Math.max(0, old.length - BACKUPS_KEPT))) rmSync(join(dir, f));
  return path;
}
