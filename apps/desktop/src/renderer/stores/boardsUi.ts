import type { TaskPriority } from '@calaba/protocol';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { migrateActivityTab, type ActivityTab } from '../lib/boards/activity';
import { EMPTY_FILTER, type FilterState } from '../lib/boards/filter';
import type { TimelineGroup, Zoom } from '../lib/boards/timeline';
import { EMPTY_MY_FILTER, isMySort, migrateMyFilter, migrateMyGroupBy, type MyFilter, type MyGroupBy, type MySort } from '../lib/boards/myTasks';
import { isRecentSort, type RecentSort } from '../lib/boards/recentSort';
import { isCommentOrder, type CommentOrder } from '../lib/boards/commentOrder';
import { isCompletion, migrateCompletion, type Completion } from '../lib/boards/completion';
import { migrateRowProps, type RowProp } from '../lib/boards/rowProps';
import { SUBTASK_SORTS, type SubtaskSort } from '../lib/boards/subtaskRows';

/**
 * Boards mode UI state (ADR-0042 §5): whether the column shows boards instead of rooms, the open
 * board of each workspace, the open task (full screen over the board) and — per board, kept in localStorage —
 * the view (kanban / list / timeline), the filter, grouping, sort, «Показывать завершённые» and
 * hidden columns. Leaving the mode (icon, Esc) keeps all of it: coming back restores the board.
 */
export type ViewKind = 'kanban' | 'list' | 'timeline' | 'calendar' | 'projects';
export type GroupBy = 'status' | 'focus' | 'assignee' | 'priority' | 'label' | 'milestone' | 'project' | 'release' | 'none';
export type Nesting = 'all' | 'matching' | 'flat';
export type SortBy = 'manual' | 'updated' | 'due' | 'priority' | 'key';

const GROUP_BY_VALUES: readonly string[] = ['status', 'focus', 'assignee', 'priority', 'label', 'milestone', 'project', 'release', 'none'];
export const isGroupBy = (v: unknown): v is GroupBy => typeof v === 'string' && GROUP_BY_VALUES.includes(v);

export interface BoardPrefs {
  kind: ViewKind;
  /**
   * The task view (kanban / list / timeline) the viewer left before opening «Проекты»: the
   * «Задачи» tab returns to it instead of the default (CBF-263). Not a UI state on its own.
   */
  lastKind?: ViewKind;
  /** The saved view applied ('' = none; changing the filter keeps it, marked «изменён»). */
  viewId: string;
  filter: FilterState;
  groupBy: GroupBy;
  sort: SortBy;
  /** «Незавершённые · Завершённые · Все» + «Завершённые за день / неделю / месяц» (lib/boards/completion.ts). */
  completion: Completion;
  /** The list's second-level grouping inside each group; not the groupBy itself. */
  subGroup?: GroupBy;
  /** «Завершённые по давности»: done tasks sink below the active in their group, newest first. */
  doneRecent?: boolean;
  /** The row's display properties overrides (lib/boards/rowProps.ts); absent keys = the defaults. */
  props?: Partial<Record<RowProp, boolean>>;
  /** Status ids hidden from the kanban («Скрытые» strip on the right). */
  hidden: string[];
  /** Timeline: the scale and the grouping (older stored prefs lack them: see DEFAULT_PREFS). */
  zoom?: Zoom;
  tlGroup?: TimelineGroup;
  /** Calendar: the shown month `YYYY-MM` (older stored prefs lack it: the today's month). */
  calMonth?: string;
  /** «Показывать подзадачи» (the list's tree; the kanban keeps subtasks in the parent card, CBF-277; older stored prefs lack it: read as on, see subtasksShown). */
  subtasks?: boolean;
  /** List groups collapsed by the viewer: `<groupBy>:<group key>` (older stored prefs lack it). */
  collapsed?: string[];
  /**
   * The list's «Вложенные подзадачи»: 'matching' (default) — matching subtasks under their
   * parent (a parent that does not match shows dimmed for context); 'all' — every subtask of a shown
   * parent under it; 'flat' — no nesting.
   */
  nesting?: Nesting;
  /** «Скрывать пустые столбцы» (CBF-236): kanban columns without a task are not drawn (older stored prefs lack it: off). */
  hideEmpty?: boolean;
}

