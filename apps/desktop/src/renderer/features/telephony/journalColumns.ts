/*
 * «Звонки» on the desktop as a table (CBF-314 C2, ADR-0193): which columns the journal shows at
 * which width of the centre, their widths, and where the call's detail goes at which width of the
 * window. Pure (journalColumns.test.ts); the list measures its own width and re-renders the rows
 * only when the layout crosses a threshold.
 */

/** A column of the table, left to right; «rec» — ▶ of a recording I may play (CBF-314 R6). */
export type JournalColumn = 'dir' | 'who' | 'employee' | 'when' | 'wait' | 'talk' | 'result' | 'rec' | 'call';

/**
 * full — every column; noWait — «Ждал» goes into the detail (the centre < 740); compact — the
 * two-line row of 52 px (the centre < 620): «Кто» over «Итог · Сотрудник», on the right
 * «Разговор», «Когда» and the handset.
 */
export type JournalLayout = 'full' | 'noWait' | 'compact';

/**
 * The centre's width from which «Ждал» shows. 740, not the plan's 760: a 1440 window with the
 * default 256 px column and the 360 px detail leaves the centre 752 — the full table there.
 */
export const JOURNAL_FULL_MIN = 740;
/**
 * The centre's width from which the journal is a table (narrower — the two-line row). 628, not the
 * plan's 640: a 960 window with the default 256 px column leaves the list 630 px (the rail 72 and
 * the column 256, each with its 1 px line) — the table there, 2 px to spare (R2 had 620; the ▶
 * column of R6 took 32 of it from «Итог» and «Кто»).
 */
export const JOURNAL_TABLE_MIN = 628;
/** The bar's width under which the search pill folds into its icon (the chips keep their room). */
export const JOURNAL_BAR_SEARCH_MIN = 820;
/**
 * The window's width from which the call's / contact's detail is a column beside the list (the
 * rule of the members column, stores/ui.ts MEMBERS_COLUMN_MIN); narrower, it takes the list's place.
 */
export const DETAIL_COLUMN_MIN = 1200;

export function journalLayout(centreWidth: number): JournalLayout {
  if (centreWidth >= JOURNAL_FULL_MIN) return 'full';
  if (centreWidth >= JOURNAL_TABLE_MIN) return 'noWait';
  return 'compact';
}

/** The detail beside the list (a column) or instead of it (the centre shows the detail, «‹» back). */
export const detailPlacement = (windowWidth: number): 'column' | 'replace' => (windowWidth >= DETAIL_COLUMN_MIN ? 'column' : 'replace');

/**
 * Widths in px, the cells' own padding included (the grid has no gaps: the header and the rows share
 * it exactly); «who» is flexible. 150 and the employee 122 (the plan: 180 and 150): at the 628
 * threshold — a 960 window — the rest leaves «who» exactly 150 px, at 740 (the full table) 198.
 */
export const COLUMN_WIDTH: Readonly<Record<Exclude<JournalColumn, 'who'>, number>> = {
  dir: 28,
  employee: 122,
  when: 64,
  wait: 64, // 52 of figures + pr-3, so «Ждал» does not run into «Разговор»
  talk: 56,
  result: 112,
  rec: 32,
  call: 32,
};
export const WHO_MIN = 150;

const FULL: readonly JournalColumn[] = ['dir', 'who', 'employee', 'when', 'wait', 'talk', 'result', 'rec', 'call'];
const NO_WAIT: readonly JournalColumn[] = FULL.filter((c) => c !== 'wait');

/** The columns of a table layout (compact has none: it is a two-line row). */
export function journalColumns(layout: JournalLayout): readonly JournalColumn[] {
  return layout === 'full' ? FULL : layout === 'noWait' ? NO_WAIT : [];
}

/** The CSS `grid-template-columns` shared by the header and every row (so the columns line up). */
export function gridTemplate(layout: JournalLayout): string {
  return journalColumns(layout)
    .map((c) => (c === 'who' ? `minmax(${WHO_MIN}px, 1fr)` : `${COLUMN_WIDTH[c]}px`))
    .join(' ');
}

/** Columns whose content sits at the right edge (numbers line up by their last digit). */
export const RIGHT_ALIGNED: ReadonlySet<JournalColumn> = new Set(['wait', 'talk']);

/**
 * ↑ / ↓ over the journal: the next id from `cur` (nothing selected — the first or the last one);
 * stays at the ends.
 */
export function stepCursor(ids: readonly string[], cur: string | null, dir: 1 | -1): string | null {
  if (!ids.length) return null;
  const i = cur ? ids.indexOf(cur) : -1;
  if (i < 0) return dir === 1 ? (ids[0] ?? null) : (ids[ids.length - 1] ?? null);
  return ids[Math.min(ids.length - 1, Math.max(0, i + dir))] ?? null;
}
