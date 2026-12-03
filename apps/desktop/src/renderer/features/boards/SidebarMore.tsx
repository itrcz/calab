import * as Popover from '../../components/radix/popover';
import { Bookmark, Check, ChevronRight, Ellipsis, Eye, Inbox, SlidersHorizontal } from 'lucide-react';
import { useState, type ComponentType, type ReactNode } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { Button, Modal, Switch, cx } from '../../components/ui';
import { t } from '../../i18n';
import { openBoard, placeBoards, setSidebarHidden } from '../../services/boards';
import { useBoards, workspaceBoards, workspaceCategories, workspaceFavFolders } from '../../stores/boards';
import { openSavedSearch } from '../../services/taskSearch';
import { MY_TASKS, useBoardsUi } from '../../stores/boardsUi';
import { useSession } from '../../stores/session';
import { useTaskSearch } from '../../stores/taskSearch';
import { ROW_HOVER } from '../shell/ColumnHeader';
import { menuItem, menuSeparator, popoverBox } from '../shell/menu';
import { BOARD_ROW } from './sidebarRow';

/**
 * Items of the boards column a person may move into «Ещё» (ADR-0180): «Мои задачи», each saved
 * search and the sections. The keys are stored in UserSettings.board_sidebar_hidden (the same on
 * every device and in every workspace; a saved search id is unique anyway).
 */
export const SB = { myTasks: 'my_tasks', favorites: 'favorites', boards: 'boards', hidden: 'hidden', archive: 'archive' } as const;
export const searchKey = (id: string): string => `search:${id}`;
export const catKey = (id: string): string => `cat:${id}`;
export const folderSbKey = (id: string): string => `folder:${id}`;

const NONE: readonly string[] = [];

/** Whether the item is in «Ещё». */
export function useSbHidden(key: string): boolean {
  return useSession((s) => !!s.me?.settings?.boardSidebarHidden.includes(key));
}

/** All keys in «Ещё» (a stable array between changes). */
export function useSbHiddenKeys(): readonly string[] {
  return useSession(useShallow((s) => s.me?.settings?.boardSidebarHidden ?? NONE));
}

type Kit = {
  Item: ComponentType<{ className?: string; onSelect?: (e: Event) => void; disabled?: boolean; children?: ReactNode }>;
  Sub: ComponentType<{ children?: ReactNode }>;
  SubTrigger: ComponentType<{ className?: string; children?: ReactNode }>;
  SubContent: ComponentType<{ className?: string; sideOffset?: number; collisionPadding?: number; children?: ReactNode }>;
  Portal: ComponentType<{ children?: ReactNode }>;
};