export const DEFAULT_PREFS: BoardPrefs = {
  kind: 'kanban',
  viewId: '',
  filter: EMPTY_FILTER,
  groupBy: 'status',
  sort: 'manual',
  completion: 'open',
  subGroup: 'none',
  doneRecent: true,
  hidden: [],
  subtasks: true,
  collapsed: [],
  nesting: 'matching',
};

/** «Показывать подзадачи»: on unless the viewer switched it off (absent in older prefs = on). */
export const subtasksShown = (p: Pick<BoardPrefs, 'subtasks'>): boolean => p.subtasks !== false;

/** «Мои задачи» in the boards list. */
export const MY_TASKS = 'mine';

export type CardMenu = 'status' | 'priority' | 'assignee' | 'label' | 'due' | 'estimate' | 'milestone' | 'markSub';

/**
 * «Создать задачу» from a message (ADR-0042 §5, CBF-312 / ADR-0195): the form's prefill
 * (services/fromMessage.ts). `description` set = the client wrote the message into it (the
 * request says so: the server adds no quote of its own). `watcherId`: the author, offered as a
 * watcher; `card`: after saving, a reply with the task's link goes there.
 */
export interface TaskFromMessage {
  id: string;
  title: string;
  description?: string;
  watcherId?: string;
  card?: { roomId: string; replyToId: string; threadRootId: string; workspaceId: string };
}

