import * as ContextMenu from '../../components/radix/context-menu';
import { auxOpenProps, boardPath } from '../../lib/newTab';
import * as Dropdown from '../../components/radix/dropdown-menu';
import { BoardFeature, BoardProjectStatus, type Board } from '@calaba/protocol';
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Eye,
  EyeOff,
  FileText,
  Folder,
  FolderInput,
  FolderKanban,
  FolderOpen,
  FolderPlus,
  Inbox,
  Link2,
  Lock,
  Pencil,
  PinOff,
  Plus,
  Settings,
  Shield,
  SlidersHorizontal,
  SquareKanban,
  Star,
  Trash2,
  UserRound,
} from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { confirmAction } from '../../components/Confirm';
import { Button, CountBadge, Field, Input, Modal, Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { useLongPress } from '../../lib/longPress';
import { useMobile } from '../../lib/mobile';
import { useKeepScroll } from '../../lib/keepScroll';
import { mayCreateBoards } from '../../lib/permissions';
import { PROJECT_STATUSES } from '../../lib/boards/projects';
import { boardLayout, personalLayout, placementPlan, sidebarTokens } from '../../lib/boards/categories';
import { favMove, sectionLayout, type FavItem } from '../../lib/boards/favorites';
import { createProjectFolder, deleteProjectFolder, openProjectScreen, openProjectsView, projItemsOf, renameProjectFolder, setProjectFavorite, setProjectItems } from '../../services/boards';
import { categoryDropAt, moveRoom, roomDropAt, type Layout, type RoomTarget, type Section, type Slot } from '../../lib/roomOrder';
import {
  boardLink,
  copyText,
  createBoardCategory,
  createFavFolder,
  deleteBoardCategory,
  deleteFavFolder,
  favItemsOf,
  listArchivedBoards,
  moveBoardCategory,
  moveBoardTo,
  openBoard,
  placeBoards,
  removeBoard,
  renameBoardCategory,
  renameFavFolder,
  restoreBoard,
  setBoardFavorite,
  setBoardHidden,
  setFavoriteItems,
} from '../../services/boards';
import { DeleteBoardDialog } from './BoardSettings';
import { BoardForms } from './BoardForms';
import { boardHasUnread, unreadCount, useBoards, workspaceBoards, workspaceCategories, workspaceFavFolders, workspaceProjectFavs, workspaceProjectFolders } from '../../stores/boards';
import { MY_TASKS, useBoardsUi } from '../../stores/boardsUi';
import { myUserId, useSession } from '../../stores/session';
import { useMemberRoles } from '../../stores/workspaces';
import { GROUP_LABEL, ROW_HOVER } from '../shell/ColumnHeader';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';
import { hasBit, settingsEntryTab, MANAGE_BOARD } from './model';
import { ProjectIcon } from './ProjectIcon';
import { useFeatureOn } from './useBoardView';
import { SavedRow, useSavedSearchesLoad } from './SavedSearches';
import { MoreRow, SB, ShowSub, catKey, openCustomize, stepGroup, useSbCountedKeys, useSbHidden, useSbHiddenKeys, useSbOrder, useTopKeys, useUncategorizedLabel } from './SidebarMore';
import { ACT, BOARD_ROW, DROP_INTO, HOVER_FADE, ICON_SLOT, NESTED_ROW, NO_RING, REST, ROW_FOCUS, ROW_MORE, ROW_TRAIL, STAR_CELL, STAR_TOGGLE, TRAIL_CELL, TRAIL_COUNT } from './sidebarRow';
import { useTaskSearch } from '../../stores/taskSearch';

export { BOARD_ROW, ROW_TRAIL } from './sidebarRow';

type Press =
  | { kind: 'board'; id: string; y: number; started: boolean; layout: Layout; manage: boolean }
  | { kind: 'fav'; id: string; y: number; started: boolean }
  | { kind: 'folder'; id: string; y: number; started: boolean }
  | { kind: 'cat'; id: string; y: number; started: boolean; layout: Layout }
  | { kind: 'project'; id: string; y: number; started: boolean }
  | { kind: 'pfolder'; id: string; y: number; started: boolean };
/** The drop-measure id of the boards without a category (their header is a slot like a category's). */
const UNCAT = '~none';

type Target = { zone: 'shared'; to: RoomTarget } | { zone: 'mine'; next: Layout; touched: Set<string | null> } | { zone: 'fav'; items: FavItem[] } | { zone: 'cat'; index: number } | { zone: 'project'; items: FavItem[] };

/** The items of a menu: the same for the ⋯ dropdown and the context menu (Radix modules share the names). */
type MenuKit = {
  Item: ComponentType<{ className?: string; onSelect?: (e: Event) => void; disabled?: boolean; children?: ReactNode }>;
  Separator: ComponentType<{ className?: string }>;
  Sub: ComponentType<{ children?: ReactNode }>;
  SubTrigger: ComponentType<{ className?: string; children?: ReactNode }>;
  SubContent: ComponentType<{ className?: string; sideOffset?: number; collisionPadding?: number; children?: ReactNode }>;
  Portal: ComponentType<{ children?: ReactNode }>;
};

/**
 * Right click on a row opens the same menu as its ⋯ (ADR-0180). The phone has no right click: a
 * long press opens the ⋯ dropdown instead (useLongPress), so the context menu is off there.
 */
function WithContext({ items, children, testId, wide = false }: { items: (kit: MenuKit) => ReactNode; children: ReactElement; testId?: string; wide?: boolean }): ReactNode {
  const mobile = useMobile();
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild disabled={mobile}>
        {children}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        {/* No focus return to the row: it would blur (and end) an inline rename picked here. */}
        <ContextMenu.Content className={cx(menuBox, wide && 'min-w-56')} onCloseAutoFocus={(e) => e.preventDefault()} data-testid={testId}>
          {items(ContextMenu)}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

/** The ⋯ dropdown of a header (shown on hover; always on the phone, where a long press on the header opens it too). */
function HeaderMore({ label, items, testId, open, onOpenChange }: { label: string; items: (kit: MenuKit) => ReactNode; testId: string; open: boolean; onOpenChange: (v: boolean) => void }): ReactNode {
  return (
    <Dropdown.Root modal={false} open={open} onOpenChange={onOpenChange}>
      <Dropdown.Trigger asChild>
        <button
          type="button"
          data-row-menu
          aria-label={label}
          className="absolute right-1.5 top-[calc(50%+var(--hdr-pt)/2)] grid size-6 -translate-y-1/2 place-items-center rounded-[var(--radius-icon)] text-muted opacity-0 hover:bg-hover hover:text-fg focus-visible:bg-hover focus-visible:opacity-100 group-hover/cat:opacity-100 group-has-[button:focus-visible]/cat:opacity-100 data-[state=open]:opacity-100 mobile:right-1.5 mobile:size-11 mobile:opacity-100"
          data-testid={`${testId}-more`}
        >
          <Ellipsis className="size-4" aria-hidden />
        </button>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        {/* No focus return to the ⋯: a rename picked here would blur (and end) at once. */}
        <Dropdown.Content className={menuBox} sideOffset={4} align="start" collisionPadding={16} onCloseAutoFocus={(e) => e.preventDefault()} data-testid={`${testId}-menu`}>
          {items(Dropdown)}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** The DOM marks of a section with my folders: «Избранное» or «Проекты» (data-* names in dataset form). */
type SectionMarks = { folder: 'favFolder' | 'projFolder'; row: 'favRow' | 'projectRow' };

/**
 * Where a drag in a section with my folders (ADR-0180 «Избранное», ADR-0184 addendum «Проекты»)
 * drops: `rows` are its folder headers and item rows on screen (a nested row carries
 * `data-folder`), `items` its layout now. A folder moves among the root items (its block is its
 * header and its rows); an item goes onto a folder header (into it, last), before / after a row
 * (in that row's folder or the root), anywhere else in the section — the end of the root.
 */
function sectionDrop(rows: readonly HTMLElement[], headBottom: number, items: FavItem[], what: { folder: string } | { board: string }, y: number, m: SectionMarks): { items: FavItem[]; line: number | null; into: string | null } {
  if ('folder' in what) {
    const blocks: Array<{ id: string; top: number; bottom: number }> = [];
    for (const n of rows) {
      const r = n.getBoundingClientRect();
      if (n.dataset.folder) {
        const last = blocks.at(-1);
        if (last) last.bottom = r.bottom;
      } else blocks.push({ id: n.dataset[m.folder] ?? n.dataset[m.row] ?? '', top: r.top, bottom: r.bottom });
    }
    const others = blocks.filter((b) => b.id !== what.folder);
    let index = others.findIndex((b) => y < (b.top + b.bottom) / 2);
    if (index < 0) index = others.length;
    return { items: favMove(items, what, { folder: null, index }), line: others[index]?.top ?? others.at(-1)?.bottom ?? headBottom, into: null };
  }
  const id = what.board;
  const hit = rows.find((n) => {
    const r = n.getBoundingClientRect();
    return y >= r.top && y < r.bottom;
  });
  const fid = hit?.dataset[m.folder];
  if (fid) {
    // Onto a folder header: into that folder, last.
    const f = items.find((it) => it.kind === 'folder' && it.id === fid);
    const n = f?.kind === 'folder' ? f.boards.filter((b) => b !== id).length : 0;
    return { items: favMove(items, what, { folder: fid, index: n }), line: null, into: fid };
  }
  const rid = hit?.dataset[m.row];
  if (hit && rid) {
    const r = hit.getBoundingClientRect();
    const before = y < (r.top + r.bottom) / 2;
    const folder = hit.dataset.folder || null;
    const siblings = folder ? (items.find((it) => it.kind === 'folder' && it.id === folder) as Extract<FavItem, { kind: 'folder' }> | undefined)?.boards ?? [] : items.map((it) => it.id);
    const rest = siblings.filter((x) => x !== id);
    const at = rest.indexOf(rid);
    const index = at < 0 ? rest.length : before ? at : at + 1;
    return { items: favMove(items, what, { folder, index }), line: before ? r.top : r.bottom, into: null };
  }
  // Anywhere else in the section (its header, a gap, below the last row): the end of the root.
  return { items: favMove(items, what, { folder: null, index: items.filter((it) => it.id !== id).length }), line: rows.at(-1)?.getBoundingClientRect().bottom ?? headBottom, into: null };
}

/**
 * The room column in boards mode (ADR-0042 §5, ADR-0058 §1, ADR-0180), top to bottom: «Мои задачи»
 * and saved searches, «Ещё» (the items I moved out of sight); «Избранное» — my starred boards and
 * folders in my order; then the groups, all peers: the boards without a category, each shared
 * category, each folder of mine — my own placement over the shared layout; my hidden boards in a
 * collapsed «Скрытые · N»; the archive. Every group header has the same ⋯ / right-click menu. A
 * mouse drag is mine for everyone: it arranges «Избранное» and moves a board between the groups of
 * my column (one request per drop, accent line, Esc cancels). The shared layout changes only in
 * «Изменить общий порядок» (a banner on top): there a board moves with MANAGE_BOARD and a category
 * with CREATE_BOARDS. The phone has «Выше / Ниже» and «В группу» in the ⋯ menu. The list
 * subscribes to one token array (useShallow): a task event re-renders nothing here.
 */
export function BoardsList({ workspaceId }: { workspaceId: string }): ReactNode {
  const me = useSession((s) => s.me?.user?.id ?? '');
  // «+ Доска», categories: CREATE_BOARDS (ADR-0048).
  const creator = mayCreateBoards(useMemberRoles(workspaceId, me));
  const activeBoard = useBoardsUi((s) => s.boardOf[workspaceId] ?? '');
  // The row a collapsed group keeps: the open project, else the open board. A reactive subscription
  // (not getState(): the boards-store selector would keep a stale `keep` when only the UI store
  // changed — the kept pin then stayed under the collapsed «Проекты» after a board switch, CBF-263).
  const openProject = useBoardsUi((s) => s.projectOf[workspaceId] ?? '');
  const collapsedCats = useBoardsUi((s) => s.collapsedCats);
  const sections = useBoardsUi((s) => s.sidebarSections);
  const hideArchive = useSbHidden(SB.archive);
  const hiddenKeys = useSbHiddenKeys();
  const countedKeys = useSbCountedKeys();
  const order = useSbOrder();
  const sharedEdit = useBoardsUi((s) => s.sharedEdit === workspaceId);
  // A new folder being named: `{ boardId }` — the board to star into it ('' = none).
  const [draft, setDraft] = useState<{ boardId: string } | null>(null);
  // A new folder of «Проекты» being named (ADR-0184 addendum): `{ projectId }` — the project to pin into it ('' = none).
  const [projDraft, setProjDraft] = useState<{ projectId: string } | null>(null);
  const tokens = useBoards(
    useShallow((s) =>
      sidebarTokens(workspaceBoards(s.boards, workspaceId), workspaceCategories(s.categories, workspaceId), workspaceFavFolders(s.favFolders, workspaceId), {
        showEmpty: creator,
        collapsedCats,
        sections,
        workspaceId,
        hiddenKeys,
        countedKeys,
        order,
        draft: !!draft,
        sharedEdit,
        projectItems: sectionLayout(
          workspaceProjectFavs(s.projectFavs, workspaceId).map((f) => ({ id: f.projectId, folderId: f.folderId, position: f.position })),
          workspaceProjectFolders(s.projectFolders, workspaceId),
        ),
        projectDraft: !!projDraft,
        keep: openProject || activeBoard,
      }),
    ),
  );
  const live = useBoards((s) => workspaceBoards(s.boards, workspaceId).length);
  const manageAny = useBoards((s) => workspaceBoards(s.boards, workspaceId).some((b) => hasBit(b.permissions, MANAGE_BOARD)));
  const { ref: list, attach: attachList } = useKeepScroll<HTMLDivElement>(`boards:${workspaceId}`);
  const [drag, setDrag] = useState<string | null>(null);
  const [line, setLine] = useState<number | null>(null);
  const [into, setInto] = useState<string | null>(null);
  const press = useRef<Press | null>(null);
  const target = useRef<Target | null>(null);
  const suppress = useRef(false);

  const onNewFolder = useCallback((boardId: string) => {
    const k = `fav:${workspaceId}`;
    if (useBoardsUi.getState().sidebarSections[k]) useBoardsUi.getState().toggleSidebarSection(k);
    setDraft({ boardId });
  }, [workspaceId]);
  const onNewProjectFolder = useCallback((projectId: string) => {
    const k = `projects:${workspaceId}`;
    if (useBoardsUi.getState().sidebarSections[k]) useBoardsUi.getState().toggleSidebarSection(k);
    setProjDraft({ projectId });
  }, [workspaceId]);

  const measure = useCallback(
    (y: number): void => {
      const el = list.current;
      const p = press.current;
      if (!el || !p) return;
      const box = el.getBoundingClientRect();
      const lineAt = (at: number | null): void => setLine(at === null ? null : at - box.top + el.scrollTop);
      setInto(null);
      // The «Проекты» group (CBF-263 round 4, ADR-0184 addendum): pins and my folders move within
      // the group exactly as in «Избранное» — its header down to its last row.
      if (p.kind === 'project' || p.kind === 'pfolder') {
        const head = el.querySelector<HTMLElement>('[data-proj-header]');
        const rows = [...el.querySelectorAll<HTMLElement>('[data-proj-folder], [data-project-row]')];
        const bottom = (rows.at(-1) ?? head)?.getBoundingClientRect().bottom ?? 0;
        if (!head || y < head.getBoundingClientRect().top || y >= bottom) {
          target.current = null;
          lineAt(null);
          return;
        }
        const d = sectionDrop(rows, head.getBoundingClientRect().bottom, projItemsOf(workspaceId), p.kind === 'pfolder' ? { folder: p.id } : { board: p.id }, y, { folder: 'projFolder', row: 'projectRow' });
        target.current = { zone: 'project', items: d.items };
        setInto(d.into);
        lineAt(d.line);
        return;
      }
      // «Избранное»: its header down to its last row — and everything above it while it is the
      // first group (my order may put it anywhere among the groups, ADR-0180).
      const favHead = el.querySelector<HTMLElement>('[data-fav-header]');
      const favRows = [...el.querySelectorAll<HTMLElement>('[data-fav-folder], [data-fav-row], [data-fav-draft]')];
      const favTop = favHead?.getBoundingClientRect().top ?? 0;
      const favBottom = (favRows.at(-1) ?? favHead)?.getBoundingClientRect().bottom ?? 0;
      const groupAbove = [...el.querySelectorAll<HTMLElement>('[data-group]')].some((g) => g.getBoundingClientRect().top < favTop);
      const inFav = !!favHead && y < favBottom && (!groupAbove || y >= favTop);
      if (p.kind === 'folder' || p.kind === 'fav' || (p.kind === 'board' && inFav)) {
        if (!favHead || !inFav) {
          target.current = null;
          lineAt(null);
          return;
        }
        const rows = [...el.querySelectorAll<HTMLElement>('[data-fav-folder], [data-fav-row]')];
        const d = sectionDrop(rows, favHead.getBoundingClientRect().bottom, favItemsOf(workspaceId), p.kind === 'folder' ? { folder: p.id } : { board: p.id }, y, { folder: 'favFolder', row: 'favRow' });
        target.current = { zone: 'fav', items: d.items };
        setInto(d.into);
        lineAt(d.line);
        return;
      }
      // The boards without a category have a header too (UNCAT): with my order of the groups
      // (ADR-0180) they may stand below a category, so the scan must see where they start.
      const catOf = new Map<string, string>();
      const layout: Layout = p.layout.map((c) => ({ categoryId: c.categoryId ?? UNCAT, rooms: c.rooms }));
      for (const c of layout) for (const id of c.rooms) catOf.set(id, c.categoryId ?? UNCAT);
      const slots: Slot[] = [];
      for (const n of el.querySelectorAll<HTMLElement>('[data-board-row], [data-group-header]')) {
        const r = n.getBoundingClientRect();
        if (n.dataset.groupHeader) slots.push({ kind: 'header', id: n.dataset.groupHeader, top: r.top, bottom: r.bottom });
        else if (n.dataset.boardRow) slots.push({ kind: 'room', id: n.dataset.boardRow, categoryId: catOf.get(n.dataset.boardRow) ?? UNCAT, top: r.top, bottom: r.bottom });
      }
      const real = (key: string | null): string | null => (key === UNCAT ? null : key);
      if (p.kind === 'board') {
        // ADR-0180: a drop is mine (my column only) for everyone; the shared layout changes only in
        // «Изменить общий порядок», and there only with MANAGE_BOARD.
        if (useBoardsUi.getState().sharedEdit === workspaceId && !p.manage) {
          target.current = null;
          lineAt(null);
          return;
        }
        const first = slots.find((x) => !(x.kind === 'room' && x.id === p.id));
        // Above the first group's header: the start of that group (the scan would pick the boards without a category).
        const d = first?.kind === 'header' && y < (first.top + first.bottom) / 2 ? { categoryId: first.id, index: 0, lineY: first.top } : roomDropAt(layout, slots, y, p.id);
        if (!d) {
          target.current = null;
        } else if (useBoardsUi.getState().sharedEdit === workspaceId) {
          target.current = { zone: 'shared', to: { categoryId: real(d.categoryId), index: d.index } };
        } else {
          const to = { categoryId: real(d.categoryId), index: d.index };
          target.current = { zone: 'mine', next: moveRoom(p.layout, p.id, to), touched: new Set([real(catOf.get(p.id) ?? UNCAT), to.categoryId]) };
        }
        lineAt(d?.lineY ?? null);
      } else {
        // A category section: its header down to the next header (or the last row).
        const heads = slots.filter((x) => x.kind === 'header' && x.id !== UNCAT);
        const secs: Section[] = heads.map((h, i) => ({ id: h.id, top: h.top, bottom: heads[i + 1]?.top ?? slots.at(-1)?.bottom ?? h.bottom }));
        const d = categoryDropAt(secs, y, p.id);
        target.current = d ? { zone: 'cat', index: d.index } : null;
        lineAt(d?.lineY ?? null);
      }
    },
    [list, workspaceId],
  );

  useEffect(() => {
    const move = (e: PointerEvent): void => {
      const p = press.current;
      if (!p) return;
      if (!p.started) {
        if (Math.abs(e.clientY - p.y) < 6) return;
        p.started = true;
        setDrag(p.id);
      }
      measure(e.clientY);
    };
    const end = (commit: boolean): void => {
      const p = press.current;
      press.current = null;
      if (!p?.started) return;
      suppress.current = true;
      window.setTimeout(() => (suppress.current = false), 0);
      const to = target.current;
      setDrag(null);
      setLine(null);
      setInto(null);
      target.current = null;
      if (!commit || !to) return;
      if (to.zone === 'fav') void setFavoriteItems(workspaceId, to.items);
      else if (to.zone === 'mine') void placeBoards(workspaceId, placementPlan(to.next, to.touched));
      else if (to.zone === 'shared' && p.kind === 'board') void moveBoardTo(workspaceId, p.id, to.to);
      else if (to.zone === 'cat' && p.kind === 'cat') void moveBoardCategory(workspaceId, p.id, to.index);
      else if (to.zone === 'project') void setProjectItems(workspaceId, to.items);
    };
    const up = (): void => end(true);
    // A scroll took the touch, or a long press opened a menu (lib/phoneMenus): no drag.
    const cancel = (): void => end(false);
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && press.current?.started) {
        e.stopPropagation();
        end(false);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
    };
  }, [measure, workspaceId]);

  // The layout a drag works on: the shared one with every board (hidden ones too: positions are
  // shared) in «Изменить общий порядок», otherwise my own column (the rows on screen, ADR-0180).
  const layoutNow = useCallback((): Layout => {
    if (useBoardsUi.getState().sharedEdit === workspaceId) {
      const s = useBoards.getState();
      return boardLayout(workspaceBoards(s.boards, workspaceId), workspaceCategories(s.categories, workspaceId), true);
    }
    return myLayout(workspaceId, creator);
  }, [workspaceId, creator]);

  // Touch / pen never drag (a scroll must scroll; «Выше / Ниже» in the ⋯ menu reorders on a phone).
  const mouseOnly = (e: ReactPointerEvent, skip: string): boolean => e.pointerType === 'mouse' && e.button === 0 && !(e.target as HTMLElement).closest(skip);
  const onPointerDown = useCallback(
    (e: ReactPointerEvent, id: string, place: RowPlace) => {
      if (place === 'hidden' || !mouseOnly(e, '[data-row-menu]')) return;
      if (place === 'fav') {
        press.current = { kind: 'fav', id, y: e.clientY, started: false };
        return;
      }
      const manage = hasBit(useBoards.getState().boards[id]?.permissions, MANAGE_BOARD);
      press.current = { kind: 'board', id, y: e.clientY, started: false, layout: layoutNow(), manage };
    },
    [layoutNow],
  );
  const onCategoryPointerDown = useCallback(
    (e: ReactPointerEvent, id: string) => {
      // Categories are shared: they move only in «Изменить общий порядок» (CREATE_BOARDS).
      if (!creator || useBoardsUi.getState().sharedEdit !== workspaceId || !mouseOnly(e, 'input, [data-row-menu]')) return;
      press.current = { kind: 'cat', id, y: e.clientY, started: false, layout: layoutNow() };
    },
    [creator, layoutNow, workspaceId],
  );
  const onFolderPointerDown = useCallback((e: ReactPointerEvent, id: string) => {
    if (!mouseOnly(e, 'input, [data-row-menu]')) return;
    press.current = { kind: 'folder', id, y: e.clientY, started: false };
  }, []);
  // A pinned project of the group drags like a board row (round 4): mouse only, the ⋯ menu
  // and the row's own click stay.
  const onProjectPointerDown = useCallback((e: ReactPointerEvent, id: string) => {
    if (!mouseOnly(e, '[data-row-menu]')) return;
    press.current = { kind: 'project', id, y: e.clientY, started: false };
  }, []);
  const onProjFolderPointerDown = useCallback((e: ReactPointerEvent, id: string) => {
    if (!mouseOnly(e, 'input, [data-row-menu]')) return;
    press.current = { kind: 'pfolder', id, y: e.clientY, started: false };
  }, []);

  return (
    <div
      ref={attachList}
      className={cx('scrollbar-none relative min-h-0 flex-1 overflow-y-auto px-2 pt-1 mobile:px-0 mobile:pt-1', NO_RING)}
      style={{ paddingBottom: 'calc(var(--island-height, 0px) + 20px)' }}
      onClickCapture={(e) => {
        // A mouse or touch press leaves no focus on a row's button (CBF-255): Chromium turns
        // :focus-visible on for the focused element at the next key press, so the clicked row lit
        // up on any key. A menu or a rename field took the focus elsewhere already — untouched.
        const el = document.activeElement;
        if (e.detail > 0 && el instanceof HTMLButtonElement && e.currentTarget.contains(el)) el.blur();
        if (suppress.current) {
          e.stopPropagation();
          e.preventDefault();
        }
      }}
      data-testid="boards-list"
    >
      {sharedEdit ? <SharedEditBanner /> : null}
      <TopRows workspaceId={workspaceId} />
      <MoreRow workspaceId={workspaceId} />
      <div className="flex flex-col gap-px mobile:gap-0">
        {tokens.map((tok) => {
          const id = tok.slice(2);
          if (tok === 'F') return <FavHeader key={tok} workspaceId={workspaceId} onNewFolder={onNewFolder} />;
          if (tok === 'P') return <ProjectsHeader key={tok} workspaceId={workspaceId} onNewFolder={onNewProjectFolder} />;
          if (tok === 'Q') return <ProjectsHintRow key={tok} workspaceId={workspaceId} />;
          if (tok.startsWith('p:') || tok.startsWith('i:'))
            return <ProjectRow key={tok} id={id} workspaceId={workspaceId} nested={tok.startsWith('i:')} dragging={drag === id} onPointerDown={onProjectPointerDown} onNewFolder={onNewProjectFolder} />;
          if (tok.startsWith('k:'))
            return <FolderHeader key={tok} id={id} workspaceId={workspaceId} kind="projects" dragging={drag === id} target={into === id} onPointerDown={onProjFolderPointerDown} onNewFolder={onNewProjectFolder} />;
          if (tok === 'm') return projDraft ? <NewFolderRow key={tok} workspaceId={workspaceId} projects itemId={projDraft.projectId} onDone={() => setProjDraft(null)} /> : null;
          if (tok === 'U') return <UncategorizedHeader key={tok} workspaceId={workspaceId} shared={creator || manageAny} />;
          if (tok === 'n') return draft ? <NewFolderRow key={tok} workspaceId={workspaceId} itemId={draft.boardId} onDone={() => setDraft(null)} /> : null;
          if (tok === 'e')
            return (
              <p key={tok} className="px-3 py-2 text-caption text-muted" data-testid="boards-all-hidden">
                {t('boards.allHidden')}
              </p>
            );
          if (tok.startsWith('H:')) return <HiddenHeader key="H" workspaceId={workspaceId} count={Number(id)} />;
          if (tok.startsWith('h:')) return <CategoryHeader key={tok} id={id} workspaceId={workspaceId} creator={creator} shared={creator || manageAny} dragging={drag === id} onPointerDown={onCategoryPointerDown} />;
          if (tok.startsWith('d:'))
            return <FolderHeader key={tok} id={id} workspaceId={workspaceId} dragging={drag === id} target={into === id} onPointerDown={onFolderPointerDown} onNewFolder={onNewFolder} />;
          const place: RowPlace = tok.startsWith('f:') || tok.startsWith('g:') ? 'fav' : tok.startsWith('x:') ? 'hidden' : 'all';
          return <BoardRow key={tok} id={id} workspaceId={workspaceId} place={place} nested={tok.startsWith('g:')} dragging={drag === id} onPointerDown={onPointerDown} onNewFolder={onNewFolder} />;
        })}
      </div>
      {live === 0 ? (
        creator ? (
          <button
            type="button"
            onClick={() => useBoardsUi.getState().openSettings({ boardId: '', workspaceId })}
            className="mt-1 flex w-full items-center gap-2 rounded-[var(--radius-card)] border border-dashed border-line py-2 pl-3 pr-3 text-left text-caption text-muted hover:bg-hover hover:text-fg focus-visible:bg-hover mobile:mx-3 mobile:w-[calc(100%-1.5rem)]"
            data-testid="boards-empty"
          >
            <Plus className="size-[18px] shrink-0" aria-hidden />
            <span className="min-w-0 flex-1">{t('boards.noBoardsAdmin')}</span>
          </button>
        ) : (
          <p className="px-3 py-2 text-caption text-muted" data-testid="boards-empty">
            {t('boards.noBoards')}
          </p>
        )
      ) : null}
      {(creator || manageAny) && !hideArchive ? <ArchivedBoards workspaceId={workspaceId} live={live} /> : null}
      {line !== null ? <div aria-hidden className="pointer-events-none absolute inset-x-3 z-10 h-0.5 rounded-full bg-accent" style={{ top: Math.max(0, line - 1) }} /> : null}
    </div>
  );
}

/**
 * A group header of the column (ADR-0180, CBF-335): one component for every collapsible level.
 * A section — «Избранное», «Проекты», the boards without a category, every shared category,
 * «Скрытые», «Архив» — is a label like the chat sidebar's categories: `GROUP_LABEL`, no icon, on
 * the rows' inset, with the same air above every section (where one section ends and the next
 * begins reads at a glance). A folder of mine inside «Избранное» / «Проекты» (`item`) is not a
 * section but an item of one: a row's geometry, type and plate, its folder icon in the rows' icon
 * slot (every item has an icon, a section never has one), and its rows indented one step
 * (sidebarRow `NESTED_ROW`). Either way the caret stands right after the label (always on the
 * desktop, rotated while collapsed; a section's caret comes first on the phone), the count in the
 * rows' trailing cell while collapsed (or always, `countAlways`), the ⋯ in the same cell on hover
 * or keyboard focus of the header (always on the phone); a right click opens the same menu.
 */
function GroupHeader({
  label,
  collapsed,
  onToggle,
  count = 0,
  countAlways = false,
  item = false,
  icon,
  target = false,
  menu,
  testId,
  toggleTestId,
  onDoubleClick,
  data,
  onPointerDown,
  dragging = false,
  children,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'onPointerDown'> & {
  ref?: Ref<HTMLDivElement>;
  label: string;
  collapsed: boolean;
  onToggle: () => void;
  count?: number;
  countAlways?: boolean;
  /** A folder of mine (CBF-335): an item of its section in a row's geometry, not a section label. */
  item?: boolean;
  /** In the rows' icon slot (an `item` only). */
  icon?: ReactNode;
  /** A drop goes into this group (a folder of «Избранное»). */
  target?: boolean;
  /** The ⋯ menu (the same items as the right click; a long press on the phone). */
  menu?: { label: string; items: (kit: MenuKit) => ReactNode };
  testId: string;
  toggleTestId?: string;
  onDoubleClick?: () => void;
  data?: Record<`data-${string}`, string>;
  onPointerDown?: (e: ReactPointerEvent) => void;
  dragging?: boolean;
  /** Replaces the toggle (the inline rename). */
  children?: ReactNode;
}): ReactNode {
  const showCount = count > 0 && (collapsed || countAlways);
  const [open, setOpen] = useState(false);
  // Phone: a long press on the header opens its ⋯ menu (docs/08 «Свайпы и долгое нажатие»), like a row's.
  const press = useLongPress(useMobile() && !!menu, () => setOpen(true));
  return (
    <div
      {...rest}
      {...data}
      {...press}
      onPointerDown={(e) => {
        if (!(e.target as HTMLElement).closest('[data-row-menu], input')) press.onPointerDown?.(e);
        onPointerDown?.(e);
      }}
      className={cx(
        'group/cat relative flex items-center',
        item
          ? cx('rounded-[var(--radius-card)] [--hdr-pt:0px] mobile:rounded-none', BOARD_ROW, ROW_HOVER, ROW_FOCUS)
          : // --hdr-pt: the label row's top padding; the ⋯ and the count cell centre on what is below it.
            // mt-1 + pt-1: every section has the same 8 px of air above its label (the chat's categories).
            'mt-1 h-8 rounded-[var(--radius-row)] pr-3 pt-1 [--hdr-pt:4px] mobile:mt-0 mobile:h-11 mobile:pr-1.5 mobile:pt-2 mobile:[--hdr-pt:8px]',
        target && DROP_INTO,
        dragging && 'opacity-40',
      )}
      data-testid={testId}
      data-collapsed={collapsed || undefined}
    >
      {children ?? (
        <button
          type="button"
          onClick={onToggle}
          onDoubleClick={onDoubleClick}
          aria-expanded={!collapsed}
          aria-label={collapsed ? t('shell.categoryExpand', { name: label }) : t('shell.categoryCollapse', { name: label })}
          title={label}
          className={cx(
            'flex h-full min-w-0 flex-1 items-center text-left',
            item
              ? 'gap-2 text-list text-muted group-hover/cat:text-fg mobile:gap-3'
              : cx('gap-1 rounded-[var(--radius-row)] pl-3 transition-colors duration-[var(--motion-fast)] hover:text-fg focus-visible:text-fg mobile:pl-3', GROUP_LABEL),
          )}
          data-testid={toggleTestId}
        >
          {/* A section on the phone: the caret first; on the desktop (ADR-0180) and for a folder: right after the name, always. */}
          {item ? (
            <span className={cx(ICON_SLOT, 'text-muted')} aria-hidden>
              {icon}
            </span>
          ) : (
            <ChevronDown className={cx('hidden size-3 shrink-0 transition-transform duration-[var(--motion-fast)] mobile:block', collapsed && '-rotate-90')} strokeWidth={2.25} aria-hidden />
          )}
          <span className="truncate">{label}</span>
          <ChevronDown className={cx('size-3.5 shrink-0 opacity-70 transition-transform duration-[var(--motion-fast)]', !item && 'mobile:hidden', collapsed && '-rotate-90')} strokeWidth={2} aria-hidden />
        </button>
      )}
      <span className={TRAIL_CELL}>
        {showCount ? (
          <span className={cx(item ? TRAIL_COUNT : 'text-caption font-medium tabular-nums text-faint', !!menu && 'group-hover/cat:invisible group-has-[button:focus-visible]/cat:invisible group-has-[[data-state=open]]/cat:invisible mobile:hidden')} data-testid={`${testId}-count`}>
            {count > 99 ? '99+' : count}
          </span>
        ) : null}
      </span>
      {menu ? <HeaderMore label={menu.label} items={menu.items} testId={testId} open={open} onOpenChange={setOpen} /> : null}
    </div>
  );
}

/** «Свернуть / Развернуть» — the first item of every group header's menu (ADR-0180). */
function CollapseItem({ kit: { Item }, collapsed, onToggle }: { kit: MenuKit; collapsed: boolean; onToggle: () => void }): ReactNode {
  return (
    <Item className={menuItem} onSelect={onToggle} data-testid="group-collapse">
      <ChevronDown className={cx('size-4', collapsed && '-rotate-90')} aria-hidden /> {collapsed ? t('boards.group.expand') : t('boards.group.collapse')}
    </Item>
  );
}

/** «Настроить колонку…» at the end of every group header's menu (ADR-0180). */
function CustomizeItem({ kit: { Item }, workspaceId }: { kit: MenuKit; workspaceId: string }): ReactNode {
  return (
    <Item className={menuItem} onSelect={() => openCustomize(workspaceId)} data-testid="group-customize">
      <SlidersHorizontal className="size-4" aria-hidden /> {t('boards.customize')}
    </Item>
  );
}

/** «Изменить общий порядок» of a shared group's menu (ADR-0180): CREATE_BOARDS or MANAGE_BOARD of some board. */
function SharedEditItem({ kit: { Item, Separator }, workspaceId }: { kit: MenuKit; workspaceId: string }): ReactNode {
  const on = useBoardsUi((s) => s.sharedEdit === workspaceId);
  if (on) return null;
  return (
    <>
      <Separator className={menuSeparator} />
      <Item className={menuItem} onSelect={() => useBoardsUi.getState().setSharedEdit(workspaceId)} data-testid="boards-edit-shared">
        <ArrowUpDown className="size-4" aria-hidden /> {t('boards.editShared')}
      </Item>
    </>
  );
}

/** «Вы меняете порядок для всех · Готово» on top of the column while the shared layout is edited (ADR-0180). */
function SharedEditBanner(): ReactNode {
  return (
    <div className="sticky top-0 z-10 mb-1 flex min-h-8 items-center gap-2 rounded-[var(--radius-card)] bg-accent/12 py-1 pl-3 pr-1 text-caption leading-snug text-fg mobile:mx-3" data-testid="boards-shared-edit">
      <ArrowUpDown className="size-3.5 shrink-0 text-accent-text" aria-hidden />
      <span className="min-w-0 flex-1">{t('boards.editSharedBanner')}</span>
      <button
        type="button"
        onClick={() => useBoardsUi.getState().setSharedEdit(null)}
        className="h-6 shrink-0 rounded-[var(--radius-icon)] px-2 font-semibold text-fg hover:bg-hover focus-visible:bg-hover"
        data-testid="boards-shared-edit-done"
      >
        {t('boards.editSharedDone')}
      </button>
    </div>
  );
}

/** My column as a `Layout` (ADR-0180): my placements over the shared layout, hidden boards out (they live in «Скрытые» only). */
function myLayout(workspaceId: string, showEmpty: boolean): Layout {
  const s = useBoards.getState();
  return personalLayout(
    workspaceBoards(s.boards, workspaceId).filter((b) => !b.hidden),
    workspaceCategories(s.categories, workspaceId),
    showEmpty,
  );
}

/**
 * «Выше / Ниже» of a group header outside «Изменить общий порядок» (ADR-0180): my order of the
 * groups (the same as dragging the handle in «Настроить колонку…»).
 */
function GroupStepItems({ kit: { Item }, workspaceId, itemKey }: { kit: MenuKit; workspaceId: string; itemKey: string }): ReactNode {
  return (
    <>
      <Item className={menuItem} onSelect={() => stepGroup(workspaceId, itemKey, -1)} data-testid="group-up">
        <ArrowUp className="size-4" aria-hidden /> {t('shell.moveUp')}
      </Item>
      <Item className={menuItem} onSelect={() => stepGroup(workspaceId, itemKey, 1)} data-testid="group-down">
        <ArrowDown className="size-4" aria-hidden /> {t('shell.moveDown')}
      </Item>
    </>
  );
}

/**
 * The top block of the column (ADR-0180): «Мои задачи» and the saved searches in my order, without
 * the ones set to «Не показывать» (or to «Когда есть счётчик» with nothing to count) — «Ещё» goes
 * right after them.
 */
function TopRows({ workspaceId }: { workspaceId: string }): ReactNode {
  useSavedSearchesLoad(workspaceId);
  const keys = useTopKeys(workspaceId);
  return keys.map((k) => (k === SB.myTasks ? <MyTasksRow key={k} workspaceId={workspaceId} /> : <SavedRow key={k} id={k.slice('search:'.length)} workspaceId={workspaceId} />));
}

/** How many boards a collapsed group folds away (`key`: a category id, `f:<folder>` or null). 0 while open. */
function useGroupCount(workspaceId: string, key: string | null, collapsed: boolean): number {
  const shared = useBoardsUi((s) => s.sharedEdit === workspaceId);
  return useBoards((s) => {
    if (!collapsed) return 0;
    const boards = workspaceBoards(s.boards, workspaceId).filter((b) => !b.hidden);
    const layout = shared ? boardLayout(boards, workspaceCategories(s.categories, workspaceId), true) : personalLayout(boards, workspaceCategories(s.categories, workspaceId), true);
    return layout.find((c) => c.categoryId === key)?.rooms.length ?? 0;
  });
}

/** «Избранное» (ADR-0180): collapsible (mine, boardsUi, per workspace); ⋯ / right click: collapse, «Новая папка», «Показывать». */
function FavHeader({ workspaceId, onNewFolder }: { workspaceId: string; onNewFolder: (boardId: string) => void }): ReactNode {
  const key = `fav:${workspaceId}`;
  const collapsed = useBoardsUi((s) => !!s.sidebarSections[key]);
  // Only while collapsed: the number of rows folded away.
  const count = useBoards((s) => (collapsed ? workspaceBoards(s.boards, workspaceId).filter((b) => !b.hidden && b.favorite).length : 0));
  const label = t('boards.sec.favorites');
  const toggle = (): void => useBoardsUi.getState().toggleSidebarSection(key);
  const items = (kit: MenuKit): ReactNode => (
    <>
      <CollapseItem kit={kit} collapsed={collapsed} onToggle={toggle} />
      <kit.Item className={menuItem} onSelect={() => onNewFolder('')} data-testid="boards-fav-new-folder">
        <FolderPlus className="size-4" aria-hidden /> {t('boards.folder.new')}
      </kit.Item>
      <GroupStepItems kit={kit} workspaceId={workspaceId} itemKey={SB.favorites} />
      <kit.Separator className={menuSeparator} />
      <ShowSub kit={kit} itemKey={SB.favorites} />
      <CustomizeItem kit={kit} workspaceId={workspaceId} />
    </>
  );
  return (
    <WithContext items={items} testId="boards-fav-section-context">
      <GroupHeader
        label={label}
        collapsed={collapsed}
        count={count}
        onToggle={toggle}
        testId="boards-fav-section"
        toggleTestId="boards-fav-toggle"
        data={{ 'data-fav-header': '' }}
        menu={{ label: t('boards.sectionMenu', { name: label }), items }}
      />
    </WithContext>
  );
}

/**
 * The «Открыть проекты…» row of the «Проекты» group (ADR-0184 addendum 2026-12-06): the section
 * stands while the workspace has a project, and this faint row — the only one while nothing is
 * pinned — switches the open board to its «Проекты» view (the first board with projects when the
 * open one has none), the same page the header button opens.
 */
const ProjectsHintRow = memo(function ProjectsHintRow({ workspaceId }: { workspaceId: string }): ReactNode {
  const click = (): void => {
    // The open board when it has projects, else the first visible board that has any.
    const s = useBoards.getState();
    const openId = useBoardsUi.getState().boardOf[workspaceId] ?? '';
    const boards = workspaceBoards(s.boards, workspaceId).filter((b) => b.projects.length > 0);
    const board = boards.find((b) => b.id === openId)?.id ?? boards[0]?.id ?? '';
    if (board) openProjectsView(workspaceId, board);
  };
  return (
    <button
      type="button"
      onClick={click}
      className={cx('flex items-center rounded-[var(--radius-card)] text-left text-list text-faint hover:bg-hover hover:text-fg mobile:rounded-none', BOARD_ROW, ROW_HOVER, ROW_FOCUS)}
      data-testid="board-projects-hint"
    >
      <span className="grid w-[18px] shrink-0 place-items-center text-faint mobile:size-10" aria-hidden>
        <FolderKanban className="size-[14px] mobile:size-4" />
      </span>
      <span className="ml-2 min-w-0 flex-1 truncate mobile:ml-3">{t('projects.openHint')}</span>
    </button>
  );
});

/**
 * «Проекты» (ADR-0184): my pinned projects of the workspace in my order and my folders of them
 * (the addendum), collapsible (mine, boardsUi, per workspace). ⋯ / right click: collapse, «Новая
 * папка», my order of the groups, «Показывать» — the group has no counter of mine.
 */
function ProjectsHeader({ workspaceId, onNewFolder }: { workspaceId: string; onNewFolder: (projectId: string) => void }): ReactNode {
  const key = `projects:${workspaceId}`;
  const collapsed = useBoardsUi((s) => !!s.sidebarSections[key]);
  // Only while collapsed: the number of rows folded away.
  const count = useBoards((s) => {
    if (!collapsed) return 0;
    const known = new Set(workspaceBoards(s.boards, workspaceId).flatMap((b) => b.projects.map((p) => p.id)));
    return workspaceProjectFavs(s.projectFavs, workspaceId).filter((f) => known.has(f.projectId)).length;
  });
  const label = t('boards.sec.projects');
  const toggle = (): void => useBoardsUi.getState().toggleSidebarSection(key);
  const items = (kit: MenuKit): ReactNode => (
    <>
      <CollapseItem kit={kit} collapsed={collapsed} onToggle={toggle} />
      {/* ADR-0184 addendum: my folders of the group, as in «Избранное». */}
      <kit.Item className={menuItem} onSelect={() => onNewFolder('')} data-testid="boards-projects-new-folder">
        <FolderPlus className="size-4" aria-hidden /> {t('boards.folder.new')}
      </kit.Item>
      <GroupStepItems kit={kit} workspaceId={workspaceId} itemKey={SB.projects} />
      <kit.Separator className={menuSeparator} />
      <ShowSub kit={kit} itemKey={SB.projects} />
      <CustomizeItem kit={kit} workspaceId={workspaceId} />
    </>
  );
  return (
    <WithContext items={items} testId="boards-projects-section-context">
      <GroupHeader
        label={label}
        collapsed={collapsed}
        count={count}
        onToggle={toggle}
        testId="boards-projects-section"
        toggleTestId="boards-projects-toggle"
        data={{ 'data-proj-header': '' }}
        menu={{ label: t('boards.sectionMenu', { name: label }), items }}
      />
    </WithContext>
  );
}

/**
 * «Выше / Ниже» and «В папку ›» of a pinned project (ADR-0184 addendum; the phone has no drag):
 * within its folder or the root, and into a folder of mine, the root or a new folder. Rendered
 * only while the menu is open.
 */
function ProjectPlaceItems({ kit: { Item, Separator, Sub, SubTrigger, SubContent, Portal }, id, workspaceId, folderId, onNewFolder }: {
  kit: MenuKit;
  id: string;
  workspaceId: string;
  folderId: string;
  onNewFolder: (projectId: string) => void;
}): ReactNode {
  const folders = useBoards(
    useShallow((s) =>
      workspaceProjectFolders(s.projectFolders, workspaceId)
        .sort((a, b) => a.position - b.position)
        .map((f) => `${f.id}\u0000${f.name}`),
    ),
  );
  const items = projItemsOf(workspaceId);
  const folder = items.find((it): it is Extract<FavItem, { kind: 'folder' }> => it.kind === 'folder' && it.boards.includes(id));
  const list = folder ? folder.boards : items.map((it) => it.id);
  const at = list.indexOf(id);
  const step = (dir: -1 | 1): void => {
    if (at < 0 || at + dir < 0 || at + dir >= list.length) return;
    void setProjectItems(workspaceId, favMove(items, { board: id }, { folder: folder?.id ?? null, index: at + dir }));
  };
  const put = (to: string | null): void => {
    const now = projItemsOf(workspaceId);
    const f = to ? now.find((it) => it.kind === 'folder' && it.id === to) : null;
    const index = f?.kind === 'folder' ? f.boards.filter((b) => b !== id).length : now.filter((it) => it.id !== id).length;
    void setProjectItems(workspaceId, favMove(now, { board: id }, { folder: to, index }));
  };
  return (
    <>
      <Item className={menuItem} disabled={at <= 0} onSelect={() => step(-1)} data-testid="project-row-up">
        <ArrowUp className="size-4" aria-hidden /> {t('shell.moveUp')}
      </Item>
      <Item className={menuItem} disabled={at < 0 || at >= list.length - 1} onSelect={() => step(1)} data-testid="project-row-down">
        <ArrowDown className="size-4" aria-hidden /> {t('shell.moveDown')}
      </Item>
      <Sub>
        <SubTrigger className={cx(menuItem, 'data-[state=open]:not-data-[highlighted]:bg-hover')} data-testid="project-row-folder-sub">
          <FolderInput className="size-4" aria-hidden />
          <span className="flex-1">{t('boards.fav.moveTo')}</span> <ChevronRight className="size-4" aria-hidden />
        </SubTrigger>
        <Portal>
          <SubContent className={cx(menuBox, 'w-56')} sideOffset={4} collisionPadding={16} data-testid="project-row-folder-menu">
            <Item className={menuItem} disabled={!folderId} onSelect={() => put(null)} data-testid="project-row-folder-root">
              <FolderKanban className="size-4" aria-hidden /> {t('boards.fav.root')}
            </Item>
            {folders.map((x) => {
              const [fid = '', name = ''] = x.split('\u0000');
              return (
                <Item key={fid} className={menuItem} disabled={folderId === fid} onSelect={() => put(fid)}>
                  <Folder className="size-4 shrink-0" aria-hidden /> <span className="min-w-0 truncate">{name}</span>
                </Item>
              );
            })}
            <Separator className={menuSeparator} />
            <Item className={menuItem} onSelect={() => onNewFolder(id)} data-testid="project-row-new-folder">
              <FolderPlus className="size-4" aria-hidden /> {t('boards.folder.newDots')}
            </Item>
          </SubContent>
        </Portal>
      </Sub>
    </>
  );
}

/**
 * One pinned project of the column (ADR-0184): the project's status glyph and name; a click opens
 * the project's screen (the board opens under it). In a folder of mine (the addendum) the row is
 * indented, as a board in a folder of «Избранное». ⋯ / right click: «Открыть», «Выше / Ниже» of
 * my order, «В папку ›», «Открепить». A project gone from the boards I see is not drawn (its pin
 * stays).
 */
const ProjectRow = memo(function ProjectRow({
  id,
  workspaceId,
  nested,
  dragging,
  onPointerDown,
  onNewFolder,
}: {
  id: string;
  workspaceId: string;
  nested: boolean;
  dragging: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
  onNewFolder: (projectId: string) => void;
}): ReactNode {
  // One primitive: the project's board, name and status (re-renders only when they change).
  const entry = useBoards((s) => {
    for (const b of Object.values(s.boards)) {
      const p = b.projects.find((x) => x.id === id);
      if (p) return `${b.id}\u0000${p.name}\u0000${p.status}`;
    }
    return '';
  });
  const [boardId = '', name = '', status = ''] = entry.split('\u0000');
  const folderId = useBoards((s) => s.projectFavs[id]?.folderId ?? '');
  const active = useBoardsUi((s) => s.projectOf[workspaceId] === id);
  const [menu, setMenu] = useState(false);
  const longPress = useLongPress(useMobile(), () => setMenu(true));
  const open = (): void => {
    if (boardId) openProjectScreen(workspaceId, boardId, id);
  };
  const items = (kit: MenuKit): ReactNode => {
    const { Item, Separator } = kit;
    return (
      <>
        <Item className={menuItem} onSelect={open} data-testid="project-row-open">
          <FolderKanban className="size-4" aria-hidden /> {t('projects.open')}
        </Item>
        <ProjectPlaceItems kit={kit} id={id} workspaceId={workspaceId} folderId={folderId} onNewFolder={onNewFolder} />
        <Separator className={menuSeparator} />
        <Item className={menuItem} onSelect={() => void setProjectFavorite(boardId, id, false)} data-testid="project-row-unpin">
          <PinOff className="size-4" aria-hidden /> {t('projects.unpin')}
        </Item>
      </>
    );
  };
  if (!entry) return null;
  return (
    <WithContext items={items} testId="project-row-context">
      <div
        {...longPress}
        onPointerDown={(e) => {
          if (!(e.target as HTMLElement).closest('[data-row-menu]')) longPress.onPointerDown?.(e);
          onPointerDown(e, id);
        }}
        className={cx(
          'group/board relative flex items-center rounded-[var(--radius-card)] mobile:static mobile:rounded-none',
          nested ? NESTED_ROW : BOARD_ROW,
          active ? 'bg-active' : cx(ROW_HOVER, ROW_FOCUS),
          dragging && 'opacity-40',
        )}
        data-project-row={id}
        data-folder={nested ? folderId : ''}
        data-testid="board-project-row"
      >
        <button
          type="button"
          onClick={open}
          aria-current={active ? 'page' : undefined}
          className={cx('flex h-full min-w-0 flex-1 items-center gap-2 pr-7 text-left text-list mobile:gap-3 mobile:pr-0', active ? 'font-medium text-fg' : 'text-muted group-hover/board:text-fg')}
          data-testid="board-project-open"
        >
          <span className={ICON_SLOT} aria-hidden>
            <ProjectIcon status={PROJECT_STATUSES.find((x) => String(x) === status) ?? BoardProjectStatus.BACKLOG} size={16} />
          </span>
          <span className="min-w-0 flex-1 truncate">{name}</span>
        </button>
        <Dropdown.Root modal={false} open={menu} onOpenChange={setMenu}>
          <Dropdown.Trigger asChild>
            <button type="button" data-row-menu aria-label={t('projects.rowMenu', { name })} className={cx(ROW_MORE, ACT)} data-testid="board-project-more">
              <Ellipsis className="size-4" aria-hidden />
            </button>
          </Dropdown.Trigger>
          <Dropdown.Portal>
            <Dropdown.Content className={menuBox} sideOffset={4} align="start" collisionPadding={16} data-testid="board-project-menu">
              {items(Dropdown)}
            </Dropdown.Content>
          </Dropdown.Portal>
        </Dropdown.Root>
      </div>
    </WithContext>
  );
});

/**
 * The boards without a category (ADR-0180): a group like any category — «Без категории» next to
 * them («Доски» while there are none). Collapsing or hiding it touches only its own boards.
 */
function UncategorizedHeader({ workspaceId, shared }: { workspaceId: string; shared: boolean }): ReactNode {
  const key = `all:${workspaceId}`;
  const collapsed = useBoardsUi((s) => !!s.sidebarSections[key]);
  const count = useGroupCount(workspaceId, null, collapsed);
  const label = useUncategorizedLabel(workspaceId);
  const sharedEdit = useBoardsUi((s) => s.sharedEdit === workspaceId);
  const toggle = (): void => useBoardsUi.getState().toggleSidebarSection(key);
  const items = (kit: MenuKit): ReactNode => (
    <>
      <CollapseItem kit={kit} collapsed={collapsed} onToggle={toggle} />
      {sharedEdit ? null : <GroupStepItems kit={kit} workspaceId={workspaceId} itemKey={SB.boards} />}
      <kit.Separator className={menuSeparator} />
      <ShowSub kit={kit} itemKey={SB.boards} />
      <CustomizeItem kit={kit} workspaceId={workspaceId} />
      {shared ? <SharedEditItem kit={kit} workspaceId={workspaceId} /> : null}
    </>
  );
  return (
    <WithContext items={items} testId="boards-all-section-context">
      <GroupHeader
        label={label}
        collapsed={collapsed}
        count={count}
        onToggle={toggle}
        testId="boards-all-section"
        toggleTestId="boards-all-toggle"
        data={{ 'data-group': '', 'data-group-header': UNCAT }}
        menu={{ label: t('boards.sectionMenu', { name: label }), items }}
      />
    </WithContext>
  );
}

/** «Скрытые · N» after the groups (ADR-0180): my hidden boards, collapsed by default (every start). */
function HiddenHeader({ workspaceId, count }: { workspaceId: string; count: number }): ReactNode {
  const key = `hidden:${workspaceId}`;
  const open = useBoardsUi((s) => !!s.sidebarSections[key]);
  const label = t('boards.sec.hidden');
  const toggle = (): void => useBoardsUi.getState().toggleSidebarSection(key);
  const items = (kit: MenuKit): ReactNode => (
    <>
      <CollapseItem kit={kit} collapsed={!open} onToggle={toggle} />
      <kit.Separator className={menuSeparator} />
      <ShowSub kit={kit} itemKey={SB.hidden} />
      <CustomizeItem kit={kit} workspaceId={workspaceId} />
    </>
  );
  return (
    <WithContext items={items} testId="boards-hidden-section-context">
      <GroupHeader
        label={label}
        collapsed={!open}
        count={count}
        countAlways
        onToggle={toggle}
        testId="boards-hidden-section"
        toggleTestId="boards-hidden-toggle"
        menu={{ label: t('boards.sectionMenu', { name: label }), items }}
      />
    </WithContext>
  );
}

/**
 * The administrator's items of a category (CREATE_BOARDS): rename, delete — and in «Изменить общий
 * порядок» the shared «Выше / Ниже» (outside it «Выше / Ниже» is my order, GroupStepItems).
 */
function CategoryItems({ kit: { Item, Separator }, onRename, onStep, onRemove }: { kit: MenuKit; onRename: () => void; onStep: ((dir: -1 | 1) => void) | null; onRemove: () => void }): ReactNode {
  return (
    <>
      <Separator className={menuSeparator} />
      <Item className={menuItem} onSelect={onRename} data-testid="category-rename">
        <Pencil className="size-4" aria-hidden /> {t('shell.categoryRename')}
      </Item>
      {onStep ? (
        <>
          <Item className={menuItem} onSelect={() => onStep(-1)} data-testid="category-up">
            <ArrowUp className="size-4" aria-hidden /> {t('shell.moveUp')}
          </Item>
          <Item className={menuItem} onSelect={() => onStep(1)} data-testid="category-down">
            <ArrowDown className="size-4" aria-hidden /> {t('shell.moveDown')}
          </Item>
        </>
      ) : null}
      <Item className={cx(menuItem, 'text-danger-text')} onSelect={onRemove} data-testid="category-delete">
        <Trash2 className="size-4" aria-hidden /> {t('shell.categoryDelete')}
      </Item>
    </>
  );
}

/**
 * A board category header (ADR-0058 §1, ADR-0180): shared by the whole workspace. For everyone a
 * click collapses it (mine, local), the ⋯ / right click: collapse, «Показывать»; with CREATE_BOARDS
 * also rename / move / delete (a double click renames in place) and «Изменить общий порядок», where
 * a drag reorders the categories. Collapsed, it shows how many boards it holds.
 */
const CategoryHeader = memo(function CategoryHeader({
  id,
  workspaceId,
  creator,
  shared,
  dragging,
  onPointerDown,
}: {
  id: string;
  workspaceId: string;
  creator: boolean;
  /** «Изменить общий порядок» is offered (CREATE_BOARDS or MANAGE_BOARD of some board). */
  shared: boolean;
  dragging: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
}): ReactNode {
  const name = useBoards((s) => s.categories[id]?.name ?? '');
  const collapsed = useBoardsUi((s) => !!s.collapsedCats[id]);
  const sharedEdit = useBoardsUi((s) => s.sharedEdit === workspaceId);
  const count = useGroupCount(workspaceId, id, collapsed);
  const [editing, setEditing] = useState(false);
  const order = (): string[] => workspaceCategories(useBoards.getState().categories, workspaceId).map((c) => c.id);
  const step = (dir: -1 | 1): void => {
    const at = order().indexOf(id);
    if (at >= 0) void moveBoardCategory(workspaceId, id, at + dir);
  };
  const remove = async (): Promise<void> => {
    if (await confirmAction(t('boards.cat.deleteTitle', { name }), t('boards.cat.deleteText'), t('common.delete'))) void deleteBoardCategory(id);
  };
  const toggle = (): void => useBoardsUi.getState().toggleCategory(id);
  const items = (kit: MenuKit): ReactNode => (
    <>
      <CollapseItem kit={kit} collapsed={collapsed} onToggle={toggle} />
      {sharedEdit ? null : <GroupStepItems kit={kit} workspaceId={workspaceId} itemKey={catKey(id)} />}
      <kit.Separator className={menuSeparator} />
      <ShowSub kit={kit} itemKey={catKey(id)} />
      <CustomizeItem kit={kit} workspaceId={workspaceId} />
      {creator ? <CategoryItems kit={kit} onRename={() => setEditing(true)} onStep={sharedEdit ? step : null} onRemove={() => void remove()} /> : null}
      {shared ? <SharedEditItem kit={kit} workspaceId={workspaceId} /> : null}
    </>
  );
  return (
    <WithContext items={items} testId="board-category-context">
      <GroupHeader
        label={name}
        collapsed={collapsed}
        count={count}
        onToggle={toggle}
        onDoubleClick={creator ? () => setEditing(true) : undefined}
        testId="board-category"
        toggleTestId="board-category-toggle"
        data={{ 'data-group': '', 'data-group-header': id }}
        onPointerDown={(e) => onPointerDown(e, id)}
        dragging={dragging}
        menu={{ label: t('boards.cat.menu', { name }), items }}
      >
        {editing ? (
          <NameInput
            name={name}
            label={t('shell.categoryName')}
            onDone={(v) => {
              setEditing(false);
              if (v !== null) void renameBoardCategory(id, v);
            }}
          />
        ) : undefined}
      </GroupHeader>
    </WithContext>
  );
});

/**
 * Inline name field (a category in the group-label style, a folder in the row style): Enter or
 * leaving the field saves (`onDone(name)`), Esc cancels (`onDone(null)`).
 */
function NameInput({ name, label, row = false, onDone, testId = 'board-category-name' }: { name: string; label: string; row?: boolean; onDone: (v: string | null) => void; testId?: string }): ReactNode {
  const [value, setValue] = useState(name);
  const finished = useRef(false);
  const finish = (v: string | null): void => {
    if (finished.current) return;
    finished.current = true;
    onDone(v === null ? null : v.trim() || null);
  };
  return (
    <input
      autoFocus
      aria-label={label}
      value={value}
      maxLength={100}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => finish(value)}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          finish(value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          finish(null);
        }
      }}
      className={cx(
        'min-w-0 flex-1 rounded-[4px] bg-[var(--color-fill)] px-1.5 text-fg outline-none ring-1 ring-accent',
        row ? 'h-7 text-list' : 'h-6 text-micro font-semibold uppercase tracking-[0.04em]',
      )}
      data-testid={testId}
    />
  );
}

/** «Новая категория» (CREATE_BOARDS): goes on top of the categories; shared by the whole workspace (the dialog says so). */
export function NewCategoryDialog({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }): ReactNode {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (): Promise<void> => {
    const v = name.trim();
    if (!v) return;
    setBusy(true);
    const c = await createBoardCategory(workspaceId, v);
    setBusy(false);
    if (c) onClose();
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={t('boards.cat.new')}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button busy={busy} disabled={!name.trim()} onClick={() => void submit()} data-testid="board-category-create">
            {t('common.create')}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label={t('shell.categoryName')}>
          <Input autoFocus value={name} maxLength={100} onChange={(e) => setName(e.target.value)} data-testid="board-category-input" />
        </Field>
        {/* ADR-0180: a category is shared; personal arrangement is «Избранное» and its folders. */}
        <p className="mt-2 text-caption text-muted" data-testid="board-category-shared-hint">
          {t('boards.cat.sharedHint')}
        </p>
      </form>
    </Modal>
  );
}

/**
 * A sidebar row click (CBF-32): the board's list always shows. A task open over it is closed — store openBoard
 * is a no-op on the current board, and it only drops the task when it switches boards; a task of another board
 * opened over the current one (a parent link, a tab) would otherwise keep covering a click on the board under it.
 */
export function showBoard(workspaceId: string, boardId: string): void {
  openBoard(workspaceId, boardId);
  useBoardsUi.getState().openTask(null);
}

function MyTasksRow({ workspaceId }: { workspaceId: string }): ReactNode {
  // An open saved search (a row under this one) takes the highlight (ADR-0139).
  const saved = useTaskSearch((s) => !!s.activeSaved[workspaceId]);
  const active = useBoardsUi((s) => s.boardOf[workspaceId] === MY_TASKS) && !saved;
  const unread = useBoards((s) => unreadCount(s, workspaceId));
  const [menu, setMenu] = useState(false);
  const longPress = useLongPress(useMobile(), () => setMenu(true));
  const items = (kit: MenuKit): ReactNode => <ShowSub kit={kit} itemKey={SB.myTasks} />;
  return (
    <WithContext items={items} testId="my-tasks-context">
      <div {...longPress} className={cx('group/board relative flex items-center rounded-[var(--radius-card)] mobile:rounded-none', BOARD_ROW, active ? 'bg-active' : cx(ROW_HOVER, ROW_FOCUS))} data-testid="my-tasks-row">
        <button
          type="button"
          onClick={() => showBoard(workspaceId, MY_TASKS)}
          aria-current={active ? 'page' : undefined}
          className={cx('flex h-full min-w-0 flex-1 items-center gap-2 text-left text-list mobile:gap-3', active ? 'font-medium text-fg' : 'text-muted group-hover/board:text-fg')}
          data-testid="my-tasks"
        >
          <span className="grid shrink-0 place-items-center mobile:size-10 mobile:rounded-full mobile:bg-[var(--color-fill)]">
            <Inbox className="size-[18px] shrink-0 mobile:size-5" aria-hidden />
          </span>
          <span className="min-w-0 flex-1 truncate">{t('boards.myTasks')}</span>
          <span className={cx(TRAIL_CELL, REST, 'mobile:visible')}>{unread > 0 ? <CountBadge count={unread} tone="accent" data-testid="my-tasks-count" /> : null}</span>
        </button>
        <Dropdown.Root modal={false} open={menu} onOpenChange={setMenu}>
          <Dropdown.Trigger asChild>
            <button type="button" data-row-menu aria-label={t('boards.myTasksMenu')} className={cx(ROW_MORE, ACT, 'mobile:hidden')} data-testid="my-tasks-more">
              <Ellipsis className="size-4" aria-hidden />
            </button>
          </Dropdown.Trigger>
          <Dropdown.Portal>
            <Dropdown.Content className={menuBox} sideOffset={4} align="start" collisionPadding={16} data-testid="my-tasks-menu">
              {items(Dropdown)}
            </Dropdown.Content>
          </Dropdown.Portal>
        </Dropdown.Root>
      </div>
    </WithContext>
  );
}

/** Where a board row stands (ADR-0180): «Избранное» (root or a folder), «Доски» or «Скрытые». */
type RowPlace = 'fav' | 'all' | 'hidden';

/**
 * A folder of mine (ADR-0180), a group header with a folder icon: inside «Избранное» (`fav`) or
 * inside «Проекты» (`projects`, ADR-0184 addendum — the same folder, its items are pinned
 * projects). There is no other kind (CBF-265): a folder is a folder of a section, its boards hold
 * their star. ⋯ / right click: collapse, rename, a new folder, move up / down, delete. Only I see it.
 */
const FolderHeader = memo(function FolderHeader({
  id,
  workspaceId,
  kind = 'fav',
  dragging,
  target,
  onPointerDown,
  onNewFolder,
}: {
  id: string;
  workspaceId: string;
  kind?: 'fav' | 'projects';
  dragging: boolean;
  target: boolean;
  onPointerDown?: (e: ReactPointerEvent, id: string) => void;
  onNewFolder: (itemId: string) => void;
}): ReactNode {
  const projects = kind === 'projects';
  const name = useBoards((s) => (projects ? s.projectFolders[id]?.name : s.favFolders[id]?.name) ?? '');
  const key = `folder:${id}`;
  const collapsed = useBoardsUi((s) => !!s.sidebarSections[key]);
  const count = useBoards((s) => {
    if (!collapsed) return 0;
    if (!projects) return workspaceBoards(s.boards, workspaceId).filter((b) => b.favorite && !b.hidden && b.favoriteFolderId === id).length;
    const known = new Set(workspaceBoards(s.boards, workspaceId).flatMap((b) => b.projects.map((p) => p.id)));
    return workspaceProjectFavs(s.projectFavs, workspaceId).filter((f) => f.folderId === id && known.has(f.projectId)).length;
  });
  const [editing, setEditing] = useState(false);
  const toggle = (): void => useBoardsUi.getState().toggleSidebarSection(key);
  const step = (dir: -1 | 1): void => {
    const items = projects ? projItemsOf(workspaceId) : favItemsOf(workspaceId);
    const at = items.findIndex((it) => it.kind === 'folder' && it.id === id);
    if (at < 0 || at + dir < 0 || at + dir >= items.length) return;
    const next = favMove(items, { folder: id }, { folder: null, index: at + dir });
    void (projects ? setProjectItems(workspaceId, next) : setFavoriteItems(workspaceId, next));
  };
  const remove = async (): Promise<void> => {
    if (!(await confirmAction(t('boards.folder.deleteTitle', { name }), projects ? t('boards.folder.projectsDeleteText') : t('boards.folder.deleteText'), t('common.delete')))) return;
    void (projects ? deleteProjectFolder(workspaceId, id) : deleteFavFolder(workspaceId, id));
  };
  const items = (kit: MenuKit): ReactNode => {
    const { Item, Separator } = kit;
    return (
      <>
        <CollapseItem kit={kit} collapsed={collapsed} onToggle={toggle} />
        <Separator className={menuSeparator} />
        <Item className={menuItem} onSelect={() => setEditing(true)} data-testid="folder-rename">
          <Pencil className="size-4" aria-hidden /> {t('boards.folder.rename')}
        </Item>
        <Item className={menuItem} onSelect={() => onNewFolder('')}>
          <FolderPlus className="size-4" aria-hidden /> {t('boards.folder.newDots')}
        </Item>
        <Item className={menuItem} onSelect={() => step(-1)} data-testid="group-up">
          <ArrowUp className="size-4" aria-hidden /> {t('shell.moveUp')}
        </Item>
        <Item className={menuItem} onSelect={() => step(1)} data-testid="group-down">
          <ArrowDown className="size-4" aria-hidden /> {t('shell.moveDown')}
        </Item>
        <Separator className={menuSeparator} />
        <Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void remove()} data-testid="folder-delete">
          <Trash2 className="size-4" aria-hidden /> {t('boards.folder.delete')}
        </Item>
      </>
    );
  };
  const Icon = collapsed ? Folder : FolderOpen;
  // CBF-335: a folder is an item of its section — a row with the folder in the rows' icon slot.
  const icon = <Icon className="size-4 shrink-0 mobile:size-5" aria-hidden data-testid="board-folder-icon" />;
  return (
    <WithContext items={items} testId="board-folder-context">
      <GroupHeader
        item
        label={name}
        collapsed={collapsed}
        count={count}
        onToggle={toggle}
        onDoubleClick={() => setEditing(true)}
        icon={icon}
        target={target}
        testId={projects ? 'board-project-folder' : 'board-folder'}
        toggleTestId="board-folder-toggle"
        data={projects ? { 'data-proj-folder': id } : { 'data-fav-folder': id }}
        onPointerDown={onPointerDown ? (e) => onPointerDown(e, id) : undefined}
        dragging={dragging}
        menu={{ label: t('boards.folder.menu', { name }), items }}
      >
        {editing ? (
          <span className="flex h-full min-w-0 flex-1 items-center gap-2 mobile:gap-3">
            <span className={cx(ICON_SLOT, 'text-muted')} aria-hidden>
              {icon}
            </span>
            <NameInput
              row
              name={name}
              label={t('boards.folder.name')}
              testId="board-folder-name"
              onDone={(v) => {
                setEditing(false);
                if (v !== null) void (projects ? renameProjectFolder(workspaceId, id, v) : renameFavFolder(workspaceId, id, v));
              }}
            />
          </span>
        ) : undefined}
      </GroupHeader>
    </WithContext>
  );
});

