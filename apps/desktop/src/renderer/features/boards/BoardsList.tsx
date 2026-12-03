import * as ContextMenu from '../../components/radix/context-menu';
import * as Dropdown from '../../components/radix/dropdown-menu';
import { BoardFeature, type Board } from '@calaba/protocol';
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Eye,
  EyeOff,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Inbox,
  Link2,
  Lock,
  Pencil,
  Plus,
  Settings,
  Shield,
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
import { boardLayout, sidebarTokens } from '../../lib/boards/categories';
import { favMove, type FavItem } from '../../lib/boards/favorites';
import { categoryDropAt, roomDropAt, type Layout, type RoomTarget, type Section, type Slot } from '../../lib/roomOrder';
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
import { boardHasUnread, unreadCount, useBoards, workspaceBoards, workspaceCategories, workspaceFavFolders } from '../../stores/boards';
import { MY_TASKS, useBoardsUi } from '../../stores/boardsUi';
import { myUserId, useSession } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { useMemberRoles } from '../../stores/workspaces';
import { GROUP_LABEL, ROW_HOVER } from '../shell/ColumnHeader';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';
import { hasBit, settingsEntryTab, MANAGE_BOARD } from './model';
import { useFeatureOn } from './useBoardView';
import { SavedSearchRows } from './SavedSearches';
import { MoreRow, SB, ShowSub, useSbHidden } from './SidebarMore';
import { ACT, BOARD_ROW, DROP_INTO, NESTED_ROW, REST, ROW_MORE, ROW_TRAIL, TRAIL_CELL, TRAIL_COUNT } from './sidebarRow';
import { useTaskSearch } from '../../stores/taskSearch';

export { BOARD_ROW, ROW_TRAIL } from './sidebarRow';

type Press =
  | { kind: 'board'; id: string; y: number; started: boolean; layout: Layout; manage: boolean }
  | { kind: 'fav'; id: string; y: number; started: boolean }
  | { kind: 'folder'; id: string; y: number; started: boolean }
  | { kind: 'cat'; id: string; y: number; started: boolean; layout: Layout };
type Target = { zone: 'shared'; to: RoomTarget } | { zone: 'fav'; items: FavItem[] } | { zone: 'cat'; index: number } | { zone: 'deny' };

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

