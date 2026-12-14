/**
 * bun shell/build.ts            bundle main and preload into shell/dist
 * bun shell/build.ts --install  also package Hankquarters.app and install it in /Applications
 */
import { packager } from "@electron/packager";
import { cpSync, existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

const SHELL = import.meta.dir;
export const APP_NAME = "Hankquarters";
export const INSTALL_PATH = `/Applications/${APP_NAME}.app`;

export async function bundle() {
  const result = await Bun.build({
    entrypoints: [join(SHELL, "src", "main.ts"), join(SHELL, "src", "preload.ts")],
    outdir: join(SHELL, "dist"),
    target: "node",
    format: "cjs",
    external: ["electron"],
    naming: "[name].cjs",
  });
  if (!result.success) throw new AggregateError(result.logs, "shell bundle failed");
}

export async function packageAndInstall() {
  const [appDir] = await packager({
    dir: SHELL,
    out: join(SHELL, "out"),
    overwrite: true,
    platform: "darwin",
    arch: process.arch === "arm64" ? "arm64" : "x64",
    name: APP_NAME,
    appBundleId: "com.hankquarters.app",
    appCategoryType: "public.app-category.productivity",
    icon: join(SHELL, "assets", "icon.icns"),
    darwinDarkModeSupport: true,
    prune: true,
    // The app only needs its bundled code; everything else in shell/ is build input.
    ignore: (path) => path !== "" && !/^\/(dist|package\.json)/.test(path),
    quiet: true,
  });
  const built = join(appDir!, `${APP_NAME}.app`);
  const staged = `${INSTALL_PATH}.new`;
  const old = `${INSTALL_PATH}.old`;
  rmSync(staged, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  cpSync(built, staged, { recursive: true, verbatimSymlinks: true });
  if (existsSync(INSTALL_PATH)) renameSync(INSTALL_PATH, old);
  renameSync(staged, INSTALL_PATH);
  rmSync(old, { recursive: true, force: true });
  rmSync(join(SHELL, "out"), { recursive: true, force: true });
  return INSTALL_PATH;
}

if (import.meta.main) {
  await bundle();
  console.log("bundled shell/dist");
  if (process.argv.includes("--install")) console.log(`installed ${await packageAndInstall()}`);
}
