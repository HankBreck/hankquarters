/**
 * The flat row model the diff viewport renders. A whole PR is one list of rows, so one
 * virtualized viewport can scroll every file, hunk and thread without per-file editors.
 */
export const RowKind = {
  File: 0,
  Hunk: 1,
  Context: 2,
  Add: 3,
  Del: 4,
  Thread: 5,
  /** A side-by-side row whose HTML already holds both halves. */
  Split: 6,
} as const;

export type RowKind = (typeof RowKind)[keyof typeof RowKind];

/** [kind, old line number or 0, new line number or 0, pre-rendered HTML] */
export type Row = [RowKind, number, number, string];
