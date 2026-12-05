import * as Popover from '../../components/radix/popover';
import { DndContext, MouseSensor, TouchSensor, closestCenter, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { Bookmark, Check, ChevronRight, Ellipsis, Eye, GripVertical, Inbox, SlidersHorizontal } from 'lucide-react';
import { memo, useCallback, useState, type ComponentType, type KeyboardEvent, type ReactNode } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { Button, Modal, Select, cx } from '../../components/ui';
import { t } from '../../i18n';
import { groupCounts, groupKeys } from '../../lib/boards/categories';
import { applyOrder, clearOrder, isShown, moveKey, saveOrder, showMode, stepKey, type ShowMode } from '../../lib/boards/sidebarPrefs';
import { openBoard, placeBoards, setSidebarHidden, setSidebarMode, setSidebarPrefs } from '../../services/boards';
import { unreadCount, useBoards, workspaceBoards, workspaceCategories, workspaceFavFolders } from '../../stores/boards';
import { openSavedSearch } from '../../services/taskSearch';
import { MY_TASKS, useBoardsUi } from '../../stores/boardsUi';
import { useSession } from '../../stores/session';
import { useTaskSearch } from '../../stores/taskSearch';
import { ROW_HOVER } from '../shell/ColumnHeader';
import { menuItem, menuSeparator, popoverBox } from '../shell/menu';
import { BOARD_ROW } from './sidebarRow';

/**
 * Items of the boards column a person may arrange (ADR-0180): «Мои задачи», each saved search and
 * the groups. «Не показывать» keys are stored in UserSettings.board_sidebar_hidden, «Когда есть
 * счётчик» in board_sidebar_counted (the same on every device and in every workspace; a saved
 * search / category / folder id is unique anyway), my order in board_sidebar_order
 * (lib/boards/sidebarPrefs).
 */
export const SB = { myTasks: 'my_tasks', favorites: 'favorites', projects: 'projects', boards: 'boards', hidden: 'hidden', archive: 'archive' } as const;
export const searchKey = (id: string): string => `search:${id}`;
export const catKey = (id: string): string => `cat:${id}`;
export const folderSbKey = (id: string): string => `folder:${id}`;

/** Items that have a count of mine (my unread tasks, my open tasks on a group's boards): «Когда есть счётчик» is offered. */
export const hasCount = (key: string): boolean => key === SB.myTasks || key === SB.favorites || key === SB.boards || key.startsWith('cat:') || key.startsWith('folder:');

const NONE: readonly string[] = [];

/** Whether the item is set to «Не показывать». */
export function useSbHidden(key: string): boolean {
  return useSession((s) => !!s.me?.settings?.boardSidebarHidden.includes(key));
}

/** All «Не показывать» keys (a stable array between changes). */
export function useSbHiddenKeys(): readonly string[] {
  return useSession(useShallow((s) => s.me?.settings?.boardSidebarHidden ?? NONE));
}

/** All «Когда есть счётчик» keys. */
export function useSbCountedKeys(): readonly string[] {
  return useSession(useShallow((s) => s.me?.settings?.boardSidebarCounted ?? NONE));
}

/** My order of the column's items (every workspace). */
export function useSbOrder(): readonly string[] {
  return useSession(useShallow((s) => s.me?.settings?.boardSidebarOrder ?? NONE));
}

/** How an item shows. */
export function useSbMode(key: string): ShowMode {
  return useSession((s) => showMode(key, s.me?.settings?.boardSidebarHidden ?? NONE, s.me?.settings?.boardSidebarCounted ?? NONE));
}

type Kit = {
  Item: ComponentType<{ className?: string; onSelect?: (e: Event) => void; disabled?: boolean; children?: ReactNode }>;
  Sub: ComponentType<{ children?: ReactNode }>;
  SubTrigger: ComponentType<{ className?: string; children?: ReactNode }>;
  SubContent: ComponentType<{ className?: string; sideOffset?: number; collisionPadding?: number; children?: ReactNode }>;
  Portal: ComponentType<{ children?: ReactNode }>;
};

const MODES: readonly ShowMode[] = ['always', 'count', 'never'];
const modeLabel = (m: ShowMode): string => (m === 'always' ? t('boards.show.always') : m === 'count' ? t('boards.show.counted') : t('boards.show.never'));

/** «Показывать ›  Всегда / Когда есть счётчик / Не показывать» of an item's ⋯ and context menu (one look for every item). */
export function ShowSub({ kit: { Item, Sub, SubTrigger, SubContent, Portal }, itemKey }: { kit: Kit; itemKey: string }): ReactNode {
  const mode = useSbMode(itemKey);
  return (
    <Sub>
      <SubTrigger className={cx(menuItem, 'data-[state=open]:not-data-[highlighted]:bg-hover')} data-testid="sb-show">
        <Eye className="size-4" aria-hidden /> <span className="flex-1">{t('boards.show.label')}</span> <ChevronRight className="size-4" aria-hidden />
      </SubTrigger>
      <Portal>
        <SubContent className={cx('mat-popover anim-in z-[var(--z-modal-popover)] min-w-44 rounded-[var(--radius-card)] p-1')} sideOffset={4} collisionPadding={16}>
          {MODES.filter((m) => m !== 'count' || hasCount(itemKey)).map((m) => (
            <Item key={m} className={menuItem} onSelect={() => void setSidebarMode(itemKey, m)} data-testid={`sb-show-${m}`}>
              <span className="flex-1">{modeLabel(m)}</span> {mode === m ? <Check className="size-4" aria-hidden /> : null}
            </Item>
          ))}
        </SubContent>
      </Portal>
    </Sub>
  );
}

const split = (x: string): [string, string] => {
  const [id = '', name = ''] = x.split('\u0000');
  return [id, name];
};

/** The label of the boards without a category: «Доски» while there are no categories, else «Без категории» (a peer of them). */
export function useUncategorizedLabel(workspaceId: string): string {
  const any = useBoards((s) => workspaceCategories(s.categories, workspaceId).length > 0);
  return any ? t('boards.uncategorized') : t('boards.boards');
}

type SbItem = { key: string; label: string; search?: string };

/**
 * The column's items in my order (ADR-0180), by zone: `top` — «Мои задачи» and the saved searches;
 * `groups` — «Избранное», the boards without a category, the categories, my top-level folders;
 * `bins` — «Скрытые» and «Архив», always last.
 */
function useZones(workspaceId: string): { top: SbItem[]; groups: SbItem[]; bins: SbItem[] } {
  const order = useSbOrder();
  const searches = useTaskSearch(useShallow((s) => (s.saved[workspaceId] ?? []).map((x) => `${x.id}\u0000${x.name}`)));
  const cats = useBoards(useShallow((s) => workspaceCategories(s.categories, workspaceId).map((c) => `${c.id}\u0000${c.name}`)));
  const groups = useBoards(useShallow((s) => groupKeys(workspaceCategories(s.categories, workspaceId), workspaceFavFolders(s.favFolders, workspaceId))));
  const folders = useBoards(
    useShallow((s) =>
      workspaceFavFolders(s.favFolders, workspaceId)
        .filter((f) => f.topLevel)
        .map((f) => `${f.id}\u0000${f.name}`),
    ),
  );
  const uncategorized = useUncategorizedLabel(workspaceId);
  const names = new Map<string, SbItem>([
    [SB.myTasks, { key: SB.myTasks, label: t('boards.myTasks') }],
    [SB.favorites, { key: SB.favorites, label: t('boards.sec.favorites') }],
    [SB.projects, { key: SB.projects, label: t('boards.sec.projects') }],
    [SB.boards, { key: SB.boards, label: uncategorized }],
  ]);
  for (const x of searches) {
    const [id, name] = split(x);
    names.set(searchKey(id), { key: searchKey(id), label: name, search: id });
  }
  for (const x of cats) {
    const [id, name] = split(x);
    names.set(catKey(id), { key: catKey(id), label: name });
  }
  for (const x of folders) {
    const [id, name] = split(x);
    names.set(folderSbKey(id), { key: folderSbKey(id), label: name });
  }
  const pick = (keys: readonly string[]): SbItem[] => keys.flatMap((k) => names.get(k) ?? []);
  const topKeys = [SB.myTasks, ...searches.map((x) => searchKey(split(x)[0]))];
  return {
    top: pick(applyOrder(topKeys, order, workspaceId)),
    groups: pick(applyOrder(groups, order, workspaceId)),
    bins: [
      { key: SB.hidden, label: t('boards.sec.hidden') },
      { key: SB.archive, label: t('boards.archiveSection') },
    ],
  };
}

/**
 * The keys out of sight now (ADR-0180): «Не показывать», and «Когда есть счётчик» with nothing to
 * count — «Ещё» lists them, so nothing is ever unreachable.
 */
function useOffKeys(workspaceId: string): readonly string[] {
  const hidden = useSbHiddenKeys();
  const counted = useSbCountedKeys();
  const zero = useBoards(
    useShallow((s) => {
      if (!counted.length) return NONE;
      const counts = groupCounts(workspaceBoards(s.boards, workspaceId), workspaceCategories(s.categories, workspaceId), workspaceFavFolders(s.favFolders, workspaceId));
      counts.set(SB.myTasks, unreadCount(s, workspaceId));
      return counted.filter((k) => !hidden.includes(k) && !isShown('count', counts.get(k) ?? 0));
    }),
  );
  return zero.length ? [...hidden, ...zero] : hidden;
}

/** The top items as the column shows them (ADR-0180): in my order, without the ones out of sight. */
export function useTopKeys(workspaceId: string): string[] {
  const order = useSbOrder();
  const off = useOffKeys(workspaceId);
  const searches = useTaskSearch(useShallow((s) => (s.saved[workspaceId] ?? []).map((x) => searchKey(x.id))));
  return applyOrder([SB.myTasks, ...searches], order, workspaceId).filter((k) => !off.includes(k));
}

/** The workspace whose «Настроить колонку» is open (from «Ещё» or any group header's menu). */
const useCustomize = create<{ ws: string | null }>(() => ({ ws: null }));
export const openCustomize = (ws: string | null): void => useCustomize.setState({ ws });

/**
 * «Ещё» at the bottom of the column's top block (ADR-0180) — after «Мои задачи» and the saved
 * searches, before the groups — only while something is out of sight: a popover lists those items
 * — a click opens «Мои задачи» or a saved search, and shows a group again — and «Настроить
 * колонку…».
 */
export function MoreRow({ workspaceId }: { workspaceId: string }): ReactNode {
  const off = useOffKeys(workspaceId);
  const zones = useZones(workspaceId);
  const items = [...zones.top, ...zones.groups, ...zones.bins].filter((x) => off.includes(x.key));
  const [open, setOpen] = useState(false);
  const customize = useCustomize((s) => s.ws === workspaceId);
  const pick = (x: SbItem): void => {
    setOpen(false);
    if (x.key === SB.myTasks) {
      openBoard(workspaceId, MY_TASKS);
      useBoardsUi.getState().openTask(null);
    } else if (x.search) {
      const s = useTaskSearch.getState().saved[workspaceId]?.find((v) => v.id === x.search);
      if (s) openSavedSearch(workspaceId, s);
    } else void setSidebarHidden(x.key, false);
  };
  return (
    <>
      {customize ? <CustomizeDialog workspaceId={workspaceId} onClose={() => openCustomize(null)} /> : null}
      {items.length ? (
        <Popover.Root open={open} onOpenChange={setOpen}>
          <Popover.Trigger asChild>
            <button
              type="button"
              className={cx('flex w-full items-center gap-2 rounded-[var(--radius-card)] text-left text-list text-muted hover:text-fg data-[state=open]:bg-active data-[state=open]:text-fg mobile:gap-3 mobile:rounded-none', BOARD_ROW, ROW_HOVER, 'focus-visible:bg-row-hover')}
              data-testid="boards-more"
            >
              <span className="grid shrink-0 place-items-center mobile:size-10 mobile:rounded-full mobile:bg-[var(--color-fill)]">
                <Ellipsis className="size-[18px] shrink-0 mobile:size-5" aria-hidden />
              </span>
              <span className="min-w-0 flex-1 truncate">{t('boards.more')}</span>
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content className={cx(popoverBox, 'min-w-56 p-1')} side="bottom" align="start" sideOffset={4} collisionPadding={16} data-testid="boards-more-popover">
              {items.map((x) => (
                <button key={x.key} type="button" className={cx(menuItem, 'w-full hover:bg-hover')} onClick={() => pick(x)} data-testid="boards-more-item">
                  {x.key === SB.myTasks ? <Inbox className="size-4" aria-hidden /> : x.search ? <Bookmark className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
                  <span className="min-w-0 flex-1 truncate text-left">{x.search || x.key === SB.myTasks ? x.label : t('boards.show.section', { name: x.label })}</span>
                </button>
              ))}
              <div className={menuSeparator} />
              <button
                type="button"
                className={cx(menuItem, 'w-full hover:bg-hover')}
                onClick={() => {
                  setOpen(false);
                  openCustomize(workspaceId);
                }}
                data-testid="boards-customize"
              >
                <SlidersHorizontal className="size-4" aria-hidden /> {t('boards.customize')}
              </button>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      ) : null}
    </>
  );
}

/** Saves a reordered zone (my order of this workspace, both zones written: one PATCH /api/me). */
function saveZones(workspaceId: string, top: readonly string[], groups: readonly string[]): void {
  const order = useSession.getState().me?.settings?.boardSidebarOrder ?? [];
  void setSidebarPrefs({ order: saveOrder(order, workspaceId, [top, groups]) });
}

/**
 * One step of a group in my order (ADR-0180: «Выше / Ниже» of a group header outside «Изменить
 * общий порядок»), within the groups as they stand now; false at the edge.
 */
export function stepGroup(workspaceId: string, key: string, dir: -1 | 1): boolean {
  const s = useBoards.getState();
  const order = useSession.getState().me?.settings?.boardSidebarOrder ?? [];
  const groups = applyOrder(groupKeys(workspaceCategories(s.categories, workspaceId), workspaceFavFolders(s.favFolders, workspaceId)), order, workspaceId);
  const next = stepKey(groups, key, dir);
  if (!next) return false;
  const searches = (useTaskSearch.getState().saved[workspaceId] ?? []).map((x) => searchKey(x.id));
  saveZones(workspaceId, applyOrder([SB.myTasks, ...searches], order, workspaceId), next);
  return true;
}

/**
 * «Настроить колонку» (ADR-0180): every item with its «Показывать» select — «Всегда», «Когда есть
 * счётчик» (items with a count of mine), «Не показывать» — the top items and the groups in my order,
 * moved by their handle (mouse or touch drag, ↑ / ↓ on the focused handle), «Скрытые» and «Архив»
 * last. «Показать всё» brings every item back; «Сбросить к общему виду» drops my placements and my
 * order (the shared one back).
 */
export function CustomizeDialog({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }): ReactNode {
  const hidden = useSbHiddenKeys();
  const counted = useSbCountedKeys();
  const order = useSbOrder();
  const zones = useZones(workspaceId);
  const placed = useBoards((s) => workspaceBoards(s.boards, workspaceId).some((b) => !!b.placement));
  const ordered = clearOrder(order, workspaceId).length !== order.length;
  const top = zones.top.map((x) => x.key);
  const groups = zones.groups.map((x) => x.key);
  const reorder = (zone: 'top' | 'groups', next: string[]): void => saveZones(workspaceId, zone === 'top' ? next : top, zone === 'groups' ? next : groups);
  return (
    <Modal
      open
      onClose={onClose}
      title={t('boards.customizeTitle')}
      description={t('boards.customizeHint')}
      footer={
        <>
          <Button variant="secondary" disabled={!hidden.length && !counted.length} onClick={() => void setSidebarPrefs({ hidden: [], counted: [] })} data-testid="boards-customize-reset">
            {t('boards.customizeReset')}
          </Button>
          <Button onClick={onClose}>{t('common.close')}</Button>
        </>
      }
    >
      <div className="flex flex-col" data-testid="boards-customize-dialog">
        <Zone title={t('boards.customizeTop')} items={zones.top} zone="top" onReorder={reorder} />
        <Zone title={t('boards.customizeGroups')} items={zones.groups} zone="groups" onReorder={reorder} />
        <div className="flex flex-col pt-1">
          {zones.bins.map((x) => (
            <ItemRow key={x.key} item={x} />
          ))}
        </div>
        {/* ADR-0180: my placements and my order over the shared layout go; my folders stay (empty). */}
        <div className="mt-3 flex flex-col items-start gap-1 border-t border-line pt-3">
          <Button
            variant="secondary"
            disabled={!placed && !ordered}
            onClick={() => {
              if (placed) void placeBoards(workspaceId, [], { reset: true });
              if (ordered) void setSidebarPrefs({ order: clearOrder(order, workspaceId) });
            }}
            data-testid="boards-customize-shared"
          >
            {t('boards.customizeShared')}
          </Button>
          <p className="text-caption text-muted">{t('boards.customizeSharedHint')}</p>
        </div>
      </div>
    </Modal>
  );
}

/** A reorderable zone of the dialog: a drop on another row puts the dragged one in its place. */
function Zone({ title, items, zone, onReorder }: { title: string; items: SbItem[]; zone: 'top' | 'groups'; onReorder: (zone: 'top' | 'groups', next: string[]) => void }): ReactNode {
  // Mouse: a small move starts a drag; touch: the handle only (touch-action none), a short hold.
  const sensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 4 } }), useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 8 } }));
  const keys = items.map((x) => x.key);
  const onEnd = (e: DragEndEvent): void => {
    const from = String(e.active.id);
    const to = e.over ? String(e.over.id) : '';
    if (!to || from === to) return;
    onReorder(zone, moveKey(keys, from, keys.indexOf(to)));
  };
  const step = (key: string, dir: -1 | 1): void => {
    const next = stepKey(keys, key, dir);
    if (next) onReorder(zone, next);
  };
  if (!items.length) return null;
  return (
    <section className="flex flex-col pb-2" data-testid={`boards-customize-${zone}`}>
      <h3 className="px-1 pb-1 pt-1 text-caption font-medium text-muted">{title}</h3>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onEnd}>
        {items.map((x) => (
          <ItemRow key={x.key} item={x} drag onStep={step} />
        ))}
      </DndContext>
    </section>
  );
}