interface BoardsUiState {
  /** The boards mode is on (the room column shows boards). */
  active: boolean;
  /**
   * The «Проекты» tab's name query per board (CBF-263 round 2): the field lives in the title
   * row, the page's list filters by it. Not persisted — a restart starts clean.
   */
  projectQuery: Record<string, string>;
  setProjectQuery: (boardId: string, q: string) => void;
  /** Workspace → the open board id, or MY_TASKS. */
  boardOf: Record<string, string>;
  /**
   * Workspace → the project whose screen is open over that workspace's board ('' = the board
   * itself). Not persisted: a restart opens the plain board. Opening a board clears it.
   */
  projectOf: Record<string, string>;
  /** The open task: full screen over the board on the desktop (owner 14.10, Linear), a pushed screen on the phone. */
  taskId: string | null;
  /** The «Все задачи» query the open task was opened from (#89): the crumbs start with it; '' = not from a search. */
  searchFrom: string;
  /** The board whose task archive is shown in place of the board (not persisted). */
  archiveOf: string | null;
  setArchiveOf: (boardId: string | null) => void;
  /** The board whose project's full documents list is shown in place of the board (CBF-294; not persisted). */
  projectDocsOf: string | null;
  setProjectDocsOf: (boardId: string | null) => void;
  prefs: Record<string, BoardPrefs>;
  /** Keyboard focus of the board (a card / row), multi-selection (X, Shift/⌘-click). */
  focused: string | null;
  selected: Readonly<Record<string, true>>;
  /** A card menu asked for by a hotkey (S, A, P, L, D…) on the focused card; the card opens it. */
  menu: { taskId: string; kind: CardMenu; seq: number } | null;
  /**
   * «Новая задача» (C, «+»): board, status of the column (or the list group's status / priority),
   * parent. «Создать связанную» adds a link applied to the made task: `markParentOf` — the new
   * task becomes that one's parent; `blockRelation` — the new task blocks it, or the other way.
   */
  createFor: {
    boardId: string;
    statusId?: string;
    priority?: TaskPriority;
    parentId?: string;
    /** The project to start in (the project screen's «+», ADR-0184 §B). */
    projectId?: string;
    fromMessage?: TaskFromMessage;
    markParentOf?: string;
    blockRelation?: { otherId: string; direction: 'blocks' | 'blocked' };
  } | null;
  /** «Создать задачу» from a message: the board last used for it, per workspace. */
  lastBoard: Record<string, string>;
  /** …and the workspace of the last such task (a DM has none of its own: CBF-312). */
  lastBoardWs: string;
  setLastBoard: (workspaceId: string, boardId: string) => void;
  /** Board settings dialog; `boardId` '' = create a board of `workspaceId`. */
  settingsFor: { boardId: string; workspaceId: string; tab?: string } | null;
  filterOpen: boolean;
  helpOpen: boolean;
  /** «Мои задачи»: which of my tasks (GET /me/tasks scope). */
  myScope: 'assigned' | 'lead' | 'created' | 'subscribed';
  setMyScope: (v: BoardsUiState['myScope']) => void;
  /** «Мои задачи» scope tabs: «Незавершённые · Завершённые · Все». */
  myCompletion: Completion;
  setMyCompletion: (v: Completion) => void;
  /** «Мои задачи»: ordering (newest first by default), grouping by board and the light filter. */
  mySort: MySort;
  setMySort: (v: MySort) => void;
  /** «Мои задачи → Недавние»: ordering (by the time I opened the task by default, CBF-223). */
  recentSort: RecentSort;
  setRecentSort: (v: RecentSort) => void;
  /** «Мои задачи» grouping (CBF-232): «Фокус» by default; the old boolean `myGroup` migrates. */
  myGroupBy: MyGroupBy;
  setMyGroupBy: (v: MyGroupBy) => void;
  myFilter: MyFilter;
  setMyFilter: (v: MyFilter) => void;
  /** Collapsed board categories (ADR-0058 §1: local to the client), persisted. */
  collapsedCats: Readonly<Record<string, true>>;
  toggleCategory: (categoryId: string) => void;
  /**
   * The boards sidebar's own groups (ADR-0180), local: `fav:<workspace>` («Избранное»), `all:<workspace>`
   * (the boards without a category) and `folder:<id>` when collapsed — persisted; `hidden:<workspace>`
   * («Скрытые») when open — never persisted, so it starts collapsed.
   */
  sidebarSections: Readonly<Record<string, true>>;
  toggleSidebarSection: (key: string) => void;
  /** «Изменить общий порядок» (ADR-0180): the workspace whose shared layout is being edited; not persisted. */
  sharedEdit: string | null;
  setSharedEdit: (workspaceId: string | null) => void;
  /** The task panel's «Комментарии | История» tab (ADR-0091), remembered. */
  activityTab: ActivityTab;
  /** The task's comments: oldest first (default) or newest first (CBF-234); personal. */
  commentOrder: CommentOrder;
  setCommentOrder: (v: CommentOrder) => void;
  setActivityTab: (v: ActivityTab) => void;
  /** The task panel's «Наблюдатели» section expanded (collapsed by default), remembered. */
  watchersOpen: boolean;
  setWatchersOpen: (v: boolean) => void;
  /** The task page's «Подзадачи» section: collapsed, its row ordering and done visibility. */
  subtasksCollapsed: boolean;
  toggleSubtasksCollapsed: () => void;
  subtasksSort: SubtaskSort;
  setSubtasksSort: (v: SubtaskSort) => void;
  subtasksShowDone: boolean;
  setSubtasksShowDone: (v: boolean) => void;
  /** The task panel's «Git» section: the commits group unfolded (folded by default), remembered. */
  gitCommitsOpen: boolean;
  toggleGitCommits: () => void;
  /** The open task's properties column width (TaskView), remembered; PROPS_MIN–PROPS_MAX. */
  propsWidth: number;
  setPropsWidth: (w: number) => void;

  setActive: (on: boolean) => void;
  toggle: () => void;
  openBoard: (workspaceId: string, boardId: string) => void;
  /** Opens a project's screen over its board (ADR-0184 §B): the board opens, the project over it. */
  openProject: (workspaceId: string, boardId: string, projectId: string) => void;
  /** Back to the plain board; the project screen's filter goes with it. */
  closeProject: (workspaceId: string) => void;
  /** `from`: the search query the task is opened from; stepping to another task keeps it, closing clears it. */
  openTask: (taskId: string | null, from?: string) => void;
  setPrefs: (boardId: string, patch: Partial<BoardPrefs>) => void;
  setFocused: (id: string | null) => void;
  setSelected: (sel: Readonly<Record<string, true>>) => void;
  toggleSelected: (id: string) => void;
  clearSelection: () => void;
  openMenu: (taskId: string, kind: CardMenu) => void;
  closeMenu: () => void;
  openCreate: (v: BoardsUiState['createFor']) => void;
  /** «Создать умную задачу» (CBF-68): the workspace whose dialog is open; null = closed. */
  smartFor: string | null;
  openSmart: (workspaceId: string | null) => void;
  openSettings: (v: BoardsUiState['settingsFor']) => void;
  setFilterOpen: (v: boolean) => void;
  setHelpOpen: (v: boolean) => void;
}