/**
 * The name field of a new folder (ADR-0180), last in «Избранное» (or in «Проекты», `projects`):
 * Enter creates it (with the board / project, if one asked for it), Esc cancels.
 */
function NewFolderRow({ workspaceId, itemId, projects = false, onDone }: { workspaceId: string; itemId: string; projects?: boolean; onDone: () => void }): ReactNode {
  return (
    <div className={cx('flex items-center rounded-[var(--radius-card)] mobile:rounded-none', BOARD_ROW)} {...(projects ? { 'data-proj-draft': '' } : { 'data-fav-draft': '' })} data-testid={projects ? 'board-project-folder-new' : 'board-folder-new'}>
      <span className="grid w-[18px] shrink-0 place-items-center text-muted mobile:size-10" aria-hidden>
        <FolderPlus className="size-[18px] mobile:size-5" />
      </span>
      <span className="ml-2 flex min-w-0 flex-1 mobile:ml-3">
        <NameInput
          row
          name={t('boards.folder.new')}
          label={t('boards.folder.name')}
          testId="board-folder-new-name"
          onDone={(v) => {
            onDone();
            if (v) void (projects ? createProjectFolder(workspaceId, v, itemId) : createFavFolder(workspaceId, v, itemId));
          }}
        />
      </span>
    </div>
  );
}

