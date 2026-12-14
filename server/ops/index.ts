import { canvasOps } from "./canvas.ts";
import { noteOps } from "./notes.ts";
import { createRegistry } from "./registry.ts";
import { reviewOps } from "./reviews.ts";
import { systemOps } from "./system.ts";
import { todoOps } from "./todos.ts";

export function buildRegistry() {
  return createRegistry([...todoOps, ...noteOps, ...canvasOps, ...reviewOps, ...systemOps]);
}
