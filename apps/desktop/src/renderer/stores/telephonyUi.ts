import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useBoardsUi } from './boardsUi';
import { useCanvasUi } from './canvasUi';
import { useDiskUi } from './diskUi';
import { useWikiUi } from './wikiUi';

/**
 * The «Телефония» section's UI state (ADR-0137 §5–§7): whether the section covers the column and
 * the centre (desktop), the open page of its navigation, the journal's filters and the call whose
 * detail is open. The journal's data lives in stores/sipJournal.ts.
 *
 * Exclusive with the other workspace modes like the Canvas: the boards, the Disk, the Wiki or the
 * Canvas turned on anywhere turn it off (below); a room, a day or history travel turn it off in
 * stores/ui.ts (leaveTelephony); the rail goes through features/shell/sectionNav.ts showMode.
 */

/**
 * The pages of the section (ADR-0193, CBF-314): «Звонки» (the journal), «Сейчас» (the live calls,
 * MANAGE_INTEGRATIONS or VIEW_JOURNALS), «Сотрудники», «Контакты» and the settings mode of the column
 * (features/telephony/pages.ts lists them).
 */
export type TelPage = 'calls' | 'now' | 'people' | 'contacts' | 'settings';

const TEL_PAGE_IDS: readonly TelPage[] = ['calls', 'now', 'people', 'contacts', 'settings'];

/**
 * A page id as saved before ADR-0193 (a navigation history entry, the browser's history state —
 * both survive reloads and releases) → today's: «Недавние» and the removed «Набор» are «Звонки»;
 * anything unknown too.
 */
export function telPageOf(v: unknown): TelPage {
  if (v === 'recents' || v === 'dial') return 'calls';
  return TEL_PAGE_IDS.includes(v as TelPage) ? (v as TelPage) : 'calls';
}

/**
 * The page shown for the chosen one (CBF-314 plan B1/B3, rights as they are): nothing connected —
 * the settings; the settings — MANAGE_INTEGRATIONS only; «Сейчас» — `live` (MANAGE_INTEGRATIONS or
 * VIEW_JOURNALS, CBF-314 R3); else «Звонки».
 */
export function sectionPage(chosen: TelPage, connected: boolean, manage: boolean, live = manage): TelPage {
  if (!connected) return 'settings';
  if ((chosen === 'settings' && !manage) || (chosen === 'now' && !live)) return 'calls';
  return chosen;
}

/**
 * Which calls (one request filter): all · missed · with a recording I may play (CBF-314 R6,
 * `filter=recorded`; direction is then «all»: the request takes one filter).
 */
export type Segment = 'all' | 'missed' | 'recorded';
export type Direction = 'all' | 'in' | 'out';
export type Period = 'any' | 'today' | 'yesterday' | 'week' | 'month';
/** Whose calls: mine, the workspace's (VIEW_JOURNALS), or one employee's (`user:<id>`, VIEW_JOURNALS). */
export type Scope = 'mine' | 'all' | `user:${string}`;

export interface JournalFilter {
  segment: Segment;
  direction: Direction;
  scope: Scope;
  period: Period;
  /** Digits of a number (names come with the contacts, T2/T4); trimmed. */
  q: string;
}

export const DEFAULT_FILTER: JournalFilter = { segment: 'all', direction: 'all', scope: 'mine', period: 'any', q: '' };

