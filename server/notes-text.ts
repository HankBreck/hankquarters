/** Note helpers shared by the daemon and the UI; nothing here may import server-only code. */

export const MATCH_START = "\u0001";
export const MATCH_END = "\u0002";

/** The title is the first non-empty line, without its markdown prefix, as in Apple Notes. */
export function titleOf(body: string): string {
  for (const line of body.split("\n")) {
    const text = line.replace(/^\s*(#{1,6}\s+|[-*+]\s+(\[[ xX]\]\s+)?|>\s*|\d+\.\s+)/, "").trim();
    if (text) return text.slice(0, 120);
  }
  return "New Note";
}