/** «В избранное ›» / «В папку ›» of a board's menu (ADR-0180): the root, my folders, «Новая папка…». */
function FavItems({ kit: { Item, Separator, Sub, SubTrigger, SubContent, Portal }, id, workspaceId, favorite, folderId, onNewFolder }: {
  kit: MenuKit;
  id: string;
  workspaceId: string;
  favorite: boolean;
  folderId: string;
  onNewFolder: (boardId: string) => void;
}): ReactNode {
  // My folders of «Избранное» (CBF-265: the only kind there is).
  const folders = useBoards(
    useShallow((s) =>
      workspaceFavFolders(s.favFolders, workspaceId)
        .sort((a, b) => a.position - b.position)
        .map((f) => `${f.id}\u0000${f.name}`),
    ),
  );
  const put =(folder: string | null): void => {
    const items = favItemsOf(workspaceId);
    if (!folder && !favorite) {
      void setBoardFavorite(id, true);
      return;
    }
    const f = folder ? items.find((it) => it.kind === 'folder' && it.id === folder) : null;
    const index = f?.kind === 'folder' ? f.boards.filter((b) => b !== id).length : items.filter((it) => it.id !== id).length;
    void setFavoriteItems(workspaceId, favMove(items, { board: id }, { folder, index }));
  };
  return (
    <>
      {favorite ? (
        <Item className={menuItem} onSelect={() => void setBoardFavorite(id, false)} data-testid="board-fav-item">
          <Star className="size-4" fill="currentColor" aria-hidden /> {t('boards.fav.remove')}
        </Item>
      ) : null}
      <Sub>
        <SubTrigger className={cx(menuItem, 'data-[state=open]:not-data-[highlighted]:bg-hover')} data-testid="board-fav-sub">
          {favorite ? <FolderInput className="size-4" aria-hidden /> : <Star className="size-4" aria-hidden />}
          <span className="flex-1">{favorite ? t('boards.fav.moveTo') : t('boards.fav.add')}</span> <ChevronRight className="size-4" aria-hidden />
        </SubTrigger>
        <Portal>
          <SubContent className={cx(menuBox, 'w-56')} sideOffset={4} collisionPadding={16}>
            <Item className={menuItem} disabled={favorite && !folderId} onSelect={() => put(null)} data-testid="board-fav-root">
              <Star className="size-4" aria-hidden /> {favorite ? t('boards.fav.root') : t('boards.sec.favorites')}
            </Item>
            {folders.map((x) => {
              const [fid = '', name = ''] = x.split('\u0000');
              return (
                <Item key={fid} className={menuItem} disabled={favorite && folderId === fid} onSelect={() => put(fid)}>
                  <Folder className="size-4 shrink-0" aria-hidden /> <span className="min-w-0 truncate">{name}</span>
                </Item>
              );
            })}
            <Separator className={menuSeparator} />
            <Item className={menuItem} onSelect={() => onNewFolder(id)} data-testid="board-fav-new-folder">
              <FolderPlus className="size-4" aria-hidden /> {t('boards.folder.newDots')}
            </Item>
          </SubContent>
        </Portal>
      </Sub>
    </>
  );
}

