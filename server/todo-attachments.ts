/** Todo attachments, shared by the daemon and the UI; no server-only imports. */

export type AttachmentKind = "session" | "file" | "url";

export type Attachment = {
  id: number;
  todo_id: number;
  kind: AttachmentKind;
  /** A Claude Code session id (local_…), an absolute file path, or a claude: / https: URL. */
  target: string;
  label: string | null;
  position: number;
  created_at: string;
};

/** The Claude desktop app's own check on session ids in its links. */
const SESSION_ID = /^local_[A-Za-z0-9-]{1,64}$/;
const SESSION_LINK = /^claude:\/\/code\/continue\?session=([^&#]+)$/;

/**
 * Reads what a session or Hank typed as an attachment. A bare `local_…` id or a
 * claude://code/continue link is a session, an absolute path (or ~/…) a file, and a claude: or
 * https: URL a link. Returns an error message for anything else, including other URL schemes.
 */
export function classifyAttachment(raw: string): { kind: AttachmentKind; target: string } | { error: string } {
  const s = raw.trim();
  const session = SESSION_LINK.exec(s)?.[1] ?? s;
  if (SESSION_ID.test(session)) return { kind: "session", target: session };
  if (SESSION_LINK.test(s)) return { error: `not a Claude Code session id: ${session}` };
  if (s.startsWith("/") || s.startsWith("~/")) {
    if (s.split("/").includes("..")) return { error: `file paths may not contain "..": ${s}` };
    return { kind: "file", target: s };
  }
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return { error: `not a session id, absolute file path or URL: ${s}` };
  }
  if (url.protocol !== "https:" && url.protocol !== "claude:") {
    return { error: `only claude: and https: links can be attached, not ${url.protocol}` };
  }
  return { kind: "url", target: s };
}

/** What opens an attachment: a claude: link for a session, the URL itself, or the file's path. */
export function attachmentHref(a: Pick<Attachment, "kind" | "target">): string {
  return a.kind === "session" ? `claude://code/continue?session=${a.target}` : a.target;
}

export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path);
}

/** A short name for the list: its label, else the file name, the host and path, or the session id. */
export function attachmentTitle(a: Pick<Attachment, "kind" | "target" | "label">): string {
  if (a.label) return a.label;
  if (a.kind === "session") return "Claude Code session";
  if (a.kind === "file") return a.target.split("/").pop() || a.target;
  const url = new URL(a.target);
  if (url.protocol === "claude:") return url.host === "claude.ai" && url.pathname.startsWith("/artifact/") ? "Claude artifact" : a.target;
  const pr = /^\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url.pathname);
  if (url.host === "github.com" && pr) return `${pr[1]}#${pr[2]}`;
  return url.host + (url.pathname === "/" ? "" : url.pathname);
}