/** The task view's properties column: default and bounds (px). */
export const PROPS_DEFAULT = 300;
export const PROPS_MIN = 240;
export const PROPS_MAX = 480;
const clampPropsWidth = (w: number): number => Math.round(Math.max(PROPS_MIN, Math.min(PROPS_MAX, w)));

let menuSeq = 0;

export const useBoardsUi = create<BoardsUiState>()(
  persist(
    (set) => ({
      active: false,
      projectQuery: {},
      setProjectQuery: (boardId, q) => set((s) => (s.projectQuery[boardId] === q ? {} : { projectQuery: { ...s.projectQuery, [boardId]: q } })),
      boardOf: {},
      projectOf: {},
      taskId: null,
      searchFrom: '',
      archiveOf: null,
      setArchiveOf: (archiveOf) => set((s) => (s.archiveOf === archiveOf ? {} : { archiveOf, selected: {}, filterOpen: false })),
      projectDocsOf: null,
      setProjectDocsOf: (projectDocsOf) => set((s) => (s.projectDocsOf === projectDocsOf ? {} : { projectDocsOf })),
      prefs: {},
      focused: null,
      selected: {},
      menu: null,
      createFor: null,
      smartFor: null,
      lastBoard: {},
      lastBoardWs: '',
      setLastBoard: (wsId, boardId) =>
        set((s) => (s.lastBoard[wsId] === boardId && s.lastBoardWs === wsId ? {} : { lastBoard: { ...s.lastBoard, [wsId]: boardId }, lastBoardWs: wsId })),
      settingsFor: null,
      filterOpen: false,
      helpOpen: false,
      myScope: 'assigned',
      setMyScope: (myScope) => set({ myScope }),
      myCompletion: 'open',
      setMyCompletion: (myCompletion) => set({ myCompletion }),
      mySort: 'created',
      setMySort: (mySort) => set({ mySort }),
      recentSort: 'viewed',
      setRecentSort: (recentSort) => set({ recentSort }),
      myGroupBy: 'focus',
      setMyGroupBy: (myGroupBy) => set({ myGroupBy }),
      myFilter: EMPTY_MY_FILTER,
      setMyFilter: (myFilter) => set({ myFilter }),
      collapsedCats: {},
      toggleCategory: (id) =>
        set((s) => {
          const collapsedCats = { ...s.collapsedCats };
          if (collapsedCats[id]) delete collapsedCats[id];
          else collapsedCats[id] = true;
          return { collapsedCats };
        }),
      sidebarSections: {},
      toggleSidebarSection: (key) =>
        set((s) => {
          const sidebarSections = { ...s.sidebarSections };
          if (sidebarSections[key]) delete sidebarSections[key];
          else sidebarSections[key] = true;
          return { sidebarSections };
        }),
      sharedEdit: null,
      setSharedEdit: (sharedEdit) => set({ sharedEdit }),
      activityTab: 'comments',
      commentOrder: 'oldest',
      setCommentOrder: (commentOrder) => set({ commentOrder }),
      setActivityTab: (activityTab) => set({ activityTab }),
      watchersOpen: false,
      setWatchersOpen: (watchersOpen) => set({ watchersOpen }),
      subtasksCollapsed: false,
      toggleSubtasksCollapsed: () => set((s) => ({ subtasksCollapsed: !s.subtasksCollapsed })),
      subtasksSort: 'manual',
      setSubtasksSort: (subtasksSort) => set({ subtasksSort }),
      subtasksShowDone: true,
      setSubtasksShowDone: (subtasksShowDone) => set({ subtasksShowDone }),
      gitCommitsOpen: false,
      toggleGitCommits: () => set((s) => ({ gitCommitsOpen: !s.gitCommitsOpen })),
      propsWidth: PROPS_DEFAULT,
      setPropsWidth: (w) => set({ propsWidth: clampPropsWidth(w) }),
      setActive: (active) => set(active ? { active } : { active, filterOpen: false, helpOpen: false, menu: null }),
      toggle: () => set((s) => (s.active ? { active: false, filterOpen: false, helpOpen: false, menu: null } : { active: true })),
      openBoard: (wsId, boardId) =>
        set((s) => {
          // A click on a board row leaves the project screen of the workspace (ADR-0184 §B).
          if (s.boardOf[wsId] === boardId && s.active) return s.projectOf[wsId] ? { projectOf: { ...s.projectOf, [wsId]: '' } } : {};
          return { active: true, boardOf: { ...s.boardOf, [wsId]: boardId }, projectOf: { ...s.projectOf, [wsId]: '' }, taskId: null, searchFrom: '', archiveOf: s.archiveOf === boardId ? s.archiveOf : null, projectDocsOf: null, selected: {}, focused: null, filterOpen: false };
        }),
      openProject: (wsId, boardId, projectId) =>
        set((s) =>
          s.boardOf[wsId] === boardId && s.projectOf[wsId] === projectId && s.active
            ? {}
            : { active: true, boardOf: { ...s.boardOf, [wsId]: boardId }, projectOf: { ...s.projectOf, [wsId]: projectId }, taskId: null, searchFrom: '', archiveOf: null, projectDocsOf: null, selected: {}, focused: null, filterOpen: false },
        ),
      closeProject: (wsId) => set((s) => (s.projectOf[wsId] ? { projectOf: { ...s.projectOf, [wsId]: '' } } : {})),
      openTask: (taskId, from) =>
        set((s) => {
          const searchFrom = taskId === null ? '' : (from ?? (s.taskId ? s.searchFrom : ''));
          return s.taskId === taskId && s.searchFrom === searchFrom ? {} : { taskId, searchFrom };
        }),
      setPrefs: (boardId, patch) =>
        set((s) => {
          const prefs = { ...DEFAULT_PREFS, ...s.prefs[boardId], ...patch };
          // Every switch to a task view remembers it: the «Задачи» tab returns to it after «Проекты».
          if (patch.kind && patch.kind !== 'projects') prefs.lastKind = patch.kind;
          return { prefs: { ...s.prefs, [boardId]: prefs } };
        }),
      setFocused: (focused) => set((s) => (s.focused === focused ? {} : { focused })),
      setSelected: (selected) => set({ selected }),
      toggleSelected: (id) =>
        set((s) => {
          const selected = { ...s.selected };
          if (selected[id]) delete selected[id];
          else selected[id] = true;
          return { selected };
        }),
      clearSelection: () => set((s) => (Object.keys(s.selected).length ? { selected: {} } : {})),
      openMenu: (taskId, kind) => set({ menu: { taskId, kind, seq: ++menuSeq } }),
      closeMenu: () => set((s) => (s.menu ? { menu: null } : {})),
      openCreate: (createFor) => set({ createFor }),
      openSmart: (smartFor) => set({ smartFor }),
      openSettings: (settingsFor) => set({ settingsFor }),
      setFilterOpen: (filterOpen) => set({ filterOpen }),
      setHelpOpen: (helpOpen) => set({ helpOpen }),
    }),
    {
      name: 'calaba-boards-ui',
      version: 1,
      partialize: (s) => ({ boardOf: s.boardOf, prefs: s.prefs, myScope: s.myScope, myCompletion: s.myCompletion, mySort: s.mySort, recentSort: s.recentSort, myGroupBy: s.myGroupBy, myFilter: s.myFilter, lastBoard: s.lastBoard, lastBoardWs: s.lastBoardWs, activityTab: s.activityTab, commentOrder: s.commentOrder, collapsedCats: s.collapsedCats, sidebarSections: closedHidden(s.sidebarSections), watchersOpen: s.watchersOpen, subtasksCollapsed: s.subtasksCollapsed, subtasksSort: s.subtasksSort, subtasksShowDone: s.subtasksShowDone, gitCommitsOpen: s.gitCommitsOpen, propsWidth: s.propsWidth }),
      // A stored value from an older / foreign build must not break the panel.
      merge: (stored, cur) => {
        // `panelWide` (the side panel's ⌘\, gone in 3.4.1) and the old `myGroup` toggle are dropped.
        const { panelWide: _wide, myGroup, ...p } = (stored ?? {}) as Partial<BoardsUiState> & { panelWide?: unknown; myGroup?: unknown };
        const cats = p.collapsedCats && typeof p.collapsedCats === 'object' ? p.collapsedCats : cur.collapsedCats;
        return {
          ...cur,
          ...p,
          prefs: migratePrefs(p.prefs),
          myCompletion: isCompletion(p.myCompletion) ? p.myCompletion : cur.myCompletion,
          mySort: isMySort(p.mySort) ? p.mySort : cur.mySort,
          recentSort: isRecentSort(p.recentSort) ? p.recentSort : cur.recentSort,
          myGroupBy: migrateMyGroupBy(p.myGroupBy, myGroup),
          myFilter: migrateMyFilter(p.myFilter),
          activityTab: migrateActivityTab(p.activityTab),
          commentOrder: isCommentOrder(p.commentOrder) ? p.commentOrder : 'oldest',
          collapsedCats: cats,
          // CBF-242's «Избранные / Все» mode (`favOnly`, never released) is dropped.
          sidebarSections: p.sidebarSections && typeof p.sidebarSections === 'object' ? closedHidden(p.sidebarSections) : cur.sidebarSections,
          lastBoardWs: typeof p.lastBoardWs === 'string' ? p.lastBoardWs : '',
          watchersOpen: p.watchersOpen === true,
          subtasksCollapsed: p.subtasksCollapsed === true,
          subtasksSort: SUBTASK_SORTS.includes(p.subtasksSort as SubtaskSort) ? (p.subtasksSort as SubtaskSort) : 'manual',
          subtasksShowDone: p.subtasksShowDone !== false,
          gitCommitsOpen: p.gitCommitsOpen === true,
          propsWidth: typeof p.propsWidth === 'number' && Number.isFinite(p.propsWidth) ? clampPropsWidth(p.propsWidth) : PROPS_DEFAULT,
        };
      },
    },
  ),
);

