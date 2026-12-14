import { useEffect, useSyncExternalStore } from "react";

export type Command = {
  id: string;
  title: string;
  group: string;
  /** Display form, e.g. "⌘N". Handling the key is up to whoever owns the shortcut. */
  shortcut?: string;
  run: () => void;
};

const registered = new Map<string, Command>();
const listeners = new Set<() => void>();
let snapshot: Command[] = [];

function changed() {
  snapshot = [...registered.values()];
  for (const l of listeners) l();
}

/** Registers commands for as long as the calling component is mounted. */
export function useCommands(commands: Command[], deps: unknown[]) {
  useEffect(() => {
    for (const c of commands) registered.set(c.id, c);
    changed();
    return () => {
      for (const c of commands) if (registered.get(c.id) === c) registered.delete(c.id);
      changed();
    };
  }, deps);
}

export function useCommandList(): Command[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => snapshot,
  );
}

export function runCommand(id: string): boolean {
  const command = registered.get(id);
  command?.run();
  return command !== undefined;
}
