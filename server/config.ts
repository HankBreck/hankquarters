import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const LIVE_PORT = 4800;
export const DEV_PORT = 4801;
export const CANDIDATE_PORT = 4802;

export const REPO_ROOT = join(import.meta.dir, "..");

/** Home of the live instance: its database, backups, releases and logs. */
export function appHome(): string {
  return process.env.HQ_HOME ?? join(homedir(), "Library", "Application Support", "hankquarters");
}

export function dataDir(): string {
  return process.env.HQ_DATA ?? appHome();
}

/** The upgrade script writes RELEASE into each release directory; a checkout has none. */
export function releaseId(): string {
  const file = join(REPO_ROOT, "RELEASE");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "dev";
}
