import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

export class ApiError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export async function call<T>(name: string, input: unknown = {}): Promise<T> {
  const res = await fetch(`/api/ops/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await res.json();
  if (!res.ok) throw new ApiError(body.error?.message ?? `HTTP ${res.status}`, body.error?.code);
  return body.result as T;
}

export type HqEvent = { topic: string; data: unknown; ts: number };
type Listener = (event: HqEvent) => void;

/** "*" listeners also hear a synthetic `reconnected` event, so views refetch what they missed. */
const listeners = new Map<string, Set<Listener>>();
let connected = false;
const statusListeners = new Set<() => void>();
let bootRelease: string | undefined;

function setConnected(value: boolean) {
  connected = value;
  for (const l of statusListeners) l();
}

function dispatch(event: HqEvent) {
  for (const l of listeners.get(event.topic) ?? []) l(event);
  for (const l of listeners.get("*") ?? []) l(event);
}

async function checkRelease() {
  const health = await fetch("/api/health").then((r) => r.json());
  if (bootRelease && health.release !== bootRelease) location.reload();
  bootRelease = health.release;
}

function connect(attempt = 0) {
  const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/events`);
  ws.onopen = async () => {
    const wasReconnect = attempt > 0 || bootRelease !== undefined;
    attempt = 0;
    setConnected(true);
    await checkRelease();
    if (wasReconnect) dispatch({ topic: "reconnected", data: null, ts: Date.now() });
  };
  ws.onmessage = (e) => dispatch(JSON.parse(e.data));
  ws.onclose = () => {
    setConnected(false);
    setTimeout(() => connect(attempt + 1), Math.min(250 * 2 ** attempt, 4000));
  };
}

connect();

export function onEvent(topic: string, listener: Listener): () => void {
  if (!listeners.has(topic)) listeners.set(topic, new Set());
  listeners.get(topic)!.add(listener);
  return () => listeners.get(topic)!.delete(listener);
}

export function useConnected(): boolean {
  return useSyncExternalStore(
    (cb) => {
      statusListeners.add(cb);
      return () => statusListeners.delete(cb);
    },
    () => connected,
  );
}

/** Calls a read op and calls it again whenever one of `topics` fires, or after a reconnect. */
export function useOp<T>(name: string, input: unknown, topics: string[]) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const key = JSON.stringify(input);
  const latest = useRef(0);

  const refetch = useCallback(async () => {
    const id = ++latest.current;
    try {
      const result = await call<T>(name, JSON.parse(key));
      if (id === latest.current) {
        setData(result);
        setError(undefined);
      }
    } catch (err) {
      if (id === latest.current) setError(String(err));
    }
  }, [name, key]);

  useEffect(() => {
    refetch();
    const offs = [...topics, "reconnected"].map((t) => onEvent(t, refetch));
    return () => offs.forEach((off) => off());
  }, [refetch, topics.join(",")]);

  /** Applies a change locally before the server confirms it; any later event refetches the truth. */
  const mutate = useCallback((update: (current: T) => T) => {
    latest.current++;
    setData((current) => (current === undefined ? current : update(current)));
  }, []);

  return { data, error, refetch, mutate };
}
