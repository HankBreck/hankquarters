import { type Row, RowKind } from "../../server/diff/rows.ts";

const LINE_HEIGHT = 20;
const THREAD_HEIGHT = 72;
const OVERSCAN_PX = 600;

const KIND_CLASS: Record<RowKind, string> = {
  [RowKind.File]: "r-file",
  [RowKind.Hunk]: "r-hunk",
  [RowKind.Context]: "r-ctx",
  [RowKind.Add]: "r-add",
  [RowKind.Del]: "r-del",
  [RowKind.Thread]: "r-thread",
  [RowKind.Split]: "r-split",
};

const MARK: Record<RowKind, string> = {
  [RowKind.File]: "",
  [RowKind.Hunk]: "",
  [RowKind.Context]: " ",
  [RowKind.Add]: "+",
  [RowKind.Del]: "-",
  [RowKind.Thread]: "",
  [RowKind.Split]: "",
};

export type ViewportOptions = {
  threadHeight?: number;
  /** Extra classes for a row, e.g. selection; re-read for visible rows by refresh(). */
  rowClass?: (index: number) => string;
  onRowMouseDown?: (index: number, event: MouseEvent) => void;
  onRowContextMenu?: (index: number, event: MouseEvent) => void;
};

/**
 * Renders a flat row list with a fixed pool of DOM nodes, whatever its length. Kept outside React
 * so scrolling never reconciles a tree: rows leaving the window give their element to rows entering
 * it, and a row that stays visible is never touched.
 */
export class DiffViewport {
  private readonly spacer = document.createElement("div");
  private offsets: Float64Array = new Float64Array(1);
  private readonly active = new Map<number, HTMLElement>();
  private readonly free: HTMLElement[] = [];
  private frame = 0;

  constructor(
    private readonly el: HTMLElement,
    private rows: Row[],
    private readonly opts: ViewportOptions = {},
  ) {
    this.el.classList.add("diff-viewport");
    this.spacer.className = "diff-spacer";
    this.el.append(this.spacer);
    this.el.addEventListener("scroll", this.onScroll, { passive: true });
    this.el.addEventListener("mousedown", this.onMouseDown);
    this.el.addEventListener("contextmenu", this.onContextMenu);
    this.setRows(rows);
  }

  /** Swaps in a new row list, keeping the scroll position; every visible row is redrawn. */
  setRows(rows: Row[]) {
    this.rows = rows;
    const threadHeight = this.opts.threadHeight ?? THREAD_HEIGHT;
    this.offsets = new Float64Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) {
      this.offsets[i + 1] = this.offsets[i]! + (rows[i]![0] === RowKind.Thread ? threadHeight : LINE_HEIGHT);
    }
    this.spacer.style.height = `${this.offsets[rows.length]}px`;
    this.refresh();
  }

  /** Lets rows be wider than the viewport, so long lines scroll sideways instead of being cut off. */
  setContentWidth(px: number) {
    this.spacer.style.minWidth = `${px}px`;
  }

  /** Redraws the visible rows, e.g. after the selection changed. */
  refresh() {
    for (const node of this.active.values()) this.free.push(node);
    this.active.clear();
    this.render();
  }

  rowTop(index: number): number {
    return this.offsets[Math.max(0, Math.min(index, this.rows.length))]!;
  }

  /** Scrolls only if the row is outside the visible area, leaving it a third of the way down. */
  reveal(index: number) {
    const top = this.rowTop(index);
    const view = this.el.scrollTop;
    if (top < view || top + LINE_HEIGHT > view + this.el.clientHeight) {
      this.el.scrollTop = Math.max(0, top - this.el.clientHeight / 3);
      this.render();
    }
  }

  private rowFromEvent(e: MouseEvent): number | undefined {
    const node = (e.target as HTMLElement).closest<HTMLElement>(".diff-row");
    return node?.dataset.index === undefined ? undefined : Number(node.dataset.index);
  }

  private onMouseDown = (e: MouseEvent) => {
    const index = this.rowFromEvent(e);
    if (index !== undefined) this.opts.onRowMouseDown?.(index, e);
  };

  private onContextMenu = (e: MouseEvent) => {
    const index = this.rowFromEvent(e);
    if (index !== undefined) this.opts.onRowContextMenu?.(index, e);
  };

  get totalHeight(): number {
    return this.offsets[this.rows.length]!;
  }

  get renderedRows(): number {
    return this.active.size;
  }

  scrollToRow(index: number) {
    this.el.scrollTop = this.offsets[Math.max(0, Math.min(index, this.rows.length - 1))]!;
    this.render();
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.el.removeEventListener("scroll", this.onScroll);
    this.el.removeEventListener("mousedown", this.onMouseDown);
    this.el.removeEventListener("contextmenu", this.onContextMenu);
    this.el.replaceChildren();
  }

  private onScroll = () => {
    if (!this.frame) {
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.render();
      });
    }
  };

  /** Index of the last row starting at or above `y`. */
  private rowAt(y: number): number {
    let lo = 0;
    let hi = this.rows.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.offsets[mid]! <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  render() {
    if (this.rows.length === 0) {
      for (const node of this.free) node.style.display = "none";
      return;
    }
    const top = Math.max(0, this.el.scrollTop - OVERSCAN_PX);
    const bottom = this.el.scrollTop + this.el.clientHeight + OVERSCAN_PX;
    const first = this.rowAt(top);
    let last = first;
    while (last < this.rows.length - 1 && this.offsets[last + 1]! < bottom) last++;

    for (const [index, node] of this.active) {
      if (index < first || index > last) {
        this.active.delete(index);
        this.free.push(node);
      }
    }
    for (let i = first; i <= last; i++) {
      if (this.active.has(i)) continue;
      const node = this.free.pop() ?? this.spacer.appendChild(document.createElement("div"));
      this.fill(node, i);
      this.active.set(i, node);
    }
    for (const node of this.free) node.style.display = "none";
  }

  private fill(node: HTMLElement, index: number) {
    const [kind, oldNo, newNo, html] = this.rows[index]!;
    const extra = this.opts.rowClass?.(index);
    node.className = extra ? `diff-row ${KIND_CLASS[kind]} ${extra}` : `diff-row ${KIND_CLASS[kind]}`;
    node.dataset.index = String(index);
    node.style.display = "";
    node.style.transform = `translateY(${this.offsets[index]}px)`;
    node.style.height = `${this.offsets[index + 1]! - this.offsets[index]!}px`;
    if (kind === RowKind.Thread) {
      node.innerHTML = `<div class="thread">${html}</div>`;
    } else if (kind === RowKind.File && (oldNo || newNo)) {
      // File rows carry the file's added and removed line counts in the number slots.
      node.innerHTML = `<span class="file-name">${html}</span><span class="file-stat"><span class="plus">+${oldNo}</span> <span class="minus">−${newNo}</span></span>`;
    } else if (kind === RowKind.File || kind === RowKind.Hunk || kind === RowKind.Split) {
      node.innerHTML = html;
    } else {
      node.innerHTML = `<span class="ln">${oldNo || ""}</span><span class="ln">${newNo || ""}</span><span class="mk">${MARK[kind]}</span><code>${html}</code>`;
    }
  }
}