/** «Выше / Ниже» of a board in «Избранное» (the phone has no drag): within its folder or the root. Rendered only while the menu is open. */
function FavStepItems({ kit: { Item }, id, workspaceId }: { kit: MenuKit; id: string; workspaceId: string }): ReactNode {
  const items = favItemsOf(workspaceId);
  const folder = items.find((it): it is Extract<FavItem, { kind: 'folder' }> => it.kind === 'folder' && it.boards.includes(id));
  const list = folder ? folder.boards : items.map((it) => it.id);
  const at = list.indexOf(id);
  const step = (dir: -1 | 1): void => {
    if (at < 0 || at + dir < 0 || at + dir >= list.length) return;
    void setFavoriteItems(workspaceId, favMove(items, { board: id }, { folder: folder?.id ?? null, index: at + dir }));
  };
  return (
    <>
      <Item className={menuItem} disabled={at <= 0} onSelect={() => step(-1)} data-testid="board-fav-up">
        <ArrowUp className="size-4" aria-hidden /> {t('shell.moveUp')}
      </Item>
      <Item className={menuItem} disabled={at < 0 || at >= list.length - 1} onSelect={() => step(1)} data-testid="board-fav-down">
        <ArrowDown className="size-4" aria-hidden /> {t('shell.moveDown')}
      </Item>
    </>
  );
}

