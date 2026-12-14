import type { DesktopBridge, MenuItem } from "../../shell/src/preload.ts";

declare global {
  interface Window {
    hqDesktop?: DesktopBridge;
  }
}

/** Present when running inside the Hankquarters app; the same UI still works in a browser. */
export const desktop = window.hqDesktop;
export const isDesktop = desktop !== undefined;

if (desktop) {
  document.documentElement.classList.add("desktop");
  document.documentElement.style.setProperty("--accent", desktop.accentColor);
}

/** A native context menu in the app; in a browser, nothing (the browser's own menu shows). */
export async function contextMenu(event: React.MouseEvent, items: MenuItem[]): Promise<string | null> {
  if (!desktop) return null;
  event.preventDefault();
  return desktop.contextMenu(items);
}
