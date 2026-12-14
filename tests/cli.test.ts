import { expect, test } from "bun:test";
import { parseFlags } from "../cli/hq.ts";

test("CLI flags become typed op input", () => {
  expect(parseFlags(["--id", "3", "--done", "--text=ship it", "--list", "backlog"])).toEqual({
    id: 3,
    done: true,
    text: "ship it",
    list: "backlog",
  });
});