/** A row of the dialog: the handle (reorderable zones), the name, the «Показывать» select. */
const ItemRow = memo(function ItemRow({ item, drag = false, onStep }: { item: SbItem; drag?: boolean; onStep?: (key: string, dir: -1 | 1) => void }): ReactNode {
  const mode = useSbMode(item.key);
  const { setNodeRef: setDragRef, setActivatorNodeRef, listeners, transform, isDragging } = useDraggable({ id: item.key, disabled: !drag });
  const { setNodeRef: setDropRef, isOver } = useDroppable({ id: item.key, disabled: !drag });
  const setRef = useCallback(
    (el: HTMLElement | null) => {
      setDragRef(el);
      setDropRef(el);
    },
    [setDragRef, setDropRef],
  );
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    onStep?.(item.key, e.key === 'ArrowUp' ? -1 : 1);
  };
  return (
    <div
      ref={setRef}
      className={cx('relative flex min-h-10 items-center gap-2 rounded-[var(--radius-control)] py-1 pr-1 mobile:min-h-12', isDragging && 'z-10 bg-hover shadow-md', isOver && !isDragging && 'bg-hover/60')}
      style={transform ? { transform: `translate3d(0, ${Math.round(transform.y)}px, 0)` } : undefined}
      data-testid="boards-customize-row"
      data-key={item.key}
    >
      {drag ? (
        <button
          ref={setActivatorNodeRef}
          type="button"
          {...listeners}
          onKeyDown={onKey}
          aria-label={t('boards.customizeMove', { name: item.label })}
          title={t('boards.customizeMove', { name: item.label })}
          className="grid size-7 shrink-0 cursor-grab touch-none place-items-center rounded-[var(--radius-icon)] text-muted hover:bg-hover hover:text-fg active:cursor-grabbing mobile:size-11"
          data-testid="boards-customize-handle"
        >
          <GripVertical className="size-4" aria-hidden />
        </button>
      ) : (
        <span className="size-7 shrink-0 mobile:size-11" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate text-body text-fg">{item.label}</span>
      <Select
        aria-label={t('boards.customizeShow', { name: item.label })}
        value={mode}
        onChange={(e) => void setSidebarMode(item.key, e.target.value as ShowMode)}
        className="w-48 shrink-0 mobile:w-44"
        data-testid="boards-customize-mode"
      >
        {MODES.filter((m) => m !== 'count' || hasCount(item.key)).map((m) => (
          <option key={m} value={m}>
            {modeLabel(m)}
          </option>
        ))}
      </Select>
    </div>
  );
});