/** The resting mark of a favourite (CBF-265): a small star at rest on the row in its group (not in «Избранное», CBF-335), in the
 * row's star cell (CBF-307: in the flow, before the count cell — a wide count pushes the cell left
 * instead of running under the star; the hover toggle takes the same cell over, CBF-256). The phone
 * has it in the trail too (no hover there; the star toggle lives in the ⋯ menu). Decorative: the
 * row's menu and the toggle carry the state. */
function StarRest(): ReactNode {
  return (
    <span className={cx(STAR_CELL, 'text-warn', REST)} aria-hidden data-testid="board-fav-mark">
      <Star className="size-3.5" fill="currentColor" aria-hidden />
    </span>
  );
}

/**
 * A board row (ADR-0042 §5, ADR-0180): emoji, name, then faint marks — a lock (private) and a
 * person (I see only my cards) — and the trailing area: my open tasks at rest, a small star on a
 * favourite in its group (CBF-265, CBF-335); the star toggle and ⋯ on hover or keyboard focus;
 * right click opens the same menu. A hidden
 * board shows no counts (hiding it is meant to quiet it; «Мои задачи» still counts my tasks). In a
 * folder the row is indented.
 */
const BoardRow = memo(function BoardRow({
  id,
  workspaceId,
  place,
  nested,
  dragging,
  onPointerDown,
  onNewFolder,
}: {
  id: string;
  workspaceId: string;
  place: RowPlace;
  nested: boolean;
  dragging: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string, place: RowPlace) => void;
  onNewFolder: (boardId: string) => void;
}): ReactNode {
  const name = useBoards((s) => s.boards[id]?.name ?? '');
  const favorite = useBoards((s) => !!s.boards[id]?.favorite);
  const folderId = useBoards((s) => s.boards[id]?.favoriteFolderId ?? '');
  const hidden = useBoards((s) => !!s.boards[id]?.hidden);
  const emoji = useBoards((s) => s.boards[id]?.emoji ?? '');
  // One kind of private board (ADR-0058 addendum 2026-10-14): isPrivate or the pre-3.5 restricted flag.
  const priv = useBoards((s) => !!(s.boards[id]?.isPrivate || s.boards[id]?.restricted));
  const mine = useBoards((s) => (s.boards[id]?.hidden ? 0 : (s.boards[id]?.myOpenTasks ?? 0)));
  // Grey by default; accent only while a task of this board has something unseen.
  const fresh = useBoards((s) => boardHasUnread(s, id, myUserId()));
  const perms = useBoards((s) => s.boards[id]?.permissions);
  const scoped = useBoards((s) => s.boards[id]?.taskScoped ?? false);
  const active = useBoardsUi((s) => s.boardOf[workspaceId] === id);
  const sharedEdit = useBoardsUi((s) => s.sharedEdit === workspaceId);
  const manage = hasBit(perms, MANAGE_BOARD);
  const entry = settingsEntryTab(perms); // CBF-73: an editor gets «Настройки» on «Статусы»
  const [forms, setForms] = useState(false);
  const formsOn = useFeatureOn(id, BoardFeature.FORMS);
  // Phone: a long press on the row opens its «…» menu (the same one, docs/08 «Свайпы и долгое нажатие»).
  const [menu, setMenu] = useState(false);
  const longPress = useLongPress(useMobile(), () => setMenu(true));
  const archive = async (): Promise<void> => {
    if (await confirmAction(t('boards.archiveBoardTitle', { name }), t('boards.archiveBoardText'), t('boards.archiveBoard'))) void removeBoard(id, false);
  };
  const muted = place === 'hidden';
  const star = favorite && place !== 'fav';
  const items = (kit: MenuKit): ReactNode => {
    const { Item, Separator } = kit;
    return (
      <>
        {hidden ? (
          <Item className={menuItem} onSelect={() => void setBoardHidden(id, false)} data-testid="board-unhide">
            <Eye className="size-4" aria-hidden /> {t('boards.unhide')}
          </Item>
        ) : (
          <FavItems kit={kit} id={id} workspaceId={workspaceId} favorite={favorite} folderId={folderId} onNewFolder={onNewFolder} />
        )}
        {/* The same menu on both copies of a starred board (in «Избранное» and in its group, ADR-0180). */}
        {favorite && !hidden ? <FavStepItems kit={kit} id={id} workspaceId={workspaceId} /> : null}
        <Separator className={menuSeparator} />
        {entry ? (
          <Item className={menuItem} onSelect={() => useBoardsUi.getState().openSettings({ boardId: id, workspaceId, tab: entry })}>
            <Settings className="size-4" aria-hidden /> {t('boards.settings')}
          </Item>
        ) : null}
        {/* CBF-266: every viewer reads who has access (read-only without MANAGE_BOARD). */}
        <Item className={menuItem} onSelect={() => useBoardsUi.getState().openSettings({ boardId: id, workspaceId, tab: 'access' })}>
          <Shield className="size-4" aria-hidden /> {t('boards.access')}
        </Item>
        {/* ADR-0180: my column for everyone; the shared category only in «Изменить общий порядок». */}
        {sharedEdit ? manage ? <MoveToCategory kit={kit} id={id} workspaceId={workspaceId} /> : null : !hidden ? <MoveToGroup kit={kit} id={id} workspaceId={workspaceId} onNewFolder={onNewFolder} /> : null}
        <Item className={menuItem} onSelect={() => copyText(boardLink(id), t('boards.linkCopied'))}>
          <Link2 className="size-4" aria-hidden /> {t('boards.copyLink')}
        </Item>
        {manage && formsOn ? (
          <Item className={menuItem} onSelect={() => setForms(true)}>
            <FileText className="size-4" aria-hidden /> {t('forms.title')}
          </Item>
        ) : null}
        {!hidden || manage ? <Separator className={menuSeparator} /> : null}
        {!hidden ? (
          <Item className={menuItem} onSelect={() => void setBoardHidden(id, true)} data-testid="board-hide">
            <EyeOff className="size-4" aria-hidden /> {t('boards.hide')}
          </Item>
        ) : null}
        {manage ? (
          <Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void archive()}>
            <Archive className="size-4" aria-hidden /> {t('boards.archive')}
          </Item>
        ) : null}
      </>
    );
  };
  return (
    <>
      {forms ? <BoardForms boardId={id} workspaceId={workspaceId} onClose={() => setForms(false)} /> : null}
      <WithContext items={items} testId="board-context" wide>
        <div
          {...(place === 'fav' ? { 'data-fav-row': id, 'data-folder': nested ? folderId : '' } : place === 'hidden' ? { 'data-hidden-row': id } : { 'data-board-row': id })}
          {...longPress}
          onPointerDown={(e) => {
            if (!(e.target as HTMLElement).closest('[data-row-menu]')) longPress.onPointerDown?.(e);
            onPointerDown(e, id, place);
          }}
          className={cx('group/board relative flex items-center rounded-[var(--radius-card)] mobile:static mobile:rounded-none', nested ? NESTED_ROW : BOARD_ROW, active ? 'bg-active' : cx(ROW_HOVER, ROW_FOCUS), dragging && 'opacity-40')}
          data-testid={place === 'fav' ? 'board-fav-row' : place === 'hidden' ? 'board-hidden-row' : 'board-row'}
        >
          <button
            type="button"
            onClick={() => showBoard(workspaceId, id)}
            {...auxOpenProps(boardPath(id))}
            aria-current={active ? 'page' : undefined}
            className={cx(
              'flex h-full min-w-0 flex-1 items-center gap-2 text-left text-list mobile:gap-3 mobile:text-list',
              HOVER_FADE,
              active ? 'font-medium text-fg' : muted ? 'text-faint group-hover/board:text-fg' : 'text-muted group-hover/board:text-fg',
            )}
          >
            <span className={cx(ICON_SLOT, 'text-[15px] leading-none mobile:text-[22px]', muted && 'opacity-60')} aria-hidden>
              {emoji || <SquareKanban className="size-[18px] mobile:size-5" />}
            </span>
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="min-w-0 truncate">{name}</span>
              {priv ? <Lock className="size-3.5 shrink-0 text-faint" aria-label={t('boards.private')} data-testid="board-private-mark" /> : null}
              {scoped ? (
                <Tip label={t('boards.scopedHint')}>
                  <span className="grid shrink-0 place-items-center text-faint" aria-label={t('boards.scopedChip')} data-testid="board-scoped-mark">
                    <UserRound className="size-3.5" aria-hidden />
                  </span>
                </Tip>
              ) : null}
            </span>
            {/* CBF-335: only what is shown at rest is reserved — a row with no count and no resting
              star gives its name the whole width; the hover controls fade the name's end (HOVER_FADE). */}
            {star || mine > 0 ? (
              <span className={ROW_TRAIL}>
                {/* CBF-265: a small resting star marks a favourite in its group (the phone has no
                  hover, its star lives in the trail). CBF-335: not inside «Избранное» — every row
                  there is a favourite, the star said nothing and doubled the clutter. With the star
                  the count cell stays reserved, so the star rests where the hover toggle appears. */}
                {star ? <StarRest /> : null}
                {/* Unseen: a badge; otherwise just the total, grey text (docs/08); the ⋯ takes the cell on hover. */}
                <span className={cx(TRAIL_CELL, REST, mine > 0 ? 'mobile:visible' : 'mobile:hidden')} title={mine > 0 ? t('boards.myOpen') : undefined} data-testid="board-row-trail">
                  {mine > 0 ? fresh ? <CountBadge count={mine} tone="accent" /> : <span className={TRAIL_COUNT}>{mine > 99 ? '99+' : mine}</span> : null}
                </span>
              </span>
            ) : null}
          </button>
          {/* Desktop hover only (CBF-256): the star toggle left of the ⋯, filled for a favourite (the phone has it in the ⋯ / long-press menu). */}
          {!hidden ? (
            <Tip label={favorite ? t('boards.fav.remove') : t('boards.fav.add')}>
              <button
                type="button"
                data-row-menu
                aria-label={favorite ? t('boards.fav.removeNamed', { name }) : t('boards.fav.addNamed', { name })}
                aria-pressed={favorite}
                onClick={() => void setBoardFavorite(id, !favorite)}
                className={cx(STAR_TOGGLE, ACT, favorite ? 'text-warn' : 'text-muted hover:text-fg')}
                data-testid="board-fav-toggle"
              >
                <Star className="size-4" fill={favorite ? 'currentColor' : 'none'} aria-hidden />
              </button>
            </Tip>
          ) : null}
          <Dropdown.Root modal={false} open={menu} onOpenChange={setMenu}>
            <Dropdown.Trigger asChild>
              <button type="button" data-row-menu aria-label={t('boards.boardMenu', { name })} className={cx(ROW_MORE, ACT)} data-testid="board-row-more">
                <Ellipsis className="size-4" aria-hidden />
              </button>
            </Dropdown.Trigger>
            <Dropdown.Portal>
              <Dropdown.Content className={cx(menuBox, 'min-w-56')} sideOffset={4} align="start" collisionPadding={16} data-testid="board-menu">
                {items(Dropdown)}
              </Dropdown.Content>
            </Dropdown.Portal>
          </Dropdown.Root>
        </div>
      </WithContext>
    </>
  );
});

