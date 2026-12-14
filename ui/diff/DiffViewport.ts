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
};

const MARK: Record<RowKind, string> = {
  [RowKind.File]: "",
  [RowKind.Hunk]: "",
  [RowKind.Context]: " ",
  [RowKind.Add]: "+",
  [RowKind.Del]: "-",
  [RowKind.Thread]: "",
};

/**
 * Renders a flat row list with a fixed pool of DOM nodes, whatever its length. Kept outside React
 * so scrolling never reconciles a tree: rows leaving the window give their element to rows entering
 * it, and a row that stays visible is never touched.
 */
export class DiffViewport {
  private readonly spacer = document.createElement("div");
  private readonly offsets: Float64Array;
  private readonly active = new Map<number, HTMLElement>();
  private readonly free: HTMLElement[] = [];
  private frame = 0;

  constructor(
    private readonly el: HTMLElement,
    private readonly rows: Row[],
  ) {
    this.offsets = new Float64Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) {
      this.offsets[i + 1] = this.offsets[i]! + (rows[i]![0] === RowKind.Thread ? THREAD_HEIGHT : LINE_HEIGHT);
    }
    this.el.classList.add("diff-viewport");
    this.spacer.className = "diff-spacer";
    this.spacer.style.height = `${this.offsets[rows.length]}px`;
    this.el.append(this.spacer);
    this.el.addEventListener("scroll", this.onScroll, { passive: true });
    this.render();
  }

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
    if (this.rows.length === 0) return;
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
    node.className = `diff-row ${KIND_CLASS[kind]}`;
    node.style.display = "";
    node.style.transform = `translateY(${this.offsets[index]}px)`;
    node.style.height = `${this.offsets[index + 1]! - this.offsets[index]!}px`;
    if (kind === RowKind.Thread) {
      node.innerHTML = `<div class="thread">${html}</div>`;
    } else if (kind === RowKind.File || kind === RowKind.Hunk) {
      node.innerHTML = html;
    } else {
      node.innerHTML = `<span class="ln">${oldNo || ""}</span><span class="ln">${newNo || ""}</span><span class="mk">${MARK[kind]}</span><code>${html}</code>`;
    }
  }
}
