import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App } from "../server/app.ts";
import type { Todo } from "../server/ops/todos.ts";

let app: App;

beforeAll(() => {
  app = startApp({ port: 0, dataDir: mkdtempSync(join(tmpdir(), "hq-api-")), release: "test" });
});
afterAll(() => app.stop());

async function op(name: string, input: unknown = {}) {
  const res = await fetch(`${app.url}/api/ops/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function mcp(method: string, params?: unknown) {
  const res = await fetch(`${app.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as any).result;
}

test("todos can be added, completed, moved and deleted over HTTP", async () => {
  const { body: added } = await op("todos.add", { text: "review stack" });
  await op("todos.update", { id: added.result.id, done: true });
  const { body: moved } = await op("todos.add", { text: "later", list: "today" });
  await op("todos.update", { id: moved.result.id, list: "backlog" });

  const { body } = await op("todos.list");
  expect(body.result.today.find((t: Todo) => t.id === added.result.id).done_at).not.toBeNull();
  expect(body.result.backlog.map((t: Todo) => t.text)).toContain("later");

  await op("todos.delete", { id: moved.result.id });
  expect((await op("todos.list")).body.result.backlog.map((t: Todo) => t.text)).not.toContain("later");
});

test("unfinished todos carry over to the next day and finished ones drop off", async () => {
  const yesterday = new Date(Date.now() - 36 * 3600_000).toISOString();
  const insert = "INSERT INTO todos (text, list, position, done_at, created_at, updated_at) VALUES (?, 'today', 0, ?, ?, ?)";
  app.db.run(insert, ["open from yesterday", null, yesterday, yesterday]);
  app.db.run(insert, ["done yesterday", yesterday, yesterday, yesterday]);

  const texts = (await op("todos.list")).body.result.today.map((t: Todo) => t.text);
  expect(texts).toContain("open from yesterday");
  expect(texts).not.toContain("done yesterday");
});

test("bad input and unknown ops are rejected with a reason", async () => {
  const invalid = await op("todos.add", { text: "" });
  expect(invalid.status).toBe(400);
  expect(invalid.body.error.code).toBe("invalid_input");
  expect((await op("nope.nothing")).status).toBe(404);
});

test("requests a foreign web page could forge are refused", async () => {
  const url = `${app.url}/api/ops/todos.add`;
  const body = JSON.stringify({ text: "forged" });
  const plain = await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body });
  const foreign = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example" },
    body,
  });
  const rebound = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", host: `evil.example:${app.server.port}` },
    body,
  });
  expect([plain.status, foreign.status, rebound.status]).toEqual([415, 403, 403]);
});

test("every op is an MCP tool Claude can list and call", async () => {
  const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t" } });
  expect(init.protocolVersion).toBe("2025-06-18");

  const { tools } = await mcp("tools/list");
  const add = tools.find((t: any) => t.name === "todos_add");
  expect(add.inputSchema.type).toBe("object");
  expect(tools).toHaveLength(app.registry.list().filter((op) => op.mcp).length);

  const ok = await mcp("tools/call", { name: "todos_add", arguments: { text: "from claude" } });
  expect(JSON.parse(ok.content[0].text).text).toBe("from claude");
  const bad = await mcp("tools/call", { name: "todos_update", arguments: { id: 999999 } });
  expect(bad.isError).toBe(true);
});

test("a change made by any client is pushed to every event subscriber", async () => {
  const ws = new WebSocket(`${app.url.replace("http", "ws")}/api/events`);
  await new Promise((r) => (ws.onopen = r));
  const received = new Promise<any>((r) => (ws.onmessage = (e) => r(JSON.parse(String(e.data)))));
  await op("todos.add", { text: "pushed" });
  expect(await received).toMatchObject({ topic: "todos", data: { action: "add" } });
  ws.close();
});