/**
 * «В группу ›» of a board's menu (ADR-0180): moves the board in my column only — to the end of the
 * boards without a category or of a shared category. A folder is not a group (CBF-265): a star
 * puts a board into a folder of «Избранное», «В избранное ›».
 */
function MoveToGroup({ kit: { Item, Separator, Sub, SubTrigger, SubContent, Portal }, id, workspaceId, onNewFolder }: { kit: MenuKit; id: string; workspaceId: string; onNewFolder: (boardId: string) => void }): ReactNode {
  const none = useUncategorizedLabel(workspaceId);
  const cats = useBoards(useShallow((s) => workspaceCategories(s.categories, workspaceId).map((c) => `${c.id}\u0000${c.name}`)));
  const layout = myLayout(workspaceId, true);
  const current = layout.find((c) => c.rooms.includes(id))?.categoryId ?? null;
  const move = (key: string | null): void => {
    const now = myLayout(workspaceId, true);
    const n = now.find((c) => c.categoryId === key)?.rooms.filter((b) => b !== id).length ?? 0;
    const from = now.find((c) => c.rooms.includes(id))?.categoryId ?? null;
    void placeBoards(workspaceId, placementPlan(moveRoom(now, id, { categoryId: key, index: n }), new Set([from, key])));
  };
  const option = (x: string, icon: ReactNode): ReactNode => {
    const [key = '', label = ''] = x.split('\u0000');
    const k = key || null;
    return (
      <Item key={key || 'none'} className={menuItem} disabled={k === current} onSelect={() => move(k)}>
        {icon} <span className="min-w-0 truncate">{label}</span>
      </Item>
    );
  };
  return (
    <Sub>
      <SubTrigger className={cx(menuItem, 'data-[state=open]:not-data-[highlighted]:bg-hover')} data-testid="board-move-group">
        <FolderInput className="size-4" aria-hidden /> <span className="flex-1">{t('boards.place.moveTo')}</span> <ChevronRight className="size-4" aria-hidden />
      </SubTrigger>
      <Portal>
        <SubContent className={cx(menuBox, 'w-56')} sideOffset={4} collisionPadding={16} data-testid="board-move-group-menu">
          {option(`\u0000${none}`, <SquareKanban className="size-4" aria-hidden />)}
          {cats.map((x) => option(x, <span className="size-4" aria-hidden />))}
          <Separator className={menuSeparator} />
          <Item className={menuItem} onSelect={() => onNewFolder(id)} data-testid="board-move-new-fav-folder">
            <Star className="size-4" aria-hidden /> {t('boards.fav.newFolder')}
          </Item>
        </SubContent>
      </Portal>
    </Sub>
  );
}

