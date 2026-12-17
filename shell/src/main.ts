import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  nativeImage,
  net,
  Notification,
  screen,
  shell,
  systemPreferences,
  Tray,
  type WebContents,
} from "electron";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.HQ_URL ?? "http://127.0.0.1:4800";
const IS_DEV_INSTANCE = BASE !== "http://127.0.0.1:4800";
const CAPTURE_SHORTCUT = process.env.HQ_CAPTURE_SHORTCUT ?? "Alt+Shift+Space";

// Electron's default profile folder, "Hankquarters", is the daemon's data folder on a
// case-insensitive disk, so the app keeps its profile in a subfolder. A dev shell gets its own,
// or its single-instance lock and window state would collide with the installed app's.
if (IS_DEV_INSTANCE) app.setName("Hankquarters Dev");
app.setPath("userData", join(app.getPath("appData"), "hankquarters", IS_DEV_INSTANCE ? "app-dev" : "app"));

if (!app.requestSingleInstanceLock()) app.quit();

type View = { id: string; label: string };

let mainWindow: BrowserWindow | undefined;
let captureWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;
let views: View[] = [];

// ---------- window state ----------

type WindowState = { x?: number; y?: number; width: number; height: number; maximized?: boolean };
const stateFile = () => join(app.getPath("userData"), "window-state.json");

function loadWindowState(): WindowState {
  const fallback = { width: 1200, height: 800 };
  if (!existsSync(stateFile())) return fallback;
  try {
    const state = JSON.parse(readFileSync(stateFile(), "utf8")) as WindowState;
    const visible = screen.getAllDisplays().some(({ workArea: a }) =>
      state.x !== undefined && state.y !== undefined &&
      state.x < a.x + a.width && state.x + state.width > a.x && state.y < a.y + a.height && state.y + 40 > a.y,
    );
    return visible ? state : { width: state.width, height: state.height };
  } catch {
    return fallback;
  }
}

function saveWindowState(win: BrowserWindow) {
  const bounds = win.getNormalBounds();
  writeFileSync(stateFile(), JSON.stringify({ ...bounds, maximized: win.isMaximized() }));
}

// ---------- loading the UI from the daemon ----------

const OFFLINE_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html><head><style>
  html { -webkit-app-region: drag; height: 100%; }
  body { margin: 0; height: 100%; display: grid; place-items: center; cursor: default; user-select: none;
    font: 13px -apple-system, system-ui; color: rgba(0,0,0,.6); background: transparent; }
  @media (prefers-color-scheme: dark) { body { color: rgba(255,255,255,.6); } }
  b { display: block; font-size: 15px; margin-bottom: 4px; color: inherit; opacity: .9; }
</style></head><body><div style="text-align:center"><b>Waiting for hankquarters…</b>
The background service at ${BASE} isn't answering yet. This window reconnects on its own.</div></body></html>`)}`;

async function daemonUp(): Promise<boolean> {
  try {
    return (await net.fetch(`${BASE}/api/health`)).ok;
  } catch {
    return false;
  }
}

/** Shows the UI once the daemon answers; until then an offline page that retries on its own. */
async function loadApp(win: BrowserWindow, hash: string) {
  while (!win.isDestroyed()) {
    if (await daemonUp()) {
      await win.loadURL(`${BASE}/${hash ? `#${hash}` : ""}`).catch(() => {});
      return;
    }
    if (!win.webContents.getURL().startsWith("data:")) await win.loadURL(OFFLINE_PAGE).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
  }
}

/** Only the daemon's own pages load in app windows; every other link opens in the browser. */
function lockDown(contents: WebContents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(BASE)) openPopout(new URL(url).hash.slice(1));
    else if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (url.startsWith(BASE) || url.startsWith("data:")) return;
    event.preventDefault();
    if (/^https?:/.test(url)) shell.openExternal(url);
  });
}

const webPreferences = {
  preload: join(app.getAppPath(), "dist", "preload.cjs"),
  contextIsolation: true,
  sandbox: true,
  scrollBounce: false,
  spellcheck: true,
};

// ---------- windows ----------

