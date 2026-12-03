import * as ContextMenu from '../../components/radix/context-menu';
import * as Dropdown from '../../components/radix/dropdown-menu';
import { Bookmark, Ellipsis, Pencil, Trash2 } from 'lucide-react';
import { memo, useEffect, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { confirmAction, promptAction } from '../../components/Confirm';
import { cx } from '../../components/ui';
import { useLongPress } from '../../lib/longPress';
import { useMobile } from '../../lib/mobile';
import { t } from '../../i18n';
import { loadSavedSearches, openSavedSearch, removeSavedSearch, updateSavedSearch } from '../../services/taskSearch';
import { MY_TASKS, useBoardsUi } from '../../stores/boardsUi';
import { useTaskSearch } from '../../stores/taskSearch';
import { ROW_HOVER } from '../shell/ColumnHeader';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';
import { ShowSub, searchKey, useSbHiddenKeys } from './SidebarMore';
import { ACT, BOARD_ROW, ROW_MORE } from './sidebarRow';

/**
 * Saved task searches in the boards column, right under «Мои задачи» (ADR-0139): one row each,
 * a click opens the results page with its conditions; «…» and right click rename / delete / move
 * it into «Ещё» (ADR-0180). Nothing is shown while there are none (or all are in «Ещё»).
 */
export function SavedSearchRows({ workspaceId }: { workspaceId: string }): ReactNode {
  useEffect(() => loadSavedSearches(workspaceId), [workspaceId]);
  const all = useTaskSearch(useShallow((s) => (s.saved[workspaceId] ?? NONE).map((x) => x.id)));
  const hidden = useSbHiddenKeys();
  const ids = all.filter((id) => !hidden.includes(searchKey(id)));
  if (!ids.length) return null;
  return (
    <div className="flex flex-col gap-px pt-px" data-testid="saved-searches">
      {ids.map((id) => (
        <SavedRow key={id} id={id} workspaceId={workspaceId} />
      ))}
    </div>
  );
}

const NONE: never[] = [];

const SavedRow = memo(function SavedRow({ id, workspaceId }: { id: string; workspaceId: string }): ReactNode {
  const name = useTaskSearch((s) => s.saved[workspaceId]?.find((x) => x.id === id)?.name ?? '');
  const chosen = useTaskSearch((s) => s.activeSaved[workspaceId] === id);
  const onMine = useBoardsUi((s) => s.boardOf[workspaceId] === MY_TASKS);
  const active = chosen && onMine;
  const open = (): void => {
    const s = useTaskSearch.getState().saved[workspaceId]?.find((x) => x.id === id);
    if (s) openSavedSearch(workspaceId, s);
  };
  const rename = async (): Promise<void> => {
    const v = await promptAction(t('ts.rename'), '', t('ts.rename'), { label: t('ts.saveName'), placeholder: name, maxLength: 60 }, 'primary');
    if (v) void updateSavedSearch(workspaceId, id, { name: v });
  };
  const remove = async (): Promise<void> => {
    if (await confirmAction(t('ts.deleteConfirm', { name }), t('ts.deleteText'), t('ts.delete'))) void removeSavedSearch(workspaceId, id);
  };
  const mobile = useMobile();
  const [menu, setMenu] = useState(false);
  const longPress = useLongPress(mobile, () => setMenu(true));
  const items = (kit: typeof Dropdown | typeof ContextMenu): ReactNode => (
    <>
      <kit.Item className={menuItem} onSelect={() => void rename()}>
        <Pencil className="size-4" aria-hidden /> {t('ts.rename')}
      </kit.Item>
      <ShowSub kit={kit} itemKey={searchKey(id)} />
      <kit.Separator className={menuSeparator} />
      <kit.Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void remove()}>
        <Trash2 className="size-4" aria-hidden /> {t('ts.delete')}
      </kit.Item>
    </>
  );
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild disabled={mobile}>
        <div {...longPress} className={cx('group/board relative flex items-center rounded-[var(--radius-card)] mobile:rounded-none', BOARD_ROW, active ? 'bg-active' : ROW_HOVER)} data-testid="saved-search">
          <button
            type="button"
            onClick={open}
            aria-current={active ? 'page' : undefined}
            className={cx('flex h-full min-w-0 flex-1 items-center gap-2 text-left text-list mobile:gap-3', active ? 'font-medium text-fg' : 'text-muted group-hover/board:text-fg')}
          >
            <span className="grid shrink-0 place-items-center mobile:size-10 mobile:rounded-full mobile:bg-[var(--color-fill)]">
              <Bookmark className="size-[18px] shrink-0 mobile:size-5" aria-hidden />
            </span>
            <span className="min-w-0 flex-1 truncate">{name}</span>
          </button>
          <Dropdown.Root modal={false} open={menu} onOpenChange={setMenu}>
            <Dropdown.Trigger asChild>
              <button type="button" aria-label={t('ts.savedTitle')} className={cx(ROW_MORE, ACT)} data-testid="saved-search-menu">
                <Ellipsis className="size-4" aria-hidden />
              </button>
            </Dropdown.Trigger>
            <Dropdown.Portal>
              <Dropdown.Content className={cx(menuBox, 'min-w-48')} sideOffset={4} align="start" collisionPadding={16}>
                {items(Dropdown)}
              </Dropdown.Content>
            </Dropdown.Portal>
          </Dropdown.Root>
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={cx(menuBox, 'min-w-48')} data-testid="saved-search-context">
          {items(ContextMenu)}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
});