/** «В категорию ›» of a board's menu (MANAGE_BOARD): the end of the chosen container. */
function MoveToCategory({ kit: { Item, Sub, SubTrigger, SubContent, Portal }, id, workspaceId }: { kit: MenuKit; id: string; workspaceId: string }): ReactNode {
  const current = useBoards((s) => s.boards[id]?.categoryId ?? '');
  const cats = useBoards(useShallow((s) => workspaceCategories(s.categories, workspaceId).map((c) => `${c.id}\u0000${c.name}`)));
  if (!cats.length) return null;
  const move = (categoryId: string): void => {
    const s = useBoards.getState();
    const n = workspaceBoards(s.boards, workspaceId).filter((b) => b.id !== id && (categoryId ? b.categoryId === categoryId : !b.categoryId || !s.categories[b.categoryId])).length;
    void moveBoardTo(workspaceId, id, { categoryId: categoryId || null, index: n });
  };
  const options = [`\u0000${t('boards.cat.none')}`, ...cats];
  return (
    <Sub>
      <SubTrigger className={cx(menuItem, 'data-[state=open]:not-data-[highlighted]:bg-hover')} data-testid="board-move-category">
        <FolderInput className="size-4" aria-hidden /> <span className="flex-1">{t('boards.cat.moveTo')}</span> <ChevronRight className="size-4" aria-hidden />
      </SubTrigger>
      <Portal>
        <SubContent className={cx(menuBox, 'w-56')} sideOffset={4} collisionPadding={16}>
          {options.map((x) => {
            const [cid = '', label = ''] = x.split('\u0000');
            return (
              <Item key={cid || 'none'} className={menuItem} disabled={cid === current} onSelect={() => move(cid)}>
                {label}
              </Item>
            );
          })}
        </SubContent>
      </Portal>
    </Sub>
  );
}

