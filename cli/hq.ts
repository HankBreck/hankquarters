#!/usr/bin/env bun
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = process.env.HQ_URL ?? "http://127.0.0.1:4800";

const HELP = `hq — hankquarters CLI

  hq ops                       list every operation
  hq help <op.name>            what an operation does and the input it takes
  hq review.guide              how to write and keep up a PR walkthrough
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

type JsonSchema = { type?: string | string[]; description?: string; enum?: unknown[]; default?: unknown; properties?: Record<string, JsonSchema>; required?: string[]; items?: JsonSchema; anyOf?: JsonSchema[] };

function typeName(s: JsonSchema): string {
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (s.anyOf) return s.anyOf.map(typeName).join(" | ");
  if (s.type === "array") return `${s.items ? typeName(s.items) : "unknown"}[]`;
  if (s.type === "object" && s.properties) return `{ ${Object.keys(s.properties).join(", ")} }`;
  return Array.isArray(s.type) ? s.type.join(" | ") : (s.type ?? "any");
}

/** Prints an op's description and inputs, nested objects (like walkthrough steps) included. */
async function describe(name: string) {
  const ops = (await (await fetch(`${BASE}/api/ops`).catch(() => fail(`not reachable at ${BASE}`))).json()) as { name: string; description: string; inputSchema: JsonSchema }[];
  const op = ops.find((o) => o.name === name);
  if (!op) fail(`no op ${name}; hq ops lists them`);
  console.log(`${op.name}\n\n${op.description}\n`);
  const fields = (schema: JsonSchema, indent: string) => {
    for (const [key, s] of Object.entries(schema.properties ?? {})) {
      const req = schema.required?.includes(key) && s.default === undefined ? "" : "?";
      const def = s.default === undefined ? "" : ` (default ${JSON.stringify(s.default)})`;
      console.log(`${indent}${key}${req}: ${typeName(s)}${def}${s.description ? `  ${s.description}` : ""}`);
      const inner = s.type === "array" ? s.items : s;
      if (inner?.type === "object" && inner.properties) fields(inner, `${indent}    `);
    }
  };
  console.log("Input:");
  fields(op.inputSchema, "  ");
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
    case "--help":
    case "-h":
      console.log(HELP);
      break;
    case "help":
      if (rest[0]) await describe(rest[0]);
      else console.log(HELP);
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
      if (rest.includes("--help")) {
        await describe(cmd);
        break;
      }
      if (cmd === "review.guide" && rest.length === 0) {
        console.log(((await call(cmd, {})) as { guide: string }).guide);
        break;
      }
      const input = rest.length === 1 && rest[0]!.trim().startsWith("{") ? JSON.parse(rest[0]!) : parseFlags(rest);
      print(await call(cmd, input));
    }
  }
}
