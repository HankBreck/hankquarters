/** Todo dates, sections and drop placement, shared by the daemon and the UI; no server-only imports. */

export const PRIORITIES = ["none", "low", "medium", "high"] as const;
export type Priority = (typeof PRIORITIES)[number];

export type PlannedTodo = {
  id: number;
  list: "today" | "backlog";
  position: number;
  done_at: string | null;
  due_date: string | null;
};

const pad = (n: number) => String(n).padStart(2, "0");

/** The local calendar date of an instant, YYYY-MM-DD. */
export function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fromLocalDate(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y!, m! - 1, d!);
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function validDate(y: number, m: number, d: number): Date | undefined {
  const date = new Date(y, m - 1, d);
  return date.getMonth() === m - 1 && date.getDate() === d ? date : undefined;
}

/** A month and day without a year means the next one to come. */
function monthDay(now: Date, m: number, d: number, y?: number): Date | undefined {
  if (y !== undefined) return validDate(y < 100 ? 2000 + y : y, m, d);
  const thisYear = validDate(now.getFullYear(), m, d);
  if (thisYear && localDate(thisYear) >= localDate(now)) return thisYear;
  return validDate(now.getFullYear() + 1, m, d);
}

function parseDay(text: string, now: Date): Date | undefined {
  const s = text.trim().toLowerCase();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (s === "today" || s === "tod") return today;
  if (s === "tomorrow" || s === "tom" || s === "tmr") return addDays(today, 1);
  if (s === "next week") return addDays(today, ((8 - today.getDay()) % 7) || 7);
  let m = /^(?:in\s+)?\+?(\d+)\s*(d|day|days|w|wk|week|weeks)?$/.exec(s);
  if (m) return addDays(today, Number(m[1]) * (m[2]?.startsWith("w") ? 7 : 1));
  m = /^(?:next\s+)?([a-z]+)$/.exec(s);
  const weekday = m ? WEEKDAYS.findIndex((w) => m![1]!.startsWith(w) && m![1]!.length >= 3) : -1;
  if (weekday >= 0) return addDays(today, ((weekday - today.getDay() + 7) % 7) || 7);
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) return validDate(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(s);
  if (m) return monthDay(now, Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : undefined);
  m = /^([a-z]{3,})\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?$/.exec(s) ?? /^(\d{1,2})\s+([a-z]{3,})(?:\s+(\d{4}))?$/.exec(s);
  if (m) {
    const [name, day] = /^\d/.test(m[1]!) ? [m[2]!, m[1]!] : [m[1]!, m[2]!];
    const month = MONTHS.findIndex((x) => name.startsWith(x));
    if (month >= 0) return monthDay(now, month + 1, Number(day), m[3] ? Number(m[3]) : undefined);
  }
  return undefined;
}

/**
 * A due date from what Hank types: "today", "tomorrow", "+3", "2w", "fri", "next week", "12/24",
 * "dec 24", "2027-01-15". Empty or "none" clears it (null); anything else unreadable is undefined.
 */
export function parseDue(text: string, now = new Date()): string | null | undefined {
  const s = text.trim().toLowerCase();
  if (s === "" || s === "none" || s === "clear") return null;
  const day = parseDay(s, now);
  return day ? localDate(day) : undefined;
}

const NAMED_TIMES: Record<string, [number, number]> = {
  morning: [9, 0],
  noon: [12, 0],
  afternoon: [14, 0],
  evening: [18, 0],
  tonight: [20, 0],
};

function parseTime(s: string): [number, number] | undefined {
  if (NAMED_TIMES[s]) return NAMED_TIMES[s];
  const m = /^(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/.exec(s);
  if (!m || (!m[2] && !m[3])) return undefined;
  let hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  if (m[3]) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (m[3].startsWith("p") ? 12 : 0);
  }
  return hour < 24 && minute < 60 ? [hour, minute] : undefined;
}

/**
 * A reminder instant (ISO, UTC) from what Hank types: "10m", "in 2 hours", "1h30m", "3pm", "15:30",
 * "tomorrow 9am", "fri evening", or an ISO timestamp. A time alone means its next occurrence; a day
 * alone means 9 AM that day. Empty or "none" clears it (null); anything else unreadable is undefined.
 */
