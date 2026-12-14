/**
 * Promotes a checkout (committed or not) to the live instance without risking Hank's data:
 *
 *   1. copy the checkout into a new release directory, install, typecheck and test it there
 *   2. boot the release on a spare port against a snapshot of the live database, so its
 *      migrations and startup are proven on real data before the live database is touched
 *   3. back up the live database, point `current` at the release, restart under launchd
 *   4. confirm the live instance reports the new release; otherwise put the previous release
 *      back, restoring the backup if the new release changed the schema
 *
 * Usage: bun scripts/upgrade.ts [checkout-dir]   (normally via `hq upgrade`)
 */
import { Database } from "bun:sqlite";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appHome, CANDIDATE_PORT, LIVE_PORT, REPO_ROOT } from "../server/config.ts";
import { appliedMigrations, backupDb, dbPath, migrationFiles, snapshotDb } from "../server/db.ts";
import { APP_NAME, INSTALL_PATH } from "../shell/constants.ts";

const LABEL = "com.hankquarters.daemon";
const RELEASES_KEPT = 5;

const src = process.argv[2] ?? REPO_ROOT;
const home = appHome();
const releasesDir = join(home, "releases");
const currentLink = join(home, "current");
const liveDb = dbPath(home);
const plistPath = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const cliLink = join(homedir(), ".local", "bin", "hq");
const domain = `gui/${process.getuid!()}`;

function step(name: string) {
  console.log(`\n▸ ${name}`);
}

function run(cmd: string[], cwd: string, env: Record<string, string> = {}): string {
  const proc = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed:\n${proc.stdout.toString()}${proc.stderr.toString()}`);
  }
  return proc.stdout.toString();
}

function tryRun(cmd: string[], cwd: string): string | undefined {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "ignore" });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : undefined;
}

async function waitForRelease(port: number, release: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const health = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as { release: string };
      if (health.release === release) return true;
    } catch {}
    await Bun.sleep(200);
  }
  return false;
}

function pointCurrentAt(target: string) {
  const tmp = `${currentLink}.tmp`;
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  renameSync(tmp, currentLink);
}

function writePlist() {
  const bun = Bun.which("bun") ?? process.execPath;
  const logs = join(home, "logs");
  mkdirSync(logs, { recursive: true });
  mkdirSync(dirname(plistPath), { recursive: true });
  const path = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", join(homedir(), ".local", "bin")].join(":");
  writeFileSync(
    plistPath,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${bun}</string><string>run</string><string>server/main.ts</string></array>
  <key>WorkingDirectory</key><string>${currentLink}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HQ_PORT</key><string>${LIVE_PORT}</string>
    <key>PATH</key><string>${path}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${join(logs, "hq.out.log")}</string>
  <key>StandardErrorPath</key><string>${join(logs, "hq.err.log")}</string>
</dict>
</plist>
`,
  );
}