/** The ⋯ dropdown of a header (shown on hover; always on the phone). */
function HeaderMore({ label, items, testId }: { label: string; items: (kit: MenuKit) => ReactNode; testId: string }): ReactNode {
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <button
          type="button"
          data-row-menu
          aria-label={label}
          className="absolute right-2 top-[calc(50%+2px)] grid size-6 -translate-y-1/2 place-items-center rounded-[var(--radius-icon)] text-muted opacity-0 hover:bg-hover hover:text-fg focus-visible:opacity-100 group-hover/cat:opacity-100 data-[state=open]:opacity-100 mobile:right-1 mobile:top-[calc(50%+4px)] mobile:size-11 mobile:opacity-100"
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

/**
 * The room column in boards mode (ADR-0042 §5, ADR-0058 §1, ADR-0180), top to bottom: «Мои задачи»
 * and saved searches, «Ещё» (the items I moved out of sight); «Избранное» — my starred boards and
 * my own folders in my order (once something is starred or a folder exists); «Доски» — every board
 * I see: the top level, then the shared categories, and my hidden boards in a collapsed «Скрытые · N»;
 * the archive. Sections, categories and folders collapse (local). A mouse drag arranges «Избранное»
 * (anyone: boards into / out of / between folders, folders among the root items), drops a board from
 * «Доски» into it or into a folder (stars it there), moves a board in «Доски» with MANAGE_BOARD and a
 * category with CREATE_BOARDS (accent line, Esc cancels; one request per drop); without MANAGE_BOARD
 * a drop on the shared list only explains where to drop. The phone has «Выше / Ниже» in the ⋯ menu.
 * Every row's right click opens its ⋯ menu. The list subscribes to one token array (useShallow): a
 * task event re-renders nothing here.
 */
export function BoardsList({ workspaceId }: { workspaceId: string }): ReactNode {
  const me = useSession((s) => s.me?.user?.id ?? '');
  // «+ Доска», categories: CREATE_BOARDS (ADR-0048).
  const creator = mayCreateBoards(useMemberRoles(workspaceId, me));
  const activeBoard = useBoardsUi((s) => s.boardOf[workspaceId] ?? '');
  const collapsedCats = useBoardsUi((s) => s.collapsedCats);
  const sections = useBoardsUi((s) => s.sidebarSections);
  const hideMine = useSbHidden(SB.myTasks);
  const hideFav = useSbHidden(SB.favorites);
  const hideAll = useSbHidden(SB.boards);
  const hideHidden = useSbHidden(SB.hidden);
  const hideArchive = useSbHidden(SB.archive);
  // A new folder being named: `{ boardId }` — the board to star into it ('' = none).
  const [draft, setDraft] = useState<{ boardId: string } | null>(null);
  const tokens = useBoards(
    useShallow((s) =>
      sidebarTokens(workspaceBoards(s.boards, workspaceId), workspaceCategories(s.categories, workspaceId), workspaceFavFolders(s.favFolders, workspaceId), {
        showEmpty: creator,
        collapsedCats,
        sections,
        workspaceId,
        hideFav,
        hideAll,
        hideHidden,
        draft: !!draft,
        keep: activeBoard,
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

  const measure = useCallback(
    (y: number): void => {
      const el = list.current;
      const p = press.current;
      if (!el || !p) return;
      const box = el.getBoundingClientRect();
      const lineAt = (at: number | null): void => setLine(at === null ? null : at - box.top + el.scrollTop);
      setInto(null);
      // «Избранное»: everything above the «Доски» header.
      const favHead = el.querySelector<HTMLElement>('[data-fav-header]');
      const allTop = el.querySelector<HTMLElement>('[data-all-header]')?.getBoundingClientRect().top ?? Infinity;
      const inFav = !!favHead && y < allTop;
      if (p.kind === 'folder' || p.kind === 'fav' || (p.kind === 'board' && inFav)) {
        if (!favHead || !inFav) {
          target.current = null;
          lineAt(null);
          return;
        }
        const items = favItemsOf(workspaceId);
        const rows = [...el.querySelectorAll<HTMLElement>('[data-fav-folder], [data-fav-row]')];
        if (p.kind === 'folder') {
          // Folders move among the root items: a folder's block is its header and its rows.
          const blocks: Array<{ id: string; top: number; bottom: number }> = [];
          for (const n of rows) {
            const r = n.getBoundingClientRect();
            const inner = n.dataset.folder;
            if (inner) {
              const last = blocks.at(-1);
              if (last) last.bottom = r.bottom;
            } else blocks.push({ id: n.dataset.favFolder ?? n.dataset.favRow ?? '', top: r.top, bottom: r.bottom });
          }
          const others = blocks.filter((b) => b.id !== p.id);
          let index = others.findIndex((b) => y < (b.top + b.bottom) / 2);
          if (index < 0) index = others.length;
          target.current = { zone: 'fav', items: favMove(items, { folder: p.id }, { folder: null, index }) };
          lineAt(others[index]?.top ?? others.at(-1)?.bottom ?? favHead.getBoundingClientRect().bottom);
          return;
        }
        const id = p.id;
        const hit = rows.find((n) => {
          const r = n.getBoundingClientRect();
          return y >= r.top && y < r.bottom;
        });
        if (hit?.dataset.favFolder) {
          // Onto a folder header: into that folder, last.
          const fid = hit.dataset.favFolder;
          const f = items.find((it) => it.kind === 'folder' && it.id === fid);
          const n = f?.kind === 'folder' ? f.boards.filter((b) => b !== id).length : 0;
          target.current = { zone: 'fav', items: favMove(items, { board: id }, { folder: fid, index: n }) };
          setInto(fid);
          lineAt(null);
          return;
        }
        if (hit?.dataset.favRow) {
          const r = hit.getBoundingClientRect();
          const before = y < (r.top + r.bottom) / 2;
          const folder = hit.dataset.folder || null;
          const siblings = folder ? (items.find((it) => it.kind === 'folder' && it.id === folder) as Extract<FavItem, { kind: 'folder' }> | undefined)?.boards ?? [] : items.map((it) => it.id);
          const rest = siblings.filter((x) => x !== id);
          const at = rest.indexOf(hit.dataset.favRow);
          const index = at < 0 ? rest.length : before ? at : at + 1;
          target.current = { zone: 'fav', items: favMove(items, { board: id }, { folder, index }) };
          lineAt(before ? r.top : r.bottom);
          return;
        }
        // Anywhere else in the section (its header, a gap, below the last row): the end of the root.
        target.current = { zone: 'fav', items: favMove(items, { board: id }, { folder: null, index: items.filter((it) => it.id !== id).length }) };
        lineAt(rows.at(-1)?.getBoundingClientRect().bottom ?? favHead.getBoundingClientRect().bottom);
        return;
      }
      const catOf = new Map<string, string | null>();
      const layout = p.layout;
      for (const c of layout) for (const id of c.rooms) catOf.set(id, c.categoryId);
      const slots: Slot[] = [];
      for (const n of el.querySelectorAll<HTMLElement>('[data-board-row], [data-bcat-header]')) {
        const r = n.getBoundingClientRect();
        if (n.dataset.bcatHeader) slots.push({ kind: 'header', id: n.dataset.bcatHeader, top: r.top, bottom: r.bottom });
        else if (n.dataset.boardRow) slots.push({ kind: 'room', id: n.dataset.boardRow, categoryId: catOf.get(n.dataset.boardRow) ?? null, top: r.top, bottom: r.bottom });
      }
      if (p.kind === 'board') {
        // Without MANAGE_BOARD the shared list takes no drop: only «Избранное» and my folders do.
        if (!p.manage) {
          target.current = y >= allTop ? { zone: 'deny' } : null;
          lineAt(null);
          return;
        }
        const d = roomDropAt(layout, slots, y, p.id);
        target.current = d ? { zone: 'shared', to: { categoryId: d.categoryId, index: d.index } } : null;
        lineAt(d?.lineY ?? null);
      } else {
        // A category section: its header down to the next header (or the last row).
        const heads = slots.filter((x) => x.kind === 'header');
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
      else if (to.zone === 'deny') toast.info(t('boards.dragShared'));
      else if (to.zone === 'shared' && p.kind === 'board') void moveBoardTo(workspaceId, p.id, to.to);
      else if (to.zone === 'cat' && p.kind === 'cat') void moveBoardCategory(workspaceId, p.id, to.index);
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

  // The shared layout with every board (hidden ones too: positions are shared).
  const layoutNow = useCallback((): Layout => {
    const s = useBoards.getState();
    return boardLayout(workspaceBoards(s.boards, workspaceId), workspaceCategories(s.categories, workspaceId), true);
  }, [workspaceId]);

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
      if (!creator || !mouseOnly(e, 'input, [data-row-menu]')) return;
      press.current = { kind: 'cat', id, y: e.clientY, started: false, layout: layoutNow() };
    },
    [creator, layoutNow],
  );
  const onFolderPointerDown = useCallback((e: ReactPointerEvent, id: string) => {
    if (!mouseOnly(e, 'input, [data-row-menu]')) return;
    press.current = { kind: 'folder', id, y: e.clientY, started: false };
  }, []);

  return (
    <div
      ref={attachList}
      className="scrollbar-none relative min-h-0 flex-1 overflow-y-auto px-2 pt-1 mobile:px-0 mobile:pt-1"
      style={{ paddingBottom: 'calc(var(--island-height, 0px) + 20px)' }}
      onClickCapture={(e) => {
        if (suppress.current) {
          e.stopPropagation();
          e.preventDefault();
        }
      }}
      data-testid="boards-list"
    >
      {hideMine ? null : <MyTasksRow workspaceId={workspaceId} />}
      <SavedSearchRows workspaceId={workspaceId} />
      <MoreRow workspaceId={workspaceId} />
      <div className="flex flex-col gap-px mobile:gap-0">
        {tokens.map((tok) => {
          const id = tok.slice(2);
          if (tok === 'F') return <SectionHeader key={tok} kind="fav" workspaceId={workspaceId} onNewFolder={onNewFolder} />;
          if (tok === 'A') return <SectionHeader key={tok} kind="all" workspaceId={workspaceId} onNewFolder={onNewFolder} />;
          if (tok === 'n') return draft ? <NewFolderRow key={tok} workspaceId={workspaceId} boardId={draft.boardId} onDone={() => setDraft(null)} /> : null;
          if (tok === 'e')
            return (
              <p key={tok} className="px-2 py-2 text-caption text-muted mobile:px-3" data-testid="boards-all-hidden">
                {t('boards.allHidden')}
              </p>
            );
          if (tok.startsWith('H:')) return <HiddenHeader key="H" workspaceId={workspaceId} count={Number(id)} />;
          if (tok.startsWith('h:')) return <CategoryHeader key={tok} id={id} workspaceId={workspaceId} creator={creator} dragging={drag === id} onPointerDown={onCategoryPointerDown} />;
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
            className="mt-1 flex w-full items-center gap-2 rounded-[var(--radius-card)] border border-dashed border-line py-2 pl-2 pr-2 text-left text-caption text-muted hover:bg-hover hover:text-fg mobile:mx-3 mobile:w-[calc(100%-1.5rem)]"
            data-testid="boards-empty"
          >
            <Plus className="size-[18px] shrink-0" aria-hidden />
            <span className="min-w-0 flex-1">{t('boards.noBoardsAdmin')}</span>
          </button>
        ) : (
          <p className="px-2 py-2 text-caption text-muted mobile:px-3" data-testid="boards-empty">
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
 * A group header of the column (ADR-0180): one look for the sections («Избранное», «Доски»),
 * the categories, «Скрытые» and «Архив» — the label on the rows' 8 px inset with the caret right
 * after it (always on the desktop, rotated while collapsed; the phone keeps it first), the count in
 * the rows' trailing cell while collapsed (or always, `countAlways`), an optional ⋯ in the same cell
 * on hover.
 */
function GroupHeader({
  label,
  collapsed,
  onToggle,
  count = 0,
  countAlways = false,
  section = false,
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
  /** A top-level section: a little more air above, a semibold label. */
  section?: boolean;
  menu?: ReactNode;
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
  return (
    <div
      {...rest}
      {...data}
      onPointerDown={onPointerDown}
      className={cx('group/cat relative flex items-center pr-2 mobile:pr-1', section ? 'h-9 pt-2 mobile:h-11 mobile:pt-2' : 'h-8 pt-1 mobile:h-11 mobile:pt-2', dragging && 'opacity-40')}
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
            'flex h-full min-w-0 flex-1 items-center gap-1 rounded-[var(--radius-row)] pl-2 text-left transition-colors duration-[var(--motion-fast)] hover:text-fg mobile:pl-3',
            GROUP_LABEL,
            section && 'font-semibold text-fg/80 mobile:text-muted',
          )}
          data-testid={toggleTestId}
        >
          {/* Phone: the caret first; desktop (ADR-0180): right after the name, always. */}
          <ChevronDown className={cx('hidden size-3 shrink-0 transition-transform duration-[var(--motion-fast)] mobile:block', collapsed && '-rotate-90')} strokeWidth={2.25} aria-hidden />
          <span className="truncate">{label}</span>
          <ChevronDown className={cx('size-3.5 shrink-0 opacity-70 transition-transform duration-[var(--motion-fast)] mobile:hidden', collapsed && '-rotate-90')} strokeWidth={2} aria-hidden />
        </button>
      )}
      <span className={TRAIL_CELL}>
        {showCount ? (
          <span className={cx('text-caption font-medium tabular-nums text-faint', !!menu && 'group-hover/cat:invisible group-has-[[data-state=open]]/cat:invisible mobile:hidden')} data-testid={`${testId}-count`}>
            {count > 99 ? '99+' : count}
          </span>
        ) : null}
      </span>
      {menu}
    </div>
  );
}

/** «Избранное» / «Доски» (ADR-0180): collapsible (mine, boardsUi, per workspace), ⋯ and right click: «Новая папка», «Показывать». */
function SectionHeader({ kind, workspaceId, onNewFolder }: { kind: 'fav' | 'all'; workspaceId: string; onNewFolder: (boardId: string) => void }): ReactNode {
  const key = `${kind}:${workspaceId}`;
  const collapsed = useBoardsUi((s) => !!s.sidebarSections[key]);
  // Only while collapsed: the number of rows folded away.
  const count = useBoards((s) => (collapsed ? workspaceBoards(s.boards, workspaceId).filter((b) => !b.hidden && (kind === 'all' || b.favorite)).length : 0));
  const label = kind === 'fav' ? t('boards.sec.favorites') : t('boards.boards');
  const testId = kind === 'fav' ? 'boards-fav-section' : 'boards-all-section';
  const items = (kit: MenuKit): ReactNode => (
    <>
      {kind === 'fav' ? (
        <>
          <kit.Item className={menuItem} onSelect={() => onNewFolder('')}>
            <FolderPlus className="size-4" aria-hidden /> {t('boards.folder.new')}
          </kit.Item>
          <kit.Separator className={menuSeparator} />
        </>
      ) : null}
      <ShowSub kit={kit} itemKey={kind === 'fav' ? SB.favorites : SB.boards} />
    </>
  );
  return (
    <WithContext items={items} testId={`${testId}-context`}>
      <GroupHeader
        label={label}
        section
        collapsed={collapsed}
        count={count}
        onToggle={() => useBoardsUi.getState().toggleSidebarSection(key)}
        testId={testId}
        toggleTestId={kind === 'fav' ? 'boards-fav-toggle' : 'boards-all-toggle'}
        data={kind === 'fav' ? { 'data-fav-header': '' } : { 'data-all-header': '' }}
        menu={<HeaderMore label={t('boards.sectionMenu', { name: label })} items={items} testId={testId} />}
      />
    </WithContext>
  );
}

/** «Скрытые · N» at the bottom of «Доски» (ADR-0180): my hidden boards, collapsed by default. */
function HiddenHeader({ workspaceId, count }: { workspaceId: string; count: number }): ReactNode {
  const key = `hidden:${workspaceId}`;
  const open = useBoardsUi((s) => !!s.sidebarSections[key]);
  const items = (kit: MenuKit): ReactNode => <ShowSub kit={kit} itemKey={SB.hidden} />;
  return (
    <WithContext items={items}>
      <GroupHeader
        label={t('boards.sec.hidden')}
        collapsed={!open}
        count={count}
        countAlways
        onToggle={() => useBoardsUi.getState().toggleSidebarSection(key)}
        testId="boards-hidden-section"
        toggleTestId="boards-hidden-toggle"
        menu={<HeaderMore label={t('boards.sectionMenu', { name: t('boards.sec.hidden') })} items={items} testId="boards-hidden-section" />}
      />
    </WithContext>
  );
}

function CategoryItems({ kit: { Item, Separator }, onRename, onStep, onRemove }: { kit: MenuKit; onRename: () => void; onStep: (dir: -1 | 1) => void; onRemove: () => void }): ReactNode {
  return (
    <>
      <Item className={menuItem} onSelect={onRename}>
        <Pencil className="size-4" aria-hidden /> {t('shell.categoryRename')}
      </Item>
      <Separator className={menuSeparator} />
      <Item className={menuItem} onSelect={() => onStep(-1)}>
        <ArrowUp className="size-4" aria-hidden /> {t('shell.moveUp')}
      </Item>
      <Item className={menuItem} onSelect={() => onStep(1)}>
        <ArrowDown className="size-4" aria-hidden /> {t('shell.moveDown')}
      </Item>
      <Separator className={menuSeparator} />
      <Item className={cx(menuItem, 'text-danger-text')} onSelect={onRemove}>
        <Trash2 className="size-4" aria-hidden /> {t('shell.categoryDelete')}
      </Item>
    </>
  );
}

/**
 * A board category header (ADR-0058 §1): shared by the whole workspace. A click collapses it (my
 * own, local); with CREATE_BOARDS a hover ⋯ and the context menu rename / move / delete, a double
 * click renames in place, a drag reorders; for others the context menu only collapses / expands.
 * Collapsed, it shows how many boards it holds.
 */
const CategoryHeader = memo(function CategoryHeader({
  id,
  workspaceId,
  creator,
  dragging,
  onPointerDown,
}: {
  id: string;
  workspaceId: string;
  creator: boolean;
  dragging: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
}): ReactNode {
  const name = useBoards((s) => s.categories[id]?.name ?? '');
  const collapsed = useBoardsUi((s) => !!s.collapsedCats[id]);
  const count = useBoards((s) => (collapsed ? workspaceBoards(s.boards, workspaceId).filter((b) => b.categoryId === id && !b.hidden).length : 0));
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
  const items = (kit: MenuKit): ReactNode =>
    creator ? (
      <CategoryItems kit={kit} onRename={() => setEditing(true)} onStep={step} onRemove={() => void remove()} />
    ) : (
      <kit.Item className={menuItem} onSelect={toggle}>
        <ChevronDown className={cx('size-4', !collapsed && '-rotate-90')} aria-hidden /> {collapsed ? t('shell.categoryExpand', { name }) : t('shell.categoryCollapse', { name })}
      </kit.Item>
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
        data={{ 'data-bcat-header': id }}
        onPointerDown={(e) => onPointerDown(e, id)}
        dragging={dragging}
        menu={creator ? <HeaderMore label={t('boards.cat.menu', { name })} items={items} testId="board-category" /> : undefined}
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
      <div {...longPress} className={cx('group/board relative flex items-center rounded-[var(--radius-card)] mobile:rounded-none', BOARD_ROW, active ? 'bg-active' : ROW_HOVER)} data-testid="my-tasks-row">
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
            <Dropdown.Content className={menuBox} sideOffset={4} align="start" collisionPadding={16}>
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

/** A folder of mine in «Избранное» (ADR-0180): a folder icon, its name, the caret; ⋯ / right click rename, move, delete. */
const FolderHeader = memo(function FolderHeader({
  id,
  workspaceId,
  dragging,
  target,
  onPointerDown,
  onNewFolder,
}: {
  id: string;
  workspaceId: string;
  dragging: boolean;
  target: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
  onNewFolder: (boardId: string) => void;
}): ReactNode {
  const name = useBoards((s) => s.favFolders[id]?.name ?? '');
  const key = `folder:${id}`;
  const collapsed = useBoardsUi((s) => !!s.sidebarSections[key]);
  const count = useBoards((s) => (collapsed ? workspaceBoards(s.boards, workspaceId).filter((b) => b.favorite && !b.hidden && b.favoriteFolderId === id).length : 0));
  const [editing, setEditing] = useState(false);
  const [menu, setMenu] = useState(false);
  const longPress = useLongPress(useMobile(), () => setMenu(true));
  const toggle = (): void => useBoardsUi.getState().toggleSidebarSection(key);
  const step = (dir: -1 | 1): void => {
    const items = favItemsOf(workspaceId);
    const at = items.findIndex((it) => it.kind === 'folder' && it.id === id);
    if (at < 0 || at + dir < 0 || at + dir >= items.length) return;
    void setFavoriteItems(workspaceId, favMove(items, { folder: id }, { folder: null, index: at + dir }));
  };
  const remove = async (): Promise<void> => {
    if (await confirmAction(t('boards.folder.deleteTitle', { name }), t('boards.folder.deleteText'), t('common.delete'))) void deleteFavFolder(workspaceId, id);
  };
  const items = ({ Item, Separator }: MenuKit): ReactNode => (
    <>
      <Item className={menuItem} onSelect={() => setEditing(true)}>
        <Pencil className="size-4" aria-hidden /> {t('boards.folder.rename')}
      </Item>
      <Item className={menuItem} onSelect={() => onNewFolder('')}>
        <FolderPlus className="size-4" aria-hidden /> {t('boards.folder.new')}
      </Item>
      <Separator className={menuSeparator} />
      <Item className={menuItem} onSelect={() => step(-1)}>
        <ArrowUp className="size-4" aria-hidden /> {t('shell.moveUp')}
      </Item>
      <Item className={menuItem} onSelect={() => step(1)}>
        <ArrowDown className="size-4" aria-hidden /> {t('shell.moveDown')}
      </Item>
      <Separator className={menuSeparator} />
      <Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void remove()}>
        <Trash2 className="size-4" aria-hidden /> {t('boards.folder.delete')}
      </Item>
    </>
  );
  const Icon = collapsed ? Folder : FolderOpen;
  return (
    <WithContext items={items} testId="board-folder-context">
      <div
        data-fav-folder={id}
        {...longPress}
        onPointerDown={(e) => {
          if (!(e.target as HTMLElement).closest('[data-row-menu]')) longPress.onPointerDown?.(e);
          onPointerDown(e, id);
        }}
        className={cx('group/board relative flex items-center rounded-[var(--radius-card)] mobile:rounded-none', BOARD_ROW, target ? DROP_INTO : ROW_HOVER, dragging && 'opacity-40')}
        data-testid="board-folder"
        data-collapsed={collapsed || undefined}
      >
        <span className="grid w-[18px] shrink-0 place-items-center text-muted mobile:size-10 mobile:rounded-full mobile:bg-[var(--color-fill)]" aria-hidden>
          <Icon className="size-[18px] mobile:size-5" />
        </span>
        {editing ? (
          <span className="ml-2 flex min-w-0 flex-1 mobile:ml-3">
            <NameInput
              row
              name={name}
              label={t('boards.folder.name')}
              testId="board-folder-name"
              onDone={(v) => {
                setEditing(false);
                if (v !== null) void renameFavFolder(workspaceId, id, v);
              }}
            />
          </span>
        ) : (
          <button
            type="button"
            onClick={toggle}
            onDoubleClick={() => setEditing(true)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? t('shell.categoryExpand', { name }) : t('shell.categoryCollapse', { name })}
            className="ml-2 flex h-full min-w-0 flex-1 items-center gap-1 text-left text-list text-muted group-hover/board:text-fg mobile:ml-3"
            data-testid="board-folder-toggle"
          >
            <span className="min-w-0 truncate">{name}</span>
            <ChevronDown className={cx('size-3.5 shrink-0 opacity-70 transition-transform duration-[var(--motion-fast)]', collapsed && '-rotate-90')} strokeWidth={2} aria-hidden />
          </button>
        )}
        <span className={cx(TRAIL_CELL, TRAIL_COUNT, 'text-faint', REST, 'mobile:hidden')} data-testid="board-folder-count">
          {count > 0 ? (count > 99 ? '99+' : count) : null}
        </span>
        <Dropdown.Root modal={false} open={menu} onOpenChange={setMenu}>
          <Dropdown.Trigger asChild>
            <button type="button" data-row-menu aria-label={t('boards.folder.menu', { name })} className={cx(ROW_MORE, ACT)} data-testid="board-folder-more">
              <Ellipsis className="size-4" aria-hidden />
            </button>
          </Dropdown.Trigger>
          <Dropdown.Portal>
            <Dropdown.Content className={menuBox} sideOffset={4} align="start" collisionPadding={16} onCloseAutoFocus={(e) => e.preventDefault()} data-testid="board-folder-menu">
              {items(Dropdown)}
            </Dropdown.Content>
          </Dropdown.Portal>
        </Dropdown.Root>
      </div>
    </WithContext>
  );
});

/** The name field of a new folder (ADR-0180), last in «Избранное»: Enter creates it (with the board, if one asked for it), Esc cancels. */
function NewFolderRow({ workspaceId, boardId, onDone }: { workspaceId: string; boardId: string; onDone: () => void }): ReactNode {
  return (
    <div className={cx('flex items-center rounded-[var(--radius-card)] mobile:rounded-none', BOARD_ROW)} data-testid="board-folder-new">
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
            if (v) void createFavFolder(workspaceId, v, boardId);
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
  const folders = useBoards(useShallow((s) => workspaceFavFolders(s.favFolders, workspaceId).sort((a, b) => a.position - b.position).map((f) => `${f.id}\u0000${f.name}`)));
  const put = (folder: string | null): void => {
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
                  <Folder className="size-4" aria-hidden /> <span className="min-w-0 truncate">{name}</span>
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

/**
 * A board row (ADR-0042 §5, ADR-0180): emoji, name, then faint marks — a lock (private) and a
 * person (I see only my cards) — and the trailing area: my star (in «Доски») and my open tasks
 * at rest; the star toggle and ⋯ on hover; right click opens the same menu. A hidden board shows
 * no counts (hiding it is meant to quiet it; «Мои задачи» still counts my tasks). In a folder the
 * row is indented.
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
        {place === 'fav' ? <FavStepItems kit={kit} id={id} workspaceId={workspaceId} /> : null}
        <Separator className={menuSeparator} />
        {entry ? (
          <Item className={menuItem} onSelect={() => useBoardsUi.getState().openSettings({ boardId: id, workspaceId, tab: entry })}>
            <Settings className="size-4" aria-hidden /> {t('boards.settings')}
          </Item>
        ) : null}
        {manage ? (
          <Item className={menuItem} onSelect={() => useBoardsUi.getState().openSettings({ boardId: id, workspaceId, tab: 'access' })}>
            <Shield className="size-4" aria-hidden /> {t('boards.access')}
          </Item>
        ) : null}
        {manage ? <MoveToCategory kit={kit} id={id} workspaceId={workspaceId} /> : null}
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
          className={cx('group/board relative flex items-center rounded-[var(--radius-card)] mobile:static mobile:rounded-none', nested ? NESTED_ROW : BOARD_ROW, active ? 'bg-active' : ROW_HOVER, dragging && 'opacity-40')}
          data-testid={place === 'fav' ? 'board-fav-row' : place === 'hidden' ? 'board-hidden-row' : 'board-row'}
        >
          <button
            type="button"
            onClick={() => showBoard(workspaceId, id)}
            aria-current={active ? 'page' : undefined}
            className={cx(
              'flex h-full min-w-0 flex-1 items-center gap-2 text-left text-list mobile:gap-3 mobile:text-list',
              active ? 'font-medium text-fg' : muted ? 'text-faint group-hover/board:text-fg' : 'text-muted group-hover/board:text-fg',
            )}
          >
            <span className={cx('grid w-[18px] shrink-0 place-items-center text-[15px] leading-none mobile:size-10 mobile:rounded-full mobile:bg-[var(--color-fill)] mobile:text-[22px]', muted && 'opacity-60')} aria-hidden>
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
            <span className={ROW_TRAIL}>
              {/* The star cell: my star at rest in «Доски»; the toggle takes it on hover. */}
              <span className={cx('grid w-6 shrink-0 place-items-center mobile:hidden', REST)}>
                {favorite && place === 'all' ? <Star className="size-3.5 text-warn" fill="currentColor" aria-label={t('boards.fav.marked')} data-testid="board-fav-mark" /> : null}
              </span>
              {/* Unseen: a badge; otherwise just the total, grey text (docs/08); the ⋯ takes the cell on hover. */}
              <span className={cx(TRAIL_CELL, REST, mine > 0 ? 'mobile:visible' : 'mobile:hidden')} title={mine > 0 ? t('boards.myOpen') : undefined}>
                {mine > 0 ? fresh ? <CountBadge count={mine} tone="accent" /> : <span className={TRAIL_COUNT}>{mine > 99 ? '99+' : mine}</span> : null}
              </span>
            </span>
          </button>
          {/* Desktop hover: the star toggle in the star cell (the phone has it in the ⋯ / long-press menu). */}
          {place !== 'hidden' ? (
            <Tip label={favorite ? t('boards.fav.remove') : t('boards.fav.add')}>
              <button
                type="button"
                data-row-menu
                aria-label={favorite ? t('boards.fav.removeNamed', { name }) : t('boards.fav.addNamed', { name })}
                aria-pressed={favorite}
                onClick={() => void setBoardFavorite(id, !favorite)}
                className={cx('absolute right-9 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-[var(--radius-icon)] mobile:hidden', ACT, favorite ? 'text-warn' : 'text-muted hover:text-fg')}
                data-testid="board-fav-toggle"
              >
                <Star className="size-4" fill={favorite ? 'currentColor' : 'none'} aria-hidden />
              </button>
            </Tip>
          ) : null}
          <Dropdown.Root modal={false} open={menu} onOpenChange={setMenu}>
            <Dropdown.Trigger asChild>
              <button type="button" data-row-menu aria-label={t('boards.boardMenu', { name })} className={cx(ROW_MORE, ACT)} data-testid="board-more">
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
  const items = (kit: MenuKit): ReactNode => <ShowSub kit={kit} itemKey={SB.archive} />;
  return (
    <div data-testid="boards-archive">
      <WithContext items={items}>
        <GroupHeader
          label={t('boards.archiveSection')}
          collapsed={!open}
          count={list.length}
          countAlways
          onToggle={() => setOpen((v) => !v)}
          testId="boards-archive-section"
          toggleTestId="boards-archive-toggle"
          menu={<HeaderMore label={t('boards.sectionMenu', { name: t('boards.archiveSection') })} items={items} testId="boards-archive-section" />}
        />
      </WithContext>
      {open ? (
        <div className="flex flex-col gap-px pt-0.5">
          {list.map((b) => (
            <div key={b.id} className={cx('group/arch flex items-center gap-2 rounded-[var(--radius-card)] text-list text-muted', BOARD_ROW, ROW_HOVER)} data-testid="archived-board">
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
                  className="grid size-6 shrink-0 place-items-center rounded-[var(--radius-icon)] hover:bg-hover hover:text-fg"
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
                  className="grid size-6 shrink-0 place-items-center rounded-[var(--radius-icon)] hover:bg-hover hover:text-danger-text"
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
