/** The contract between the UI and the desktop shell's preload script. */

export type MenuItem = {
  id?: string;
  label?: string;
  enabled?: boolean;
  checked?: boolean;
  separator?: boolean;
  submenu?: MenuItem[];
};

export type DesktopBridge = {
  accentColor: string;
  contextMenu: (items: MenuItem[]) => Promise<string | null>;
  setViews: (views: { id: string; label: string }[]) => void;
  openWindow: (hash: string) => void;
  hideCapture: () => void;
  notify: (title: string, body: string) => void;
  /** Opens a claude: or https: link with its app, or an absolute file path with its default app. */
  openLink: (target: string) => void;
  /** Commands sent by menus and shortcuts; returns an unsubscribe function. */
  onCommand: (listener: (command: string) => void) => () => void;
};