/** The sidebar sections without the open «Скрытые» groups (ADR-0180: they start collapsed); applied when storing and restoring. */
export function closedHidden(sections: Readonly<Record<string, true>>): Record<string, true> {
  return Object.fromEntries(Object.entries(sections).filter(([k]) => !k.startsWith('hidden:')));
}

/**
 * Stored board prefs of an older build: «Показывать завершённые» (showCompleted) becomes the
 * completion filter — off → «Незавершённые», on → «Все»; the wave-2 fields (sub-grouping,
 * «Завершённые по давности», row properties) fall back to their defaults when absent or junk.
 */
export function migratePrefs(stored: unknown): Record<string, BoardPrefs> {
  const out: Record<string, BoardPrefs> = {};
  if (!stored || typeof stored !== 'object') return out;
  for (const [id, raw] of Object.entries(stored as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const { showCompleted: _old, subGroup, doneRecent, props, ...rest } = raw as Partial<BoardPrefs> & { showCompleted?: unknown };
    out[id] = {
      ...DEFAULT_PREFS,
      ...rest,
      completion: migrateCompletion(raw),
      subGroup: isGroupBy(subGroup) ? subGroup : 'none',
      doneRecent: doneRecent === false ? false : true,
      props: migrateRowProps(props),
    };
  }
  return out;
}

/** A board's view prefs (the defaults until the viewer changes something). */
export function prefsOf(s: Pick<BoardsUiState, 'prefs'>, boardId: string): BoardPrefs {
  return s.prefs[boardId] ?? DEFAULT_PREFS;
}
