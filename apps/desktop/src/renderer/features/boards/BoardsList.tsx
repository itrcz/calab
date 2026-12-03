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
  FolderInput,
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
import { memo, useCallback, useEffect, useRef, useState, type ComponentType, type HTMLAttributes, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { confirmAction } from '../../components/Confirm';
import { Button, COUNT_SLOT, CountBadge, CountText, Field, Input, Modal, Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { useLongPress } from '../../lib/longPress';
import { useMobile } from '../../lib/mobile';
import { useKeepScroll } from '../../lib/keepScroll';
import { mayCreateBoards } from '../../lib/permissions';
import { boardLayout, sidebarTokens } from '../../lib/boards/categories';
import { categoryDropAt, roomDropAt, type Layout, type RoomTarget, type Section, type Slot } from '../../lib/roomOrder';
import {
  boardLink,
  copyText,
  createBoardCategory,
  deleteBoardCategory,
  favoriteIds,
  listArchivedBoards,
  moveBoardCategory,
  moveBoardTo,
  openBoard,
  removeBoard,
  renameBoardCategory,
  restoreBoard,
  setBoardFavorite,
  setBoardHidden,
  setFavoriteOrder,
} from '../../services/boards';
import { DeleteBoardDialog } from './BoardSettings';
import { BoardForms } from './BoardForms';
import { boardHasUnread, unreadCount, useBoards, workspaceBoards, workspaceCategories } from '../../stores/boards';
import { MY_TASKS, useBoardsUi } from '../../stores/boardsUi';
import { myUserId, useSession } from '../../stores/session';
import { useMemberRoles } from '../../stores/workspaces';
import { GROUP_LABEL, GroupChevron, ROW_HOVER } from '../shell/ColumnHeader';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';
import { hasBit, settingsEntryTab, MANAGE_BOARD } from './model';
import { useFeatureOn } from './useBoardView';
import { SavedSearchRows } from './SavedSearches';
import { useTaskSearch } from '../../stores/taskSearch';

/**
 * Row geometry of the boards column (ADR-0180), one for every row kind (my tasks, saved search,
 * favourite, board, hidden): 36 px, 8 px left inset + 18 px icon + 8 px gap, 4 px right inset (a
 * «99+» badge or the active plate never touches the edge), and a fixed trailing area — a 24 px
 * star cell and a 28 px count / ⋯ cell — so names never move when the hover actions appear. The
 * phone keeps its own 56 px rows with an always-visible 44 px ⋯.
 */
export const BOARD_ROW = 'h-9 pl-2 pr-1 mobile:h-14 mobile:pl-3 mobile:pr-1';
/** The trailing area of a row (star cell + count cell); the phone sizes it by its content. */
export const ROW_TRAIL = 'flex w-[52px] shrink-0 items-center justify-end mobile:w-auto';
/** Hover actions of a row hide its resting marks (visibility, so nothing reflows). */
const REST = 'group-hover/board:invisible group-has-[:focus-visible]/board:invisible group-has-[[data-state=open]]/board:invisible';
const ACT = 'opacity-0 hover:bg-hover focus-visible:opacity-100 group-hover/board:opacity-100 group-has-[:focus-visible]/board:opacity-100 group-has-[[data-state=open]]/board:opacity-100';

type Press =
  | { kind: 'board'; id: string; y: number; started: boolean; layout: Layout; manage: boolean }
  | { kind: 'fav'; id: string; y: number; started: boolean }
  | { kind: 'cat'; id: string; y: number; started: boolean; layout: Layout };
type Target = { zone: 'shared'; to: RoomTarget } | { zone: 'fav'; order: string[] } | { zone: 'cat'; index: number };

/**
 * The room column in boards mode (ADR-0042 §5, ADR-0058 §1, ADR-0180), top to bottom: «Мои задачи»
 * and saved searches; «Избранное» — my starred boards in my own order (once something is starred);
 * «Доски» — every board I see: the top level, then the shared categories, and my hidden boards in
 * a collapsed «Скрытые · N»; the archive. Sections and categories collapse (local). A mouse drag
 * reorders «Избранное» (anyone), drops a board from «Доски» into it (stars it there), moves a
 * board in «Доски» with MANAGE_BOARD and a category with CREATE_BOARDS (accent line, Esc cancels;
 * one request per drop); the phone has «Выше / Ниже» in the ⋯ menu. The list subscribes to one
 * token array (useShallow): a task event re-renders nothing here.
 */
export function BoardsList({ workspaceId }: { workspaceId: string }): ReactNode {
  const me = useSession((s) => s.me?.user?.id ?? '');
  // «+ Доска», categories: CREATE_BOARDS (ADR-0048).
  const creator = mayCreateBoards(useMemberRoles(workspaceId, me));
  const activeBoard = useBoardsUi((s) => s.boardOf[workspaceId] ?? '');
  const collapsedCats = useBoardsUi((s) => s.collapsedCats);
  const favShut = useBoardsUi((s) => !!s.sidebarSections[`fav:${workspaceId}`]);
  const allShut = useBoardsUi((s) => !!s.sidebarSections[`all:${workspaceId}`]);
  const hiddenOpen = useBoardsUi((s) => !!s.sidebarSections[`hidden:${workspaceId}`]);
  const tokens = useBoards(
    useShallow((s) =>
      sidebarTokens(workspaceBoards(s.boards, workspaceId), workspaceCategories(s.categories, workspaceId), {
        showEmpty: creator,
        collapsedCats,
        favShut,
        allShut,
        hiddenOpen,
        keep: activeBoard,
      }),
    ),
  );
  const live = useBoards((s) => workspaceBoards(s.boards, workspaceId).length);
  const manageAny = useBoards((s) => workspaceBoards(s.boards, workspaceId).some((b) => hasBit(b.permissions, MANAGE_BOARD)));
  const { ref: list, attach: attachList } = useKeepScroll<HTMLDivElement>(`boards:${workspaceId}`);
  const [drag, setDrag] = useState<string | null>(null);
  const [line, setLine] = useState<number | null>(null);
  const press = useRef<Press | null>(null);
  const target = useRef<Target | null>(null);
  const suppress = useRef(false);

  const measure = useCallback(
    (y: number): void => {
      const el = list.current;
      const p = press.current;
      if (!el || !p) return;
      const box = el.getBoundingClientRect();
      const lineAt = (at: number | null): void => setLine(at === null ? null : at - box.top + el.scrollTop);
      // «Избранное»: its header down to the «Доски» header.
      const favHead = el.querySelector<HTMLElement>('[data-fav-header]');
      const allTop = el.querySelector<HTMLElement>('[data-all-header]')?.getBoundingClientRect().top ?? Infinity;
      if (p.kind === 'fav' || (p.kind === 'board' && favHead && y < allTop)) {
        if (!favHead) return;
        const order = favoriteIds(useBoards.getState().boards, workspaceId);
        const slots: Slot[] = [...el.querySelectorAll<HTMLElement>('[data-fav-row]')].map((n) => {
          const r = n.getBoundingClientRect();
          return { kind: 'room', id: n.dataset.favRow ?? '', categoryId: null, top: r.top, bottom: r.bottom };
        });
        const d = roomDropAt([{ categoryId: null, rooms: order }], slots, y, p.id);
        // Collapsed (or only the dragged row in it): to the end, the line under the header.
        const index = d?.index ?? order.filter((id) => id !== p.id).length;
        const next = order.filter((id) => id !== p.id);
        next.splice(index, 0, p.id);
        target.current = { zone: 'fav', order: next };
        lineAt(d?.lineY ?? favHead.getBoundingClientRect().bottom);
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
        // Without MANAGE_BOARD a board only goes into «Избранное».
        const d = p.manage ? roomDropAt(layout, slots, y, p.id) : null;
        target.current = d ? { zone: 'shared', to: { categoryId: d.categoryId, index: d.index } } : null;
        lineAt(d?.lineY ?? null);
      } else {
        // A category section: its header down to the next header (or the last row).
        const heads = slots.filter((x) => x.kind === 'header');
        const sections: Section[] = heads.map((h, i) => ({ id: h.id, top: h.top, bottom: heads[i + 1]?.top ?? slots.at(-1)?.bottom ?? h.bottom }));
        const d = categoryDropAt(sections, y, p.id);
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
      target.current = null;
      if (!commit || !to) return;
      if (to.zone === 'fav') void setFavoriteOrder(workspaceId, to.order);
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
      <MyTasksRow workspaceId={workspaceId} />
      <SavedSearchRows workspaceId={workspaceId} />
      <div className="flex flex-col gap-px mobile:gap-0">
        {tokens.map((tok) => {
          const id = tok.slice(2);
          if (tok === 'F') return <SectionHeader key={tok} kind="fav" workspaceId={workspaceId} />;
          if (tok === 'A') return <SectionHeader key={tok} kind="all" workspaceId={workspaceId} />;
          if (tok === 'e')
            return (
              <p key={tok} className="px-2 py-2 text-caption text-muted mobile:px-3" data-testid="boards-all-hidden">
                {t('boards.allHidden')}
              </p>
            );
          if (tok.startsWith('H:')) return <HiddenHeader key="H" workspaceId={workspaceId} count={Number(id)} />;
          if (tok.startsWith('h:')) return <CategoryHeader key={tok} id={id} workspaceId={workspaceId} creator={creator} dragging={drag === id} onPointerDown={onCategoryPointerDown} />;
          const place: RowPlace = tok.startsWith('f:') ? 'fav' : tok.startsWith('x:') ? 'hidden' : 'all';
          return <BoardRow key={tok} id={id} workspaceId={workspaceId} place={place} dragging={drag === id} onPointerDown={onPointerDown} />;
        })}
      </div>
      {live === 0 ? (
        creator ? (
          <button
            type="button"
            onClick={() => useBoardsUi.getState().openSettings({ boardId: '', workspaceId })}
            className="mt-1 flex w-full items-center gap-2 rounded-[var(--radius-card)] border border-dashed border-line py-2 pl-2 pr-1 text-left text-caption text-muted hover:bg-hover hover:text-fg mobile:mx-3 mobile:w-[calc(100%-1.5rem)]"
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
      {creator || manageAny ? <ArchivedBoards workspaceId={workspaceId} live={live} /> : null}
      {line !== null ? <div aria-hidden className="pointer-events-none absolute inset-x-3 z-10 h-0.5 rounded-full bg-accent" style={{ top: Math.max(0, line - 1) }} /> : null}
    </div>
  );
}

/**
 * A group header of the column (ADR-0180): one look for the sections («Избранное», «Доски»),
 * the categories, «Скрытые» and «Архив» — the label on the rows' 8 px inset, the chevron after it
 * on hover (always while collapsed; the phone keeps it first), the count in the rows' count cell
 * while collapsed (or always, `countAlways`), an optional ⋯ in the same cell on hover.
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
      className={cx('group/cat relative flex items-center pr-1 mobile:pr-1', section ? 'h-9 pt-2 mobile:h-11 mobile:pt-2' : 'h-8 pt-1 mobile:h-11 mobile:pt-2', dragging && 'opacity-40')}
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
          {/* Phone: the chevron first; desktop (owner, 07.10): after the name, on hover. */}
          <ChevronDown className={cx('hidden size-3 shrink-0 transition-transform duration-[var(--motion-fast)] mobile:block', collapsed && '-rotate-90')} strokeWidth={2.25} aria-hidden />
          <span className="truncate">{label}</span>
          <GroupChevron collapsed={collapsed} className="mobile:hidden" />
        </button>
      )}
      <span className={cx(COUNT_SLOT, 'h-7 mobile:min-w-11')}>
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

/** «Избранное» / «Доски» (ADR-0180): collapsible, the state is mine (boardsUi, per workspace). */
function SectionHeader({ kind, workspaceId }: { kind: 'fav' | 'all'; workspaceId: string }): ReactNode {
  const key = `${kind}:${workspaceId}`;
  const collapsed = useBoardsUi((s) => !!s.sidebarSections[key]);
  // Only while collapsed: the number of rows folded away.
  const count = useBoards((s) => (collapsed ? workspaceBoards(s.boards, workspaceId).filter((b) => !b.hidden && (kind === 'all' || b.favorite)).length : 0));
  const label = kind === 'fav' ? t('boards.sec.favorites') : t('boards.boards');
  return (
    <GroupHeader
      label={label}
      section
      collapsed={collapsed}
      count={count}
      onToggle={() => useBoardsUi.getState().toggleSidebarSection(key)}
      testId={kind === 'fav' ? 'boards-fav-section' : 'boards-all-section'}
      toggleTestId={kind === 'fav' ? 'boards-fav-toggle' : 'boards-all-toggle'}
      data={kind === 'fav' ? { 'data-fav-header': '' } : { 'data-all-header': '' }}
    />
  );
}

/** «Скрытые · N» at the bottom of «Доски» (ADR-0180): my hidden boards, collapsed by default. */
function HiddenHeader({ workspaceId, count }: { workspaceId: string; count: number }): ReactNode {
  const key = `hidden:${workspaceId}`;
  const open = useBoardsUi((s) => !!s.sidebarSections[key]);
  return (
    <GroupHeader
      label={t('boards.sec.hidden')}
      collapsed={!open}
      count={count}
      countAlways
      onToggle={() => useBoardsUi.getState().toggleSidebarSection(key)}
      testId="boards-hidden-section"
      toggleTestId="boards-hidden-toggle"
    />
  );
}

/** The items of a category's menu: the same for the hover ⋯ and the context menu. */
type MenuKit = {
  Item: ComponentType<{ className?: string; onSelect?: (e: Event) => void; disabled?: boolean; children?: ReactNode }>;
  Separator: ComponentType<{ className?: string }>;
};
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
 * click renames in place, a drag reorders. Collapsed, it shows how many boards it holds.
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
  const items = (kit: MenuKit): ReactNode => <CategoryItems kit={kit} onRename={() => setEditing(true)} onStep={step} onRemove={() => void remove()} />;
  const header = (
    <GroupHeader
      label={name}
      collapsed={collapsed}
      count={count}
      onToggle={() => useBoardsUi.getState().toggleCategory(id)}
      onDoubleClick={creator ? () => setEditing(true) : undefined}
      testId="board-category"
      toggleTestId="board-category-toggle"
      data={{ 'data-bcat-header': id }}
      onPointerDown={(e) => onPointerDown(e, id)}
      dragging={dragging}
      menu={
        creator ? (
          <Dropdown.Root modal={false}>
            <Dropdown.Trigger asChild>
              <button
                type="button"
                data-row-menu
                aria-label={t('boards.cat.menu', { name })}
                className="absolute right-1.5 top-[calc(50%+2px)] grid size-6 -translate-y-1/2 place-items-center rounded-[var(--radius-icon)] text-muted opacity-0 hover:bg-hover hover:text-fg focus-visible:opacity-100 group-hover/cat:opacity-100 data-[state=open]:opacity-100 mobile:right-1 mobile:top-[calc(50%+4px)] mobile:size-11 mobile:opacity-100"
                data-testid="board-category-more"
              >
                <Ellipsis className="size-4" aria-hidden />
              </button>
            </Dropdown.Trigger>
            <Dropdown.Portal>
              {/* No focus return to the ⋯: a rename picked here would blur (and end) at once. */}
              <Dropdown.Content className={menuBox} sideOffset={4} align="start" collisionPadding={16} onCloseAutoFocus={(e) => e.preventDefault()} data-testid="board-category-menu">
                {items(Dropdown)}
              </Dropdown.Content>
            </Dropdown.Portal>
          </Dropdown.Root>
        ) : undefined
      }
    >
      {editing ? (
        <CategoryNameInput
          name={name}
          onDone={(v) => {
            setEditing(false);
            if (v !== null) void renameBoardCategory(id, v);
          }}
        />
      ) : undefined}
    </GroupHeader>
  );
  if (!creator) return header;
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>{header}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        {/* No focus return to the header: it would blur (and end) the inline rename right away. */}
        <ContextMenu.Content className={menuBox} onCloseAutoFocus={(e) => e.preventDefault()} data-testid="board-category-context">
          {items(ContextMenu)}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
});

/** Inline rename: Enter or leaving the field saves (`onDone(name)`), Esc cancels (`onDone(null)`). */
function CategoryNameInput({ name, onDone }: { name: string; onDone: (v: string | null) => void }): ReactNode {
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
      aria-label={t('shell.categoryName')}
      value={value}
      maxLength={100}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => finish(value)}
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
      className="h-6 min-w-0 flex-1 rounded-[4px] bg-[var(--color-fill)] px-1.5 text-micro font-semibold uppercase tracking-[0.04em] text-fg outline-none ring-1 ring-accent"
      data-testid="board-category-name"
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
        {/* ADR-0180: a category is shared; personal arrangement is «Избранное». */}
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
  return (
    <button
      type="button"
      onClick={() => showBoard(workspaceId, MY_TASKS)}
      aria-current={active ? 'page' : undefined}
      className={cx(
        'flex w-full items-center gap-2 rounded-[var(--radius-card)] text-left text-list mobile:gap-3 mobile:rounded-none mobile:text-list',
        BOARD_ROW,
        active ? 'bg-active font-medium text-fg' : cx('text-muted hover:text-fg', ROW_HOVER),
      )}
      data-testid="my-tasks"
    >
      <span className="grid shrink-0 place-items-center mobile:size-10 mobile:rounded-full mobile:bg-[var(--color-fill)]">
        <Inbox className="size-[18px] shrink-0 mobile:size-5" aria-hidden />
      </span>
      <span className="min-w-0 flex-1 truncate">{t('boards.myTasks')}</span>
      {unread > 0 ? (
        <span className={cx(COUNT_SLOT, 'mobile:min-w-11')}>
          <CountBadge count={unread} tone="accent" />
        </span>
      ) : null}
    </button>
  );
}

/** Where a board row stands (ADR-0180): «Избранное», «Доски» or «Скрытые». */
type RowPlace = 'fav' | 'all' | 'hidden';

/**
 * A board row (ADR-0042 §5, ADR-0180): emoji, name, then faint marks — a lock (private) and a
 * person (I see only my cards) — and the trailing area: my star (in «Доски») and my open tasks
 * at rest; the star toggle and ⋯ on hover. A hidden board shows no counts (hiding it is meant to
 * quiet it; «Мои задачи» still counts my tasks).
 */
const BoardRow = memo(function BoardRow({
  id,
  workspaceId,
  place,
  dragging,
  onPointerDown,
}: {
  id: string;
  workspaceId: string;
  place: RowPlace;
  dragging: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string, place: RowPlace) => void;
}): ReactNode {
  const name = useBoards((s) => s.boards[id]?.name ?? '');
  const favorite = useBoards((s) => !!s.boards[id]?.favorite);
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
  // «Выше / Ниже» in «Избранное» (the phone has no drag).
  const favStep = (dir: -1 | 1): void => {
    const order = favoriteIds(useBoards.getState().boards, workspaceId);
    const at = order.indexOf(id);
    const to = at + dir;
    if (at < 0 || to < 0 || to >= order.length) return;
    [order[at], order[to]] = [order[to] as string, id];
    void setFavoriteOrder(workspaceId, order);
  };
  const favEdge = useBoards(
    useShallow((s) => {
      if (place !== 'fav') return [false, false];
      const order = favoriteIds(s.boards, workspaceId);
      return [order[0] === id, order.at(-1) === id];
    }),
  );
  const muted = place === 'hidden';
  return (
    <>
      {forms ? <BoardForms boardId={id} workspaceId={workspaceId} onClose={() => setForms(false)} /> : null}
      <div
        {...(place === 'fav' ? { 'data-fav-row': id } : place === 'hidden' ? { 'data-hidden-row': id } : { 'data-board-row': id })}
        {...longPress}
        onPointerDown={(e) => {
          if (!(e.target as HTMLElement).closest('[data-row-menu]')) longPress.onPointerDown?.(e);
          onPointerDown(e, id, place);
        }}
        className={cx('group/board relative flex items-center rounded-[var(--radius-card)] mobile:static mobile:rounded-none', BOARD_ROW, active ? 'bg-active' : ROW_HOVER, dragging && 'opacity-40')}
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
            {mine > 0 ? (
              fresh ? (
                <span className={cx(COUNT_SLOT, REST)}>
                  <CountBadge count={mine} tone="accent" title={t('boards.myOpen')} />
                </span>
              ) : (
                <CountText count={mine} title={t('boards.myOpen')} className={cx(REST, 'mobile:visible')} />
              )
            ) : (
              <span className={cx(COUNT_SLOT, 'mobile:hidden')} />
            )}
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
              className={cx('absolute right-8 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-[var(--radius-icon)] mobile:hidden', ACT, favorite ? 'text-warn' : 'text-muted hover:text-fg')}
              data-testid="board-fav-toggle"
            >
              <Star className="size-4" fill={favorite ? 'currentColor' : 'none'} aria-hidden />
            </button>
          </Tip>
        ) : null}
        <Dropdown.Root modal={false} open={menu} onOpenChange={setMenu}>
          <Dropdown.Trigger asChild>
            <button
              type="button"
              data-row-menu
              aria-label={t('boards.boardMenu', { name })}
              className={cx('absolute right-1.5 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-[var(--radius-icon)] text-muted hover:text-fg data-[state=open]:opacity-100 mobile:static mobile:size-11 mobile:translate-y-0 mobile:opacity-100', ACT)}
            >
              <Ellipsis className="size-4" aria-hidden />
            </button>
          </Dropdown.Trigger>
          <Dropdown.Portal>
            <Dropdown.Content className={cx(menuBox, 'min-w-56')} sideOffset={4} align="start" collisionPadding={16}>
              {hidden ? (
                <Dropdown.Item className={menuItem} onSelect={() => void setBoardHidden(id, false)} data-testid="board-unhide">
                  <Eye className="size-4" aria-hidden /> {t('boards.unhide')}
                </Dropdown.Item>
              ) : (
                <Dropdown.Item className={menuItem} onSelect={() => void setBoardFavorite(id, !favorite)} data-testid="board-fav-item">
                  <Star className="size-4" fill={favorite ? 'currentColor' : 'none'} aria-hidden /> {favorite ? t('boards.fav.remove') : t('boards.fav.add')}
                </Dropdown.Item>
              )}
              {place === 'fav' ? (
                <>
                  <Dropdown.Item className={menuItem} disabled={favEdge[0]} onSelect={() => favStep(-1)} data-testid="board-fav-up">
                    <ArrowUp className="size-4" aria-hidden /> {t('shell.moveUp')}
                  </Dropdown.Item>
                  <Dropdown.Item className={menuItem} disabled={favEdge[1]} onSelect={() => favStep(1)} data-testid="board-fav-down">
                    <ArrowDown className="size-4" aria-hidden /> {t('shell.moveDown')}
                  </Dropdown.Item>
                </>
              ) : null}
              <Dropdown.Separator className={menuSeparator} />
              {entry ? (
                <Dropdown.Item className={menuItem} onSelect={() => useBoardsUi.getState().openSettings({ boardId: id, workspaceId, tab: entry })}>
                  <Settings className="size-4" aria-hidden /> {t('boards.settings')}
                </Dropdown.Item>
              ) : null}
              {manage ? (
                <Dropdown.Item className={menuItem} onSelect={() => useBoardsUi.getState().openSettings({ boardId: id, workspaceId, tab: 'access' })}>
                  <Shield className="size-4" aria-hidden /> {t('boards.access')}
                </Dropdown.Item>
              ) : null}
              {manage ? <MoveToCategory id={id} workspaceId={workspaceId} /> : null}
              <Dropdown.Item className={menuItem} onSelect={() => copyText(boardLink(id), t('boards.linkCopied'))}>
                <Link2 className="size-4" aria-hidden /> {t('boards.copyLink')}
              </Dropdown.Item>
              {manage && formsOn ? (
                <Dropdown.Item className={menuItem} onSelect={() => setForms(true)}>
                  <FileText className="size-4" aria-hidden /> {t('forms.title')}
                </Dropdown.Item>
              ) : null}
              {!hidden || manage ? <Dropdown.Separator className={menuSeparator} /> : null}
              {!hidden ? (
                <Dropdown.Item className={menuItem} onSelect={() => void setBoardHidden(id, true)} data-testid="board-hide">
                  <EyeOff className="size-4" aria-hidden /> {t('boards.hide')}
                </Dropdown.Item>
              ) : null}
              {manage ? (
                <Dropdown.Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void archive()}>
                  <Archive className="size-4" aria-hidden /> {t('boards.archive')}
                </Dropdown.Item>
              ) : null}
            </Dropdown.Content>
          </Dropdown.Portal>
        </Dropdown.Root>
      </div>
    </>
  );
});

