#!/usr/bin/env bun
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = process.env.HQ_URL ?? "http://127.0.0.1:4800";

const HELP = `hq — hankquarters CLI

  hq ops                       list every operation and its input
  hq <op.name> [--key value]   call an operation, e.g. hq todos.update --id 3 --done true
  hq <op.name> '<json>'        call an operation with a JSON input
  hq todo <text...>            add a todo to today
  hq events [--topic name]     follow live events, one JSON object per line
  hq status                    show the running instance
  hq upgrade [--from <dir>]    test a checkout and promote it to the live instance

Talks to ${BASE} (set HQ_URL to target another instance, e.g. the dev one on :4801).`;

async function call(name: string, input: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/api/ops/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch {
    fail(`hankquarters is not reachable at ${BASE}`);
  }
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (!res.ok) fail(body.error?.message ?? `HTTP ${res.status}`);
  return body.result;
}

function fail(message: string): never {
  console.error(`hq: ${message}`);
  process.exit(1);
}

/** `--key value` pairs; values that parse as JSON (numbers, booleans, objects) are passed as such. */
export function parseFlags(args: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) fail(`unexpected argument: ${arg}`);
    let [key, value] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (value === undefined) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) value = "true";
      else value = args[++i]!;
    }
    try {
      out[key] = JSON.parse(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function print(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

async function followEvents(topic?: string) {
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/events`);
  ws.onmessage = (e) => {
    const event = JSON.parse(String(e.data));
    if (!topic || event.topic === topic) console.log(JSON.stringify(event));
  };
  ws.onerror = () => fail(`cannot follow events at ${BASE}`);
  ws.onclose = () => fail("event stream closed");
  await new Promise(() => {});
}

function upgradeSource(from?: string): string {
  if (from) return realpathSync(from);
  const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { stderr: "ignore" });
  const dir = top.stdout.toString().trim();
  if (top.exitCode === 0 && existsSync(join(dir, "scripts", "upgrade.ts"))) return dir;
  return join(homedir(), "git", "hankquarters");
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      break;
    case "ops":
      for (const op of (await (await fetch(`${BASE}/api/ops`)).json()) as { name: string; description: string }[]) {
        console.log(`${op.name.padEnd(18)} ${op.description}`);
      }
      break;
    case "todo":
      if (rest.length === 0) fail("usage: hq todo <text>");
      print(await call("todos.add", { text: rest.join(" ") }));
      break;
    case "events":
      await followEvents(parseFlags(rest).topic as string | undefined);
      break;
    case "status":
      print(await (await fetch(`${BASE}/api/health`).catch(() => fail(`not reachable at ${BASE}`))).json());
      break;
    case "upgrade": {
      const flags = parseFlags(rest);
      const src = upgradeSource(flags.from as string | undefined);
      const proc = Bun.spawn(["bun", join(src, "scripts", "upgrade.ts"), src], { stdio: ["inherit", "inherit", "inherit"] });
      process.exit(await proc.exited);
    }
    default: {
      const input = rest.length === 1 && rest[0]!.trim().startsWith("{") ? JSON.parse(rest[0]!) : parseFlags(rest);
      print(await call(cmd, input));
    }
  }
}
