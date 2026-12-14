import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App } from "../server/app.ts";

let app: App;

beforeAll(() => {
  app = startApp({ port: 0, dataDir: mkdtempSync(join(tmpdir(), "hq-notes-")), release: "test" });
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

const search = async (query: string) =>
  ((await op("notes.list", { query })).body.result as { title: string }[]).map((n) => n.title);

test("search matches word prefixes, follows edits, deletes and restores, and survives any input", async () => {
  const kafka = (await op("notes.create", { body: "# Kafka runbook\nrotate the MSK credentials" })).body.result;
  const other = (await op("notes.create", { body: "Standup\nmentioned kafka lag" })).body.result;
  expect(kafka.title).toBe("Kafka runbook");

  expect(await search("kaf")).toEqual(["Kafka runbook", "Standup"]);
  expect(await search("rotat credential")).toEqual(["Kafka runbook"]);

  await op("notes.update", { id: other.id, body: "Standup\nnothing to report" });
  await op("notes.delete", { id: kafka.id });
  expect(await search("kafka")).toEqual([]);
  await op("notes.restore", { id: kafka.id });
  expect(await search("kafka")).toEqual(["Kafka runbook"]);

  expect((await op("notes.list", { query: `"AND (* NEAR` })).status).toBe(200);
});

test("a stale edit is refused as a conflict, and append never overwrites", async () => {
  const note = (await op("notes.create", { body: "Plan" })).body.result;
  await op("notes.append", { id: note.id, text: "- added by Claude" });

  const stale = await op("notes.update", { id: note.id, body: "Plan\nmine", expected_updated_at: note.updated_at });
  expect(stale.status).toBe(409);
  expect((await op("notes.get", { id: note.id })).body.result.body).toBe("Plan\n\n- added by Claude");
});
