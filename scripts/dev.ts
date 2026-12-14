/**
 * Runs a development instance with hot reload against its own data directory, seeded from a
 * snapshot of the live database so work in progress never touches Hank's real data.
 *
 *   bun run dev            reuse .dev-data, seeding it from live on first run
 *   bun run dev --fresh    start from a new snapshot of live (or empty if there is no live DB)
 *   bun run dev --empty    start from an empty database
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { appHome, DEV_PORT, REPO_ROOT } from "../server/config.ts";
import { dbPath, snapshotDb } from "../server/db.ts";

const args = new Set(process.argv.slice(2));
const dataDir = process.env.HQ_DATA ?? join(REPO_ROOT, ".dev-data");
const port = process.env.HQ_PORT ?? String(DEV_PORT);

if (args.has("--fresh") || args.has("--empty")) rmSync(dataDir, { recursive: true, force: true });

const liveDb = dbPath(appHome());
if (!existsSync(dbPath(dataDir)) && !args.has("--empty") && existsSync(liveDb)) {
  mkdirSync(dataDir, { recursive: true });
  const live = new Database(liveDb, { readonly: true });
  snapshotDb(live, dbPath(dataDir));
  live.close();
  console.log(`seeded ${dataDir} from the live database`);
}

const proc = Bun.spawn(["bun", "--hot", join(REPO_ROOT, "server", "main.ts")], {
  cwd: REPO_ROOT,
  env: { ...process.env, HQ_DATA: dataDir, HQ_PORT: port, HQ_DEV: "1" },
  stdio: ["inherit", "inherit", "inherit"],
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => proc.kill(signal));
process.exit(await proc.exited);
