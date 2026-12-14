/** What a changed file is, for showing how much of a change is code a reviewer must read. */
export type FileKind = "prod" | "test" | "migration" | "generated";

const GENERATED = [
  /(^|\/)(__generated__|generated|gen)\//,
  /\.(gen|generated)\.[^/]+$/,
  /\.min\.(js|css)$/,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|pdm\.lock|uv\.lock|poetry\.lock|Pipfile\.lock|bun\.lockb?|Cargo\.lock|go\.sum)$/,
  /(^|\/)(openapi|swagger)\.(ya?ml|json)$/,
  /\.snap$/,
];
const TEST = [
  /(^|\/)(tests?|__tests__|testing|fixtures|e2e|cypress)\//,
  /(^|\/)test_[^/]+\.py$/,
  /_test\.(py|go|rb)$/,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)conftest\.py$/,
];
const MIGRATION = [/(^|\/)migrations\/[^/]+\.(py|sql)$/];

export function classifyFile(path: string): FileKind {
  if (GENERATED.some((r) => r.test(path))) return "generated";
  if (TEST.some((r) => r.test(path))) return "test";
  if (MIGRATION.some((r) => r.test(path))) return "migration";
  return "prod";
}