/** «В категорию ›» of a board's menu (MANAGE_BOARD): the end of the chosen container. */
function MoveToCategory({ id, workspaceId }: { id: string; workspaceId: string }): ReactNode {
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
    <Dropdown.Sub>
      <Dropdown.SubTrigger className={cx(menuItem, 'data-[state=open]:not-data-[highlighted]:bg-hover')} data-testid="board-move-category">
        <FolderInput className="size-4" aria-hidden /> <span className="flex-1">{t('boards.cat.moveTo')}</span> <ChevronRight className="size-4" aria-hidden />
      </Dropdown.SubTrigger>
      <Dropdown.Portal>
        <Dropdown.SubContent className={cx(menuBox, 'w-56')} sideOffset={4} collisionPadding={16}>
          {options.map((x) => {
            const [cid = '', label = ''] = x.split('\u0000');
            return (
              <Dropdown.Item key={cid || 'none'} className={menuItem} disabled={cid === current} onSelect={() => move(cid)}>
                {label}
              </Dropdown.Item>
            );
          })}
        </Dropdown.SubContent>
      </Dropdown.Portal>
    </Dropdown.Sub>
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
  return (
    <div data-testid="boards-archive">
      <GroupHeader
        label={t('boards.archiveSection')}
        collapsed={!open}
        count={list.length}
        countAlways
        onToggle={() => setOpen((v) => !v)}
        testId="boards-archive-section"
        toggleTestId="boards-archive-toggle"
      />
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