/** «Показывать ›  Всегда / Не показывать» of an item's ⋯ and context menu (one look for every item). */
export function ShowSub({ kit: { Item, Sub, SubTrigger, SubContent, Portal }, itemKey }: { kit: Kit; itemKey: string }): ReactNode {
  const hidden = useSbHidden(itemKey);
  return (
    <Sub>
      <SubTrigger className={cx(menuItem, 'data-[state=open]:not-data-[highlighted]:bg-hover')}>
        <Eye className="size-4" aria-hidden /> <span className="flex-1">{t('boards.show.label')}</span> <ChevronRight className="size-4" aria-hidden />
      </SubTrigger>
      <Portal>
        <SubContent className={cx('mat-popover anim-in z-[var(--z-modal-popover)] min-w-44 rounded-[var(--radius-card)] p-1')} sideOffset={4} collisionPadding={16}>
          <Item className={menuItem} onSelect={() => void setSidebarHidden(itemKey, false)}>
            <span className="flex-1">{t('boards.show.always')}</span> {hidden ? null : <Check className="size-4" aria-hidden />}
          </Item>
          <Item className={menuItem} onSelect={() => void setSidebarHidden(itemKey, true)}>
            <span className="flex-1">{t('boards.show.never')}</span> {hidden ? <Check className="size-4" aria-hidden /> : null}
          </Item>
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

/** The column's items that can go into «Ещё», in the column's order, with their names. */
function useItems(workspaceId: string): Array<{ key: string; label: string; search?: string }> {
  const searches = useTaskSearch(useShallow((s) => (s.saved[workspaceId] ?? []).map((x) => `${x.id}\u0000${x.name}`)));
  const cats = useBoards(useShallow((s) => workspaceCategories(s.categories, workspaceId).map((c) => `${c.id}\u0000${c.name}`)));
  const folders = useBoards(
    useShallow((s) =>
      // Only my folders among the groups: a folder of «Избранное» goes with its section.
      workspaceFavFolders(s.favFolders, workspaceId)
        .filter((f) => f.topLevel)
        .sort((a, b) => a.position - b.position)
        .map((f) => `${f.id}\u0000${f.name}`),
    ),
  );
  const uncategorized = useUncategorizedLabel(workspaceId);
  return [
    { key: SB.myTasks, label: t('boards.myTasks') },
    ...searches.map((x) => {
      const [id, name] = split(x);
      return { key: searchKey(id), label: name, search: id };
    }),
    { key: SB.favorites, label: t('boards.sec.favorites') },
    { key: SB.boards, label: uncategorized },
    ...cats.map((x) => {
      const [id, name] = split(x);
      return { key: catKey(id), label: name };
    }),
    ...folders.map((x) => {
      const [id, name] = split(x);
      return { key: folderSbKey(id), label: name };
    }),
    { key: SB.hidden, label: t('boards.sec.hidden') },
    { key: SB.archive, label: t('boards.archiveSection') },
  ];
}

/** The workspace whose «Настроить колонку» is open (from «Ещё» or any group header's menu). */
const useCustomize = create<{ ws: string | null }>(() => ({ ws: null }));
export const openCustomize = (ws: string | null): void => useCustomize.setState({ ws });

/**
 * «Ещё» at the bottom of the column's fixed part (ADR-0180), only while something is in it: a
 * popover lists the items moved there — a click opens «Мои задачи» or a saved search, and shows
 * a section again — and «Настроить колонку…».
 */
export function MoreRow({ workspaceId }: { workspaceId: string }): ReactNode {
  const keys = useSbHiddenKeys();
  const items = useItems(workspaceId).filter((x) => keys.includes(x.key));
  const [open, setOpen] = useState(false);
  const customize = useCustomize((s) => s.ws === workspaceId);
  const pick = (x: { key: string; search?: string }): void => {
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
              className={cx('flex w-full items-center gap-2 rounded-[var(--radius-card)] text-left text-list text-muted hover:text-fg data-[state=open]:bg-active data-[state=open]:text-fg mobile:gap-3 mobile:rounded-none', BOARD_ROW, ROW_HOVER)}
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

/** «Настроить колонку» (ADR-0180): a switch per item (on = shown in the column, off = in «Ещё») and «Показать всё». */
export function CustomizeDialog({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }): ReactNode {
  const keys = useSbHiddenKeys();
  const items = useItems(workspaceId);
  const placed = useBoards((s) => workspaceBoards(s.boards, workspaceId).some((b) => !!b.placement));
  return (
    <Modal
      open
      onClose={onClose}
      title={t('boards.customizeTitle')}
      description={t('boards.customizeHint')}
      footer={
        <>
          <Button variant="secondary" disabled={!keys.length} onClick={() => void setSidebarHidden('', false, [])} data-testid="boards-customize-reset">
            {t('boards.customizeReset')}
          </Button>
          <Button onClick={onClose}>{t('common.close')}</Button>
        </>
      }
    >
      <div className="flex flex-col" data-testid="boards-customize-dialog">
        {items.map((x) => (
          <Switch key={x.key} label={x.label} checked={!keys.includes(x.key)} onChange={(on) => void setSidebarHidden(x.key, !on)} />
        ))}
        {/* ADR-0180: my placements over the shared layout go; my folders stay (empty). */}
        <div className="mt-3 flex flex-col items-start gap-1 border-t border-line pt-3">
          <Button variant="secondary" disabled={!placed} onClick={() => void placeBoards(workspaceId, [], { reset: true })} data-testid="boards-customize-shared">
            {t('boards.customizeShared')}
          </Button>
          <p className="text-caption text-muted">{t('boards.customizeSharedHint')}</p>
        </div>
      </div>
    </Modal>
  );
}