function createMainWindow() {
  const state = loadWindowState();
  const win = new BrowserWindow({
    ...state,
    minWidth: 720,
    minHeight: 460,
    show: false,
    title: app.getName(),
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 18 },
    vibrancy: "sidebar",
    visualEffectState: "followWindow",
    backgroundColor: "#00000000",
    webPreferences,
  });
  if (state.maximized) win.maximize();
  win.once("ready-to-show", () => win.show());
  let saveTimer: NodeJS.Timeout | undefined;
  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => !win.isDestroyed() && saveWindowState(win), 400);
  };
  win.on("resize", scheduleSave);
  win.on("move", scheduleSave);
  // Closing hides: the app stays resident so reopening is instant.
  win.on("close", (event) => {
    saveWindowState(win);
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  lockDown(win.webContents);
  loadApp(win, "");
  mainWindow = win;
}

function showMain(route?: string) {
  if (!mainWindow || mainWindow.isDestroyed()) createMainWindow();
  mainWindow!.show();
  mainWindow!.focus();
  if (route) send(mainWindow!, `go:${route}`);
}

function openPopout(hash: string) {
  const win = new BrowserWindow({
    width: 1000,
    height: 760,
    minWidth: 480,
    minHeight: 320,
    show: false,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 18 },
    backgroundColor: "#00000000",
    vibrancy: "content",
    visualEffectState: "followWindow",
    webPreferences,
  });
  win.once("ready-to-show", () => win.show());
  lockDown(win.webContents);
  loadApp(win, `${hash}${hash.includes("?") ? "&" : "?"}popout=1`);
}

function createCaptureWindow() {
  const win = new BrowserWindow({
    width: 620,
    height: 64,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: true,
    roundedCorners: true,
    vibrancy: "hud",
    visualEffectState: "active",
    backgroundColor: "#00000000",
    webPreferences,
  });
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.on("blur", () => win.hide());
  lockDown(win.webContents);
  loadApp(win, "capture");
  captureWindow = win;
}

function toggleCapture() {
  if (!captureWindow || captureWindow.isDestroyed()) createCaptureWindow();
  const win = captureWindow!;
  if (win.isVisible()) return win.hide();
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const [width] = win.getSize();
  win.setPosition(Math.round(display.x + (display.width - width!) / 2), Math.round(display.y + display.height * 0.28));
  send(win, "capture:reset");
  win.show();
  win.focus();
}

function send(win: BrowserWindow, command: string) {
  if (!win.isDestroyed()) win.webContents.send("command", command);
}

function sendToFocused(command: string) {
  const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
  if (win) send(win, command);
}

// ---------- menus ----------

function buildMenu() {
  const viewItems: MenuItemConstructorOptions[] = views.map((v, i) => ({
    label: v.label,
    accelerator: i < 9 ? `CmdOrCtrl+${i + 1}` : undefined,
    click: () => showMain(v.id),
  }));
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.getName(),
      submenu: [
        { role: "about" },
        { type: "separator" },
        { label: "Command Palette…", accelerator: "CmdOrCtrl+K", click: () => sendToFocused("palette") },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [
        { label: "New Todo", accelerator: "CmdOrCtrl+N", click: () => { showMain("today"); send(mainWindow!, "new-todo"); } },
        { label: "New Note", accelerator: "Alt+CmdOrCtrl+N", click: () => { showMain("notes"); send(mainWindow!, "new-note"); } },
        { label: "Quick Capture", accelerator: CAPTURE_SHORTCUT, registerAccelerator: false, click: toggleCapture },
        { type: "separator" },
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        ...viewItems,
        { type: "separator" },
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function buildTray() {
  tray = new Tray(nativeImage.createEmpty());
  tray.setTitle("hq");
  tray.setToolTip(app.getName());
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `Show ${app.getName()}`, click: () => showMain() },
      { label: "Quick Capture", accelerator: CAPTURE_SHORTCUT, registerAccelerator: false, click: toggleCapture },
      { type: "separator" },
      { role: "quit" },
    ]),
  );
}

// ---------- live daemon events: tray count and notifications ----------

