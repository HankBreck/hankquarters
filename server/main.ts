import { startApp, type App } from "./app.ts";
import { dataDir, LIVE_PORT, releaseId } from "./config.ts";

declare global {
  var __hqApp: App | undefined;
  var __hqSignalsBound: boolean | undefined;
}

// Under `bun --hot` this module re-runs on every edit; stop the previous instance first so the
// port and database handle are released.
await globalThis.__hqApp?.stop();

const app = startApp({
  port: Number(process.env.HQ_PORT ?? LIVE_PORT),
  dataDir: dataDir(),
  release: releaseId(),
  dev: process.env.HQ_DEV === "1",
  pollGitHub: true,
});
globalThis.__hqApp = app;
console.log(`hankquarters ${releaseId()} listening on ${app.url} (data: ${dataDir()})`);

if (!globalThis.__hqSignalsBound) {
  globalThis.__hqSignalsBound = true;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, async () => {
      await globalThis.__hqApp?.stop();
      process.exit(0);
    });
  }
}