export function parseRemind(text: string, now = new Date()): string | null | undefined {
  const s = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (s === "" || s === "none" || s === "clear") return null;
  if (/^\d{4}-\d{2}-\d{2}t/.test(s)) {
    const d = new Date(text.trim());
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  const rel = /^(?:in )?(?:(\d+) ?(?:h|hr|hrs|hour|hours))? ?(?:(\d+) ?(?:m|min|mins|minute|minutes))?$/.exec(s);
  if (rel && (rel[1] || rel[2])) {
    return new Date(now.getTime() + (Number(rel[1] ?? 0) * 60 + Number(rel[2] ?? 0)) * 60_000).toISOString();
  }
  const words = s.split(" ");
  for (let split = words.length; split >= 0; split--) {
    const dayText = words.slice(0, split).join(" ");
    const timeText = words.slice(split).join(" ");
    const day = dayText ? parseDay(dayText, now) : undefined;
    if (dayText && !day) continue;
    const time = timeText ? parseTime(timeText) : day ? ([9, 0] as [number, number]) : undefined;
    if (!time) continue;
    const base = day ?? new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let at = new Date(base.getFullYear(), base.getMonth(), base.getDate(), time[0], time[1]);
    if (!day && at <= now) at = new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1, time[0], time[1]);
    if (day && !timeText && at <= now) return undefined;
    return at.toISOString();
  }
  return undefined;
}

export type Section = "overdue" | "today" | "upcoming" | "nodate";
export const SECTIONS: { id: Section; title: string }[] = [
  { id: "overdue", title: "Overdue" },
  { id: "today", title: "Today" },
  { id: "upcoming", title: "Upcoming" },
  { id: "nodate", title: "No Date" },
];

/**
 * Dated todos go by their date. Undated ones keep their list: Today, or No Date for the backlog.
 * A todo finished today stays in Today even if it was overdue.
 */
export function sectionOf(t: PlannedTodo, today: string): Section {
  if (!t.due_date) return t.list === "today" ? "today" : "nodate";
  if (t.due_date < today) return t.done_at ? "today" : "overdue";
  return t.due_date === today ? "today" : "upcoming";
}

/** Overdue and Upcoming run by date, then by Hank's own order; the others by his order alone. */
export function groupTodos<T extends PlannedTodo>(todos: T[], today: string): Record<Section, T[]> {
  const out: Record<Section, T[]> = { overdue: [], today: [], upcoming: [], nodate: [] };
  for (const t of todos) out[sectionOf(t, today)].push(t);
  for (const [section, items] of Object.entries(out)) {
    const byDate = section === "overdue" || section === "upcoming";
    items.sort((a, b) => (byDate ? a.due_date!.localeCompare(b.due_date!) : 0) || a.position - b.position);
  }
  return out;
}

export type Placement = { position: number; due_date: string | null; list: "today" | "backlog" };

/**
 * Where a todo lands when dropped at `index` among `items` (the target section, without it).
 * Today gives a dated todo today's date and an undated one the Today list; No Date clears the date;
 * Overdue and Upcoming give it the date of the todo above it (or below, at the top).
 */
export function placeTodo<T extends PlannedTodo>(moving: T, section: Section, items: T[], index: number, today: string): Placement {
  const prev = items[index - 1];
  const next = items[index];
  let due_date: string | null;
  let list = moving.list;
  if (section === "today") {
    due_date = moving.due_date && !(moving.done_at && moving.due_date < today) ? today : moving.due_date;
    if (!moving.due_date) list = "today";
  } else if (section === "nodate") {
    due_date = null;
    list = "backlog";
  } else {
    due_date = (prev ?? next)?.due_date ?? moving.due_date;
  }
  const byDate = section === "overdue" || section === "upcoming";
  const before = prev && (!byDate || prev.due_date === due_date) ? prev : undefined;
  const after = next && (!byDate || next.due_date === due_date) ? next : undefined;
  const position =
    before && after
      ? (before.position + after.position) / 2
      : before
        ? before.position + 1
        : after
          ? after.position - 1
          : moving.position;
  return { position, due_date, list };
}

/** "Yesterday", "Tomorrow", a weekday within the week, otherwise "Dec 24" (with the year if not this one). */
export function dueLabel(due: string, today: string): string {
  const days = Math.round((fromLocalDate(due).getTime() - fromLocalDate(today).getTime()) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days === -1) return "Yesterday";
  const d = fromLocalDate(due);
  if (days > 1 && days < 7) return d.toLocaleDateString(undefined, { weekday: "short" });
  const sameYear = due.slice(0, 4) === today.slice(0, 4);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" });
}

export function remindLabel(at: string, now = new Date()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = localDate(d);
  return day === localDate(now) ? time : `${dueLabel(day, localDate(now))} ${time}`;
}