async function refreshTray() {
  try {
    const res = await net.fetch(`${BASE}/api/ops/todos.list`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const { result } = (await res.json()) as { result: { today: { done_at: string | null }[] } };
    const open = result.today.filter((t) => !t.done_at).length;
    tray?.setTitle(open ? `hq ${open}` : "hq ✓");
  } catch {
    tray?.setTitle("hq ·");
  }
}

function followDaemon() {
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/events`);
  ws.onopen = refreshTray;
  ws.onmessage = (e) => {
    const event = JSON.parse(String(e.data)) as { topic: string; data: any };
    if (event.topic === "todos") refreshTray();
    if (event.topic === "notify") {
      const { title, body, route } = event.data ?? {};
      const n = new Notification({ title: title ?? app.getName(), body: body ?? "" });
      n.on("click", () => showMain(route));
      n.show();
    }
  };
  ws.onclose = () => {
    tray?.setTitle("hq ·");
    setTimeout(followDaemon, 2000);
  };
  ws.onerror = () => ws.close();
}

// ---------- IPC from the preload bridge ----------

type MenuItem = { id?: string; label?: string; enabled?: boolean; checked?: boolean; separator?: boolean; submenu?: MenuItem[] };

ipcMain.handle("context-menu", (event, items: MenuItem[]) => {
  return new Promise<string | null>((resolve) => {
    let picked: string | null = null;
    const template = (list: MenuItem[]): Electron.MenuItemConstructorOptions[] =>
      list.map((item) =>
        item.separator
          ? { type: "separator" as const }
          : item.submenu
            ? { label: item.label, enabled: item.enabled ?? true, submenu: template(item.submenu) }
            : {
                label: item.label,
                enabled: item.enabled ?? true,
                type: item.checked === undefined ? ("normal" as const) : ("checkbox" as const),
                checked: item.checked,
                click: () => (picked = item.id ?? null),
              },
      );
    const menu = Menu.buildFromTemplate(template(items));
    // `callback` runs when the menu closes, which can be just before the click handler fires.
    menu.popup({
      window: BrowserWindow.fromWebContents(event.sender) ?? undefined,
      callback: () => setTimeout(() => resolve(picked), 0),
    });
  });
});

ipcMain.on("set-views", (_event, next: View[]) => {
  if (JSON.stringify(next) === JSON.stringify(views)) return;
  views = next;
  buildMenu();
});
ipcMain.on("open-window", (_event, hash: string) => openPopout(hash));
ipcMain.on("hide-capture", () => captureWindow?.hide());
ipcMain.on("notify", (_event, { title, body }: { title: string; body: string }) => new Notification({ title, body }).show());
// The renderer is the daemon's page, but it is checked again here: only these three kinds open.
ipcMain.on("open-link", (_event, target: unknown) => {
  if (typeof target !== "string") return;
  if (/^(claude|https):\/\//.test(target)) shell.openExternal(target);
  else if (target.startsWith("/") && !target.split("/").includes("..")) {
    // Opening these would run them; show them in Finder instead.
    if (/\.(app|command|tool|terminal|sh|zsh|bash|pkg|mpkg|workflow|scpt|scptd|jar|webloc|inetloc)\/?$/i.test(target)) shell.showItemInFolder(target);
    else shell.openPath(target);
  }
});
ipcMain.on("accent-color", (event) => {
  event.returnValue = `#${systemPreferences.getAccentColor().slice(0, 6)}`;
});

// ---------- lifecycle ----------

app.on("second-instance", () => showMain());
app.on("activate", () => showMain());
app.on("before-quit", () => (quitting = true));
app.on("will-quit", () => globalShortcut.unregisterAll());

app.whenReady().then(() => {
  buildMenu();
  buildTray();
  createMainWindow();
  createCaptureWindow();
  if (!globalShortcut.register(CAPTURE_SHORTCUT, toggleCapture)) {
    console.warn(`could not register ${CAPTURE_SHORTCUT}; another app owns it`);
  }
  if (app.isPackaged && !IS_DEV_INSTANCE) app.setLoginItemSettings({ openAtLogin: true });
  followDaemon();
});
