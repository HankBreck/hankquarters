import { OpError, type OpContext, type Registry } from "./ops/registry.ts";

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS =
  "hankquarters is Hank's local command center. Every tool here is also callable as `hq <op.name>` " +
  "and over HTTP, and every change you make appears live in the UI Hank keeps open.";

/** MCP tool names must match ^[a-zA-Z0-9_-]+$, so op names swap dots for underscores. */
export const toolName = (op: string) => op.replaceAll(".", "_");

type JsonRpcRequest = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: any };

/**
 * Stateless Streamable HTTP MCP endpoint: every request gets a single JSON response, and the
 * server never opens an SSE stream, which the spec allows.
 */
export async function handleMcp(req: Request, registry: Registry, ctx: OpContext, version: string) {
  let msg: JsonRpcRequest;
  try {
    msg = await req.json();
  } catch {
    return rpcError(null, -32700, "parse error");
  }
  if (msg.id === undefined || msg.id === null) return new Response(null, { status: 202 });

  const opsByTool = new Map(registry.list().filter((op) => op.mcp).map((op) => [toolName(op.name), op]));
  switch (msg.method) {
    case "initialize": {
      const requested = msg.params?.protocolVersion;
      return rpcResult(msg.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "hankquarters", version },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, {
        tools: [...opsByTool].map(([name, op]) => ({
          name,
          description: op.description,
          inputSchema: op.inputSchema,
        })),
      });
    case "tools/call": {
      const op = opsByTool.get(msg.params?.name);
      if (!op) return rpcError(msg.id, -32602, `unknown tool: ${msg.params?.name}`);
      try {
        const result = await registry.call(ctx, op.name, msg.params?.arguments ?? {});
        return rpcResult(msg.id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        });
      } catch (err) {
        if (!(err instanceof OpError)) throw err;
        return rpcResult(msg.id, { content: [{ type: "text", text: err.message }], isError: true });
      }
    }
    default:
      return rpcError(msg.id, -32601, `method not found: ${msg.method}`);
  }
}

function rpcResult(id: JsonRpcRequest["id"], result: unknown) {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function rpcError(id: JsonRpcRequest["id"] | null, code: number, message: string) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } });
}