function isLoaded(): boolean {
  return Bun.spawnSync(["launchctl", "print", `${domain}/${LABEL}`], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}

function restartLive() {
  if (!existsSync(plistPath)) writePlist();
  if (isLoaded()) run(["launchctl", "kickstart", "-k", `${domain}/${LABEL}`], home);
  else run(["launchctl", "bootstrap", domain, plistPath], home);
}

function restoreDb(backup: string) {
  if (isLoaded()) run(["launchctl", "bootout", `${domain}/${LABEL}`], home);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(liveDb + suffix, { force: true });
  cpSync(backup, liveDb);
  run(["launchctl", "bootstrap", domain, plistPath], home);
}

function linkCli() {
  const target = join(currentLink, "cli", "hq.ts");
  const exists = existsSync(cliLink) || lstatSync(cliLink, { throwIfNoEntry: false });
  if (exists && !lstatSync(cliLink).isSymbolicLink()) {
    console.log(`  ${cliLink} exists and is not a symlink; leaving it alone`);
    return;
  }
  if (exists && readlinkSync(cliLink) === target) return;
  mkdirSync(dirname(cliLink), { recursive: true });
  rmSync(cliLink, { force: true });
  symlinkSync(target, cliLink);
  console.log(`  linked ${cliLink}`);
}

// 1. Build the release
step(`Copy ${src}`);
const sha = tryRun(["git", "rev-parse", "--short", "HEAD"], src) ?? "uncommitted";
const dirty = (tryRun(["git", "status", "--porcelain"], src) ?? "") !== "";
const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
const release = `${stamp}-${sha}${dirty ? "-dirty" : ""}`;
const releaseDir = join(releasesDir, release);
const files = run(["git", "ls-files", "-co", "--exclude-standard", "-z"], src).split("\0").filter(Boolean);
for (const file of files) {
  if (!existsSync(join(src, file))) continue;
  mkdirSync(dirname(join(releaseDir, file)), { recursive: true });
  cpSync(join(src, file), join(releaseDir, file));
}
writeFileSync(join(releaseDir, "RELEASE"), release);
console.log(`  release ${release} (${files.length} files)`);

try {
  step("Install");
  run(["bun", "install", "--frozen-lockfile"], releaseDir);
  step("Typecheck");
  run(["bun", "run", "typecheck"], releaseDir);
  step("Test");
  run(["bun", "test"], releaseDir);
} catch (err) {
  rmSync(releaseDir, { recursive: true, force: true });
  console.error(String(err));
  console.error("\n✗ Release failed its checks; the live instance was not touched.");
  process.exit(1);
}

// 2. Prove it on a copy of live data
step("Boot candidate on a snapshot of live data");
const scratch = mkdtempSync(join(tmpdir(), "hq-candidate-"));
let schemaChanges = migrationFiles(join(releaseDir, "migrations"));
if (existsSync(liveDb)) {
  const live = new Database(liveDb);
  const applied = new Set(appliedMigrations(live));
  schemaChanges = schemaChanges.filter((f) => !applied.has(f));
  snapshotDb(live, dbPath(scratch));
  live.close();
}
const candidate = Bun.spawn(["bun", "run", "server/main.ts"], {
  cwd: releaseDir,
  env: { ...process.env, HQ_DATA: scratch, HQ_PORT: String(CANDIDATE_PORT) },
  stdout: "pipe",
  stderr: "pipe",
});
let candidateOk = await waitForRelease(CANDIDATE_PORT, release, 20_000);
if (candidateOk) {
  const page = await fetch(`http://127.0.0.1:${CANDIDATE_PORT}/`).then((r) => r.text());
  const ops = await fetch(`http://127.0.0.1:${CANDIDATE_PORT}/api/ops/todos.list`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  candidateOk = page.includes("<script") && ops.ok;
}
candidate.kill();
await candidate.exited;
rmSync(scratch, { recursive: true, force: true });
if (!candidateOk) {
  console.error(await new Response(candidate.stderr).text());
  rmSync(releaseDir, { recursive: true, force: true });
  console.error("\n✗ Candidate failed to serve on live data; the live instance was not touched.");
  process.exit(1);
}
console.log(`  ok${schemaChanges.length ? `, will apply ${schemaChanges.join(", ")}` : ", no schema changes"}`);

// 3. Swap
step("Back up live database");
let backup: string | undefined;
if (existsSync(liveDb)) {
  const live = new Database(liveDb);
  backup = backupDb(live, home, "pre-upgrade");
  live.close();
  console.log(`  ${backup}`);
} else {
  console.log("  no live database yet");
}

step("Activate");
const previous = lstatSync(currentLink, { throwIfNoEntry: false }) ? readlinkSync(currentLink) : undefined;
pointCurrentAt(releaseDir);
restartLive();
linkCli();

// 4. Verify, or roll back
step("Verify live instance");
if (await waitForRelease(LIVE_PORT, release, 20_000)) {
  console.log(`  live on http://127.0.0.1:${LIVE_PORT} as ${release}`);
} else {
  console.error("  live instance did not come up on the new release; rolling back");
  if (!previous) {
    console.error("✗ No previous release to return to. Logs: " + join(home, "logs"));
    process.exit(1);
  }
  pointCurrentAt(previous);
  if (schemaChanges.length && backup) restoreDb(backup);
  else restartLive();
  const back = await waitForRelease(LIVE_PORT, previous.split("/").pop()!, 20_000);
  console.error(back ? "✗ Rolled back to the previous release." : "✗ Rollback did not come up either. Logs: " + join(home, "logs"));
  process.exit(1);
}

// 5. The desktop shell changes rarely; rebuild and reinstall it only when its inputs change.
step("Desktop app");
const shellDir = join(releaseDir, "shell");
const shellInputs = files.filter((f) => f.startsWith("shell/")).sort();
const shellHash = createHash("sha256");
for (const f of shellInputs) shellHash.update(f).update(await Bun.file(join(releaseDir, f)).bytes());
const hash = shellHash.digest("hex");
const hashFile = join(home, "shell.hash");
const installedHash = existsSync(hashFile) ? (await Bun.file(hashFile).text()).trim() : "";
if (hash === installedHash && existsSync(INSTALL_PATH)) {
  console.log("  unchanged");
} else {
  try {
    run(["bun", "install", "--frozen-lockfile"], shellDir);
    if (!existsSync(join(shellDir, "node_modules", "electron", "dist"))) run(["node", "node_modules/electron/install.js"], shellDir);
    run(["bun", "run", "typecheck:shell"], releaseDir);
    const wasRunning = tryRun(["pgrep", "-x", APP_NAME], home) !== undefined;
    if (wasRunning) {
      tryRun(["osascript", "-e", `tell application "${APP_NAME}" to quit`], home);
      await Bun.sleep(500);
    }
    run(["bun", "build.ts", "--install"], shellDir);
    writeFileSync(hashFile, hash);
    rmSync(join(shellDir, "node_modules"), { recursive: true, force: true });
    run(["open", "-a", INSTALL_PATH], home);
    console.log(`  installed ${INSTALL_PATH}${wasRunning ? " and relaunched it" : " and opened it"}`);
  } catch (err) {
    console.error(`  ! desktop app not updated; the live instance is fine.\n${String(err)}`);
  }
}

step("Prune old releases");
const keep = new Set([releaseDir, previous].filter(Boolean));
const all = readdirSync(releasesDir).sort();
for (const name of all.slice(0, Math.max(0, all.length - RELEASES_KEPT))) {
  const dir = join(releasesDir, name);
  if (!keep.has(dir)) rmSync(dir, { recursive: true, force: true });
}
console.log("\n✓ Upgrade complete.");
