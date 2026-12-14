import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { GitHub } from "../github.ts";

export type OpContext = {
  db: Database;
  /** Broadcast a change so every UI, CLI follower and Claude watcher sees it. */
  emit: (topic: string, data?: unknown) => void;
  github: GitHub;
};

export type Op<I extends z.ZodType = z.ZodType, O = unknown> = {
  name: string;
  description: string;
  input: I;
  /** False keeps the op off the MCP endpoint, for actions only Hank takes from the UI. */
  mcp?: boolean;
  handler: (ctx: OpContext, input: z.infer<I>) => O | Promise<O>;
};

export function defineOp<I extends z.ZodType, O>(op: Op<I, O>): Op<I, O> {
  return op;
}

export type OpErrorCode = "unknown_op" | "invalid_input" | "not_found" | "conflict";

export class OpError extends Error {
  constructor(
    readonly code: OpErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type OpInfo = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  mcp: boolean;
};

export type Registry = {
  list(): OpInfo[];
  call(ctx: OpContext, name: string, rawInput: unknown): Promise<unknown>;
};

export function createRegistry(ops: Op<any, any>[]): Registry {
  const byName = new Map<string, Op<any, any>>();
  for (const op of ops) {
    if (byName.has(op.name)) throw new Error(`duplicate op ${op.name}`);
    byName.set(op.name, op);
  }
  const infos: OpInfo[] = ops.map((op) => {
    const { $schema: _, ...schema } = z.toJSONSchema(op.input, { io: "input" }) as Record<string, unknown>;
    return { name: op.name, description: op.description, inputSchema: schema, mcp: op.mcp !== false };
  });

  return {
    list: () => infos,
    async call(ctx, name, rawInput) {
      const op = byName.get(name);
      if (!op) throw new OpError("unknown_op", `unknown op: ${name}`);
      const parsed = op.input.safeParse(rawInput ?? {});
      if (!parsed.success) throw new OpError("invalid_input", z.prettifyError(parsed.error));
      return await op.handler(ctx, parsed.data);
    },
  };
}
