import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge, MenuItem } from "../../ui/lib/bridge.ts";

/** The only native surface the UI can reach. The UI also runs in a plain browser, without it. */
const bridge: DesktopBridge = {
  accentColor: ipcRenderer.sendSync("accent-color") as string,
  contextMenu: (items: MenuItem[]) => ipcRenderer.invoke("context-menu", items),
  setViews: (views) => ipcRenderer.send("set-views", views),
  openWindow: (hash) => ipcRenderer.send("open-window", hash),
  hideCapture: () => ipcRenderer.send("hide-capture"),
  notify: (title, body) => ipcRenderer.send("notify", { title, body }),
  openLink: (target) => ipcRenderer.send("open-link", target),
  onCommand: (listener) => {
    const handler = (_: unknown, command: string) => listener(command);
    ipcRenderer.on("command", handler);
    return () => {
      ipcRenderer.removeListener("command", handler);
    };
  },
};

contextBridge.exposeInMainWorld("hqDesktop", bridge);
