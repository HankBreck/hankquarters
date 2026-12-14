import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appliedMigrations, migrationFiles, openDb } from "../server/db.ts";

const tmp = (name: string) => mkdtempSync(join(tmpdir(), `hq-${name}-`));

test("a fresh database gets every migration exactly once", () => {
  const dir = tmp("fresh");
  openDb(dir).close();
  const db = openDb(dir);
  expect(appliedMigrations(db)).toEqual(migrationFiles());
  db.close();
});

test("migrating a database that holds data backs it up first", () => {
  const dir = tmp("backup");
  const migrations = tmp("migrations");
  writeFileSync(join(migrations, "001_a.sql"), "CREATE TABLE a (v TEXT);");
  const db = openDb(dir, migrations);
  db.run("INSERT INTO a VALUES ('keep me')");
  db.close();

  writeFileSync(join(migrations, "002_b.sql"), "CREATE TABLE b (v TEXT);");
  openDb(dir, migrations).close();

  const backups = readdirSync(join(dir, "backups"));
  expect(backups).toHaveLength(1);
  const backup = new Database(join(dir, "backups", backups[0]!));
  expect(backup.query("SELECT v FROM a").all()).toEqual([{ v: "keep me" }]);
  backup.close();
});

test("a failing migration leaves the database at its previous version", () => {
  const dir = tmp("failing");
  const migrations = tmp("migrations");
  writeFileSync(join(migrations, "001_a.sql"), "CREATE TABLE a (v TEXT);");
  openDb(dir, migrations).close();

  writeFileSync(join(migrations, "002_bad.sql"), "CREATE TABLE b (v TEXT); NOT VALID SQL;");
  expect(() => openDb(dir, migrations)).toThrow();

  const db = new Database(join(dir, "hq.db"));
  expect(appliedMigrations(db)).toEqual(["001_a.sql"]);
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'b'").all()).toEqual([]);
  db.close();
});