interface TelephonyUiState {
  active: boolean;
  setActive: (on: boolean) => void;
  page: TelPage;
  /** Takes any saved id (telPageOf): old «recents» / «dial» land on «Звонки». */
  setPage: (p: string) => void;
  /**
   * A request to focus the column's «Позвонить» field (⌘K «Позвонить…», «Набрать» of an empty
   * contacts search): `n` grows per request, `text` fills the field. Desktop only.
   */
  callFocus: { n: number; text: string };
  focusCall: (text?: string) => void;
  filter: JournalFilter;
  setFilter: (patch: Partial<JournalFilter>) => void;
  resetFilter: () => void;
  /** The call whose detail is open (desktop: the right panel; the phone pushes a screen). */
  detail: string | null;
  openDetail: (callId: string | null) => void;
  /**
   * «Сотрудники» (CBF-314 R5, the admin): the person whose internal number is edited — one row at
   * a time (desktop: in the row; phone: the sheet); rows read `extEdit === id`.
   */
  extEdit: string | null;
  editExt: (userId: string | null) => void;
  /** «Раздать номера…» is open. */
  bulk: boolean;
  openBulk: (on: boolean) => void;
}

export const useTelephonyUi = create<TelephonyUiState>()(
  persist(
    (set) => ({
      active: false,
      setActive: (active) => set((s) => (s.active === active ? s : active ? { active } : { active, detail: null })),
      page: 'calls',
      setPage: (p) =>
        set((s) => {
          const page = telPageOf(p);
          return s.page === page ? s : { page };
        }),
      callFocus: { n: 0, text: '' },
      focusCall: (text = '') => set((s) => ({ callFocus: { n: s.callFocus.n + 1, text } })),
      filter: DEFAULT_FILTER,
      setFilter: (patch) =>
        set((s) => {
          const next = { ...s.filter, ...patch };
          return (Object.keys(next) as Array<keyof JournalFilter>).every((k) => next[k] === s.filter[k]) ? s : { filter: next };
        }),
      // Back to everything; the scope a manager picked stays (it is not a narrowing «chip»).
      resetFilter: () => set((s) => ({ filter: { ...DEFAULT_FILTER, segment: s.filter.segment, scope: s.filter.scope === 'all' ? 'all' : 'mine' } })),
      detail: null,
      openDetail: (detail) => set((s) => (s.detail === detail ? s : { detail })),
      extEdit: null,
      editExt: (extEdit) => set((s) => (s.extEdit === extEdit ? s : { extEdit })),
      bulk: false,
      openBulk: (bulk) => set((s) => (s.bulk === bulk ? s : { bulk })),
    }),
    {
      name: 'calaba-telephony-ui',
      version: 1,
      // The scope a manager chose («Все звонки») is remembered; the rest starts clean.
      partialize: (s) => ({ scope: s.filter.scope === 'all' ? 'all' : 'mine' }),
      merge: (stored, cur) => {
        const p = (stored ?? {}) as { scope?: unknown };
        return { ...cur, filter: { ...cur.filter, scope: p.scope === 'all' ? 'all' : 'mine' } };
      },
    },
  ),
);

/** The filters a phone shows as chips (the segment and the scope «Мои» are not narrowing chips). */
export function activeChips(f: JournalFilter): Array<'recorded' | 'direction' | 'scope' | 'period'> {
  const out: Array<'recorded' | 'direction' | 'scope' | 'period'> = [];
  if (f.segment === 'recorded') out.push('recorded');
  if (f.direction !== 'all') out.push('direction');
  if (f.scope !== 'mine') out.push('scope');
  if (f.period !== 'any') out.push('period');
  return out;
}

/** Leaves the section (a room, a day, a board, the Disk, the Wiki or the Canvas opened from anywhere). */
export function leaveTelephony(): void {
  if (useTelephonyUi.getState().active) useTelephonyUi.getState().setActive(false);
}

// The boards, the Disk, the Wiki or the Canvas turned on from anywhere leave the section.
useBoardsUi.subscribe((s, prev) => {
  if (s.active && !prev.active) leaveTelephony();
});
useDiskUi.subscribe((s, prev) => {
  if (s.active && !prev.active) leaveTelephony();
});
useWikiUi.subscribe((s, prev) => {
  if (s.active && !prev.active) leaveTelephony();
});
useCanvasUi.subscribe((s, prev) => {
  if (s.active && !prev.active) leaveTelephony();
});
