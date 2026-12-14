import { contextBridge, ipcRenderer } from "electron";

export type MenuItem = { id?: string; label?: string; enabled?: boolean; checked?: boolean; separator?: boolean };

/** The only native surface the UI can reach. The UI also runs in a plain browser, without it. */
const bridge = {
  accentColor: ipcRenderer.sendSync("accent-color") as string,
  contextMenu: (items: MenuItem[]): Promise<string | null> => ipcRenderer.invoke("context-menu", items),
  setViews: (views: { id: string; label: string }[]) => ipcRenderer.send("set-views", views),
  openWindow: (hash: string) => ipcRenderer.send("open-window", hash),
  hideCapture: () => ipcRenderer.send("hide-capture"),
  notify: (title: string, body: string) => ipcRenderer.send("notify", { title, body }),
  onCommand: (listener: (command: string) => void): (() => void) => {
    const handler = (_: unknown, command: string) => listener(command);
    ipcRenderer.on("command", handler);
    return () => {
      ipcRenderer.removeListener("command", handler);
    };
  },
};

export type DesktopBridge = typeof bridge;

contextBridge.exposeInMainWorld("hqDesktop", bridge);