/**
 * «Архив» under the boards (ADR-0042 §3, MANAGE_BOARD): the archived boards the viewer manages
 * (shown only when there are some; refetched when a board is archived / restored) —
 * «Восстановить» brings one back, the bin deletes it for good after the key is typed.
 */
function ArchivedBoards({ workspaceId, live }: { workspaceId: string; live: number }): ReactNode {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Board[]>([]);
  const [purge, setPurge] = useState<Board | null>(null);
  useEffect(() => {
    let alive = true;
    void listArchivedBoards(workspaceId).then((l) => {
      if (alive) setList(l);
    });
    return () => {
      alive = false;
    };
  }, [workspaceId, live]);
  const drop = (id: string): void => setList((l) => l.filter((b) => b.id !== id));
  if (!list.length && !purge) return null;
  const items = (kit: MenuKit): ReactNode => (
    <>
      <CollapseItem kit={kit} collapsed={!open} onToggle={() => setOpen((v) => !v)} />
      <kit.Separator className={menuSeparator} />
      <ShowSub kit={kit} itemKey={SB.archive} />
      <CustomizeItem kit={kit} workspaceId={workspaceId} />
    </>
  );
  return (
    <div data-testid="boards-archive">
      <WithContext items={items} testId="boards-archive-section-context">
        <GroupHeader
          label={t('boards.archiveSection')}
          collapsed={!open}
          count={list.length}
          countAlways
          onToggle={() => setOpen((v) => !v)}
          testId="boards-archive-section"
          toggleTestId="boards-archive-toggle"
          menu={{ label: t('boards.sectionMenu', { name: t('boards.archiveSection') }), items }}
        />
      </WithContext>
      {open ? (
        <div className="flex flex-col gap-px pt-0.5">
          {list.map((b) => (
            <div key={b.id} className={cx('group/arch flex items-center gap-2 rounded-[var(--radius-card)] text-list text-muted', BOARD_ROW, ROW_HOVER, ROW_FOCUS)} data-testid="archived-board">
              <span className="grid w-[18px] shrink-0 place-items-center text-[15px] leading-none opacity-60" aria-hidden>
                {b.emoji || <SquareKanban className="size-[18px]" />}
              </span>
              <span className="min-w-0 flex-1 truncate">{b.name}</span>
              <Tip label={t('boards.restoreBoard')}>
                <button
                  type="button"
                  aria-label={t('boards.restoreBoard')}
                  onClick={() =>
                    void restoreBoard(b.id).then((r) => {
                      if (r) drop(b.id);
                    })
                  }
                  className="grid size-6 shrink-0 place-items-center rounded-[var(--radius-icon)] hover:bg-hover hover:text-fg focus-visible:bg-hover"
                  data-testid="board-restore"
                >
                  <ArchiveRestore className="size-4" aria-hidden />
                </button>
              </Tip>
              <Tip label={t('boards.deleteBoard')}>
                <button
                  type="button"
                  aria-label={t('boards.deleteBoard')}
                  onClick={() => setPurge(b)}
                  className="grid size-6 shrink-0 place-items-center rounded-[var(--radius-icon)] hover:bg-hover hover:text-danger-text focus-visible:bg-hover"
                  data-testid="board-purge"
                >
                  <Trash2 className="size-4" aria-hidden />
                </button>
              </Tip>
            </div>
          ))}
        </div>
      ) : null}
      {purge ? <DeleteBoardDialog board={purge} onClose={() => setPurge(null)} onDone={() => drop(purge.id)} /> : null}
    </div>
  );
}
