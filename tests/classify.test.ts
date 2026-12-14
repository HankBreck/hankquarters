import { expect, test } from "bun:test";
import { classifyFile } from "../server/diff/classify.ts";

test("files sort into production, tests, migrations and generated code", () => {
  expect(
    [
      "apps/scorecard/compiler/standards.py",
      "apps/scorecard/tests/test_standards.py",
      "src/App/Scorecard/StandardEditor/Entries.test.tsx",
      "apps/scorecard/migrations/0017_member_identity.py",
      "src/types/__generated__/cc-api-scorecard/data-contracts.ts",
      "pdm.lock",
      "src/App/Scorecard/StandardEditor/Entries.tsx",
    ].map(classifyFile),
  ).toEqual(["prod", "test", "test", "migration", "generated", "generated", "prod"]);
});
