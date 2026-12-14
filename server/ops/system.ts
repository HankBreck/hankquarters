import { z } from "zod";
import { syntheticDiff } from "../diff/synthetic.ts";
import { defineOp } from "./registry.ts";

export const diffSynthetic = defineOp({
  name: "diff.synthetic",
  description: "Benchmark data: a synthetic PR-shaped diff as the row model the diff viewport renders.",
  input: z.object({ lines: z.number().int().min(1).max(1_000_000).default(50_000), seed: z.number().int().default(1) }),
  handler: (_ctx, { lines, seed }) => {
    const started = performance.now();
    const rows = syntheticDiff(lines, seed);
    return { rows, buildMs: Math.round(performance.now() - started) };
  },
});

export const eventsEmit = defineOp({
  name: "events.emit",
  description:
    "Broadcast a custom event to everything following the event stream (the UI and `hq events`). Useful for nudging a watcher.",
  input: z.object({ topic: z.string().min(1), data: z.unknown().optional() }),
  handler: ({ emit }, { topic, data }) => {
    emit(topic, data);
    return { emitted: topic };
  },
});

export const systemOps = [diffSynthetic, eventsEmit];
