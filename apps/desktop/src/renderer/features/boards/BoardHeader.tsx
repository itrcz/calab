import { BoardForms } from './BoardForms';
import { ProjectIcon } from './ProjectIcon';
import { ProjectsDialog } from './ProjectsDialog';
import * as Dropdown from '../../components/radix/dropdown-menu';
import * as Popover from '../../components/radix/popover';
import { Archive, ArchiveRestore, ArrowDownUp, ArrowLeft, Check, ChevronDown, Columns3, Download, Ellipsis, FileText, FolderKanban, GanttChart, Layers, Link2, List, Plus, Settings, Shield, SlidersHorizontal, Trash2, UserRound } from 'lucide-react';
import { BoardFeature, TaskField, type BoardProject } from '@calaba/protocol';
import { useCallback, useState, type ReactNode } from 'react';
import { COMPLETION_CHOICES, completionLabel, type Completion } from '../../lib/boards/completion';
import { PROP_FEATURE, PROP_LABEL, ROW_PROPS, rowPropOn, rowPropsMask, toggleRowProp } from '../../lib/boards/rowProps';
import { CompletionSwitch } from './CompletionSwitch';
import { confirmAction } from '../../components/Confirm';
import { Button, Field, IconButton, Input, Modal, Switch, Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { featureOn, groupOn, sortOn } from '../../lib/boards/features';
import { filterKey, fromTaskFilter } from '../../lib/boards/filter';
import { applyView, boardLink, closeProjectScreen, copyText, deleteView, removeBoard, saveView } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { prefsOf, subtasksShown, useBoardsUi, type BoardPrefs, type GroupBy, type Nesting, type SortBy, type ViewKind } from '../../stores/boardsUi';
import { myUserId } from '../../stores/session';
import { menuBox, menuItem, menuLabel, menuSeparator } from '../shell/menu';
import { FilterButton } from './FilterBar';
import { BoardSearchField } from './TaskSearch';
import { useTaskSearch } from '../../stores/taskSearch';
import { exportCsv } from './exportCsv';
import { hasBit, settingsEntryTab, CREATE_TASKS, MANAGE_BOARD } from './model';
import { useDisabledFeatures, useFeatureOn, useMatchCtx, useViewKind } from './useBoardView';
import { useBoardScoped } from './useTaskPerms';
import { CreateButton } from '../../components/CreateButton';
import { Bar } from '../../components/Bar';
import { NavButton } from '../../components/PhoneHeader';
import { useMobile } from '../../lib/mobile';

const KINDS: ReadonlyArray<{ kind: ViewKind; label: 'boards.view.kanban' | 'boards.view.list' | 'boards.view.timeline' | 'boards.view.projects'; icon: typeof Columns3; key: string }> = [
  { kind: 'kanban', label: 'boards.view.kanban', icon: Columns3, key: '1' },
  { kind: 'list', label: 'boards.view.list', icon: List, key: '2' },
  { kind: 'timeline', label: 'boards.view.timeline', icon: GanttChart, key: '3' },
  // The projects page (ADR-0184 addendum 2026-12-06): a board view, not a task view — offered
  // only while the feature is on and the viewer is not task-scoped (ViewSwitch filters it out).
  { kind: 'projects', label: 'boards.view.projects', icon: FolderKanban, key: '4' },
];

/**
 * The board header (ADR-0042 §5): emoji and name, saved views, `Канбан | Список | Таймлайн`,
 * two header icons «Фильтр» (F) and «Отображение» (completion, grouping, sort, hidden columns),
 * «+ Задача» (C) and ⋯ (settings, access, link, CSV, archive). Applied filters are chips under
 * the header (FilterChips). The phone keeps the filter row (docs/08). With `project` set the
 * title area is the project's screen head instead (ADR-0184 §B): «назад к доске», the project's
 * glyph and name — its status, lead, dates and progress live in the strip under the header
 * (ProjectBar), and «+ Задача» starts in the project; saved views wait (a view would replace
 * the screen's fixed «Проект» condition).
 */
export function BoardHeader({ boardId, workspaceId, project }: { boardId: string; workspaceId: string; project?: BoardProject | undefined }): ReactNode {
  const name = useBoards((s) => s.boards[boardId]?.name ?? '');
  const emoji = useBoards((s) => s.boards[boardId]?.emoji ?? '');
  const perms = useBoards((s) => s.boards[boardId]?.permissions);
  const humansOnly = useBoards((s) => !!s.boards[boardId]?.humansOnly);
  const manage = hasBit(perms, MANAGE_BOARD);
  const mobile = useMobile();
  const searching = useTaskSearch((s) => !!s.boardText[boardId]?.trim());
  // Phone: the view choice and «Отображение» live in «…» (owner 07.10); the popover is anchored under the header.
  const [displayOpen, setDisplayOpen] = useState(false);
  // ADR-0184 addendum 2026-12-06: a visible «Проекты» entrance in the header — the page view,
  // one click, the same as the view switch's fourth segment (the dialog stays in ⋯). Not for a
  // scoped viewer or a board with the feature off.
  const projectsOn = useFeatureOn(boardId, BoardFeature.PROJECTS);
  const scopedHeader = useBoardScoped(boardId);
  const showProjects = projectsOn && !scopedHeader;
  const toProjects = (): void => useBoardsUi.getState().setPrefs(boardId, { kind: 'projects' });
  const create = (): void => useBoardsUi.getState().openCreate({ boardId, ...(project ? { projectId: project.id } : {}) });
  return (
    // @container: at the minimum window (960 → ~650 px for the board) the view switch drops its labels
    // (icons + tooltips) so the board name is not cut to «Раз…».
    <div className="@container relative shrink-0">
      {/* Phone: the standard PhoneHeader row — «‹» · emoji + title on the free width · «+» · «…», 44 px targets, 16 px gutter. */}
      <Bar plain={!mobile} className="gap-2 pl-4 pr-2" data-testid="board-header">
        {mobile ? <NavButton /> : null}
        {project ? (
          <span className="flex min-w-0 items-center gap-2 mobile:flex-1 mobile:pl-1.5">
            {!mobile ? (
              <Tip label={t('projects.back')}>
                <IconButton bar tip={false} label={t('projects.back')} onClick={() => closeProjectScreen(workspaceId, boardId)} data-testid="project-back">
                  <ArrowLeft className="size-[18px]" aria-hidden />
                </IconButton>
              </Tip>
            ) : null}
            <ProjectIcon status={project.status} size={18} />
            <h1 className="min-w-0 truncate text-headline font-semibold mobile:text-list mobile:leading-5" title={project.name}>
              {project.name}
            </h1>
            <span className="hidden shrink-0 text-caption text-muted lg:inline">· {name}</span>
          </span>
        ) : (
          <span className="flex min-w-0 items-center gap-2 mobile:flex-1 mobile:pl-1.5">
            <span className="shrink-0 text-headline leading-none" aria-hidden>
              {emoji || '📋'}
            </span>
            <h1 className="min-w-0 truncate text-headline font-semibold mobile:text-list mobile:leading-5" title={name}>
              {name}
            </h1>
            {humansOnly ? (
              <Tip label={t('boards.humans.tip')}>
                <span className="inline-flex h-6 shrink-0 items-center gap-1 rounded-[var(--radius-icon)] bg-fill px-1.5 text-caption text-muted" data-testid="board-humans-only">
                  <UserRound className="size-3.5" aria-hidden />
                  <span className="mobile:hidden">{t('boards.humans.badge')}</span>
                </span>
              </Tip>
            ) : null}
          </span>
        )}
        {mobile || project ? null : <ViewsMenu boardId={boardId} />}
        {mobile ? null : <span className="flex-1" />}
        {mobile ? null : (
          <>
            <BoardSearchField boardId={boardId} />
            <FilterButton boardId={boardId} workspaceId={workspaceId} bar lockedField={project ? TaskField.PROJECT : undefined} />
            {showProjects ? (
              <Tip label={t('projects.title')} shortcut="4">
                <IconButton bar label={t('projects.title')} className="data-[state=open]:bg-active" data-testid="board-projects-button" onClick={toProjects}>
                  <FolderKanban className="size-[18px]" aria-hidden />
                </IconButton>
              </Tip>
            ) : null}
            {/* While searching the board shows the search's list: the view's sort, display and kind wait. */}
            {searching ? null : (
              <>
                <SortMenu boardId={boardId} />
                <DisplayMenu boardId={boardId} />
                <ViewSwitch boardId={boardId} />
              </>
            )}
          </>
        )}
        {/* Phone: «…» then the accent «+» in the corner (the universal CreateButton); desktop: «+ Задача», then «…». */}
        {mobile && showProjects ? (
          <IconButton bar tip={false} label={t('projects.title')} className="data-[state=open]:bg-active" data-testid="board-projects-button" onClick={toProjects}>
            <FolderKanban className="size-[18px] mobile:size-5" aria-hidden />
          </IconButton>
        ) : null}
        {mobile ? <BoardMoreMenu boardId={boardId} workspaceId={workspaceId} manage={manage} onDisplay={() => setDisplayOpen(true)} /> : null}
        {hasBit(perms, CREATE_TASKS) ? (
          mobile ? (
            <CreateButton label={t('boards.newTask')} tip={false} onClick={create} data-testid="new-task" />
          ) : (
            <Tip label={t('boards.newTask')} shortcut="C">
              <Button size="md" aria-label={t('boards.newTask')} className="ml-1" onClick={create} data-testid="new-task">
                <Plus className="size-4" aria-hidden />
                <span>{t('boards.task')}</span>
              </Button>
            </Tip>
          )
        ) : null}
        {mobile ? null : <BoardMoreMenu boardId={boardId} workspaceId={workspaceId} manage={manage} />}
      </Bar>
      {mobile ? (
        <>
          <DisplayMenu boardId={boardId} open={displayOpen} onOpenChange={setDisplayOpen} />
          <div className="relative">
            <div className="flex h-12 min-w-0 items-center gap-1.5 overflow-x-auto pl-4 [scrollbar-width:none]" data-testid="filter-row">
              <BoardSearchField boardId={boardId} phone />
              <FilterButton boardId={boardId} workspaceId={workspaceId} />
              <span className="h-4 w-px shrink-0 bg-line" aria-hidden />
              <BoardCompletion boardId={boardId} />
              {/* A real end gap: WebKit drops the padding at the end of a flex scroller. */}
              <span className="w-4 shrink-0" aria-hidden />
            </div>
            <span className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-[var(--color-bg)] to-transparent" aria-hidden />
          </div>
        </>
      ) : null}
    </div>
  );
}

/** «Незавершённые · Завершённые · Все» of the board (its prefs): the phone's filter row. */
function BoardCompletion({ boardId }: { boardId: string }): ReactNode {
  const value = useBoardsUi((s) => prefsOf(s, boardId).completion);
  const onChange = useCallback((completion: Completion) => useBoardsUi.getState().setPrefs(boardId, { completion }), [boardId]);
  return <CompletionSwitch value={value} onChange={onChange} />;
}

/** `Канбан | Список | Таймлайн` (1 / 2 / 3); on a phone icons only, in the filter row. */
function ViewSwitch({ boardId }: { boardId: string }): ReactNode {
  const kind = useViewKind(boardId);
  const setPrefs = useBoardsUi((s) => s.setPrefs);
  // TIMELINE off (ADR-0058 §3): no «Таймлайн» (a saved timeline view opens as the list).
  const timeline = useFeatureOn(boardId, BoardFeature.TIMELINE);
  const projects = useFeatureOn(boardId, BoardFeature.PROJECTS);
  const scoped = useBoardScoped(boardId);
  return (
        <div role="radiogroup" aria-label={t('boards.view.label')} className="inline-flex h-(--control-h-bar) shrink-0 items-center rounded-[var(--radius-control)] bg-hover p-0.5" data-testid="view-switch">
          {KINDS.filter((k) => (timeline || k.kind !== 'timeline') && (projects || k.kind !== 'projects') && (!scoped || k.kind !== 'projects')).map((k) => (
            <Tip key={k.kind} label={t(k.label)} shortcut={k.key}>
              <button
                type="button"
                role="radio"
                aria-checked={kind === k.kind}
                aria-label={t(k.label)}
                onClick={() => setPrefs(boardId, { kind: k.kind })}
                className={cx(
                  'inline-flex h-full items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-control font-medium transition-colors duration-[var(--motion-fast)]',
                  kind === k.kind ? 'bg-[var(--color-segment-on)] text-fg shadow-[var(--shadow-segment)]' : 'text-fg hover:bg-[var(--color-fill)]',
                )}
                data-testid={`view-${k.kind}`}
              >
                <k.icon className="size-3.5" aria-hidden />
                <span className="hidden @[820px]:inline">{t(k.label)}</span>
              </button>
            </Tip>
          ))}
        </div>
  );
}

/** Saved views: shared and mine; «Сохранить как вид» when the filter is not a saved one. */
function ViewsMenu({ boardId }: { boardId: string }): ReactNode {
  const views = useBoards((s) => s.boards[boardId]?.views);
  const perms = useBoards((s) => s.boards[boardId]?.permissions);
  // ADR-0059: views are read-only (applying one works, saving / deleting is a 403) on a scoped board.
  const scoped = useBoardScoped(boardId);
  const prefs = useBoardsUi((s) => prefsOf(s, boardId));
  const [saving, setSaving] = useState(false);
  const current = views?.find((v) => v.id === prefs.viewId);
  const changed = !!current && filterKey(fromTaskFilter(current.filter)) !== filterKey(prefs.filter);
  const me = myUserId();
  const shared = (views ?? []).filter((v) => v.shared);
  const mine = (views ?? []).filter((v) => !v.shared && v.createdBy === me);
  const item = (v: NonNullable<typeof views>[number]): ReactNode => (
    <Dropdown.Item key={v.id} className={menuItem} onSelect={() => applyView(boardId, v, fromTaskFilter)} data-testid="view-item">
      {v.id === prefs.viewId ? <Check className="size-3.5" aria-hidden /> : <span className="size-3.5" />}
      <span className="min-w-0 flex-1 truncate">{v.name}</span>
    </Dropdown.Item>
  );
  return (
    <>
      <Dropdown.Root modal={false}>
        <Dropdown.Trigger asChild>
          <button type="button" className="hidden h-(--control-h-bar) min-w-0 shrink items-center gap-1 rounded-full px-2 text-control text-muted hover:bg-hover hover:text-fg data-[state=open]:bg-active @[880px]:inline-flex" data-testid="views-menu">
            <Layers className="size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">{current ? current.name : t('boards.allTasks')}</span>
            {changed ? <span className="size-1.5 shrink-0 rounded-full bg-accent" title={t('boards.viewChanged')} /> : null}
            <ChevronDown className="size-3.5 shrink-0" aria-hidden />
          </button>
        </Dropdown.Trigger>
        <Dropdown.Portal>
          <Dropdown.Content className={cx(menuBox, 'w-60')} sideOffset={4} align="start" collisionPadding={16}>
            <Dropdown.Item className={menuItem} onSelect={() => useBoardsUi.getState().setPrefs(boardId, { viewId: '', filter: { conds: [], any: false } })}>
              {!prefs.viewId ? <Check className="size-3.5" aria-hidden /> : <span className="size-3.5" />}
              {t('boards.allTasks')}
            </Dropdown.Item>
            {shared.length ? (
              <>
                <Dropdown.Separator className={menuSeparator} />
                <Dropdown.Label className={menuLabel}>{t('boards.sharedViews')}</Dropdown.Label>
                {shared.map(item)}
              </>
            ) : null}
            {mine.length ? (
              <>
                <Dropdown.Separator className={menuSeparator} />
                <Dropdown.Label className={menuLabel}>{t('boards.myViews')}</Dropdown.Label>
                {mine.map(item)}
              </>
            ) : null}
            {scoped ? null : (
              <>
                <Dropdown.Separator className={menuSeparator} />
                <Dropdown.Item className={menuItem} onSelect={() => setSaving(true)} data-testid="save-view">
                  <Plus className="size-4" aria-hidden /> {t('boards.saveView')}
                </Dropdown.Item>
              </>
            )}
            {!scoped && current && (current.shared ? hasBit(perms, MANAGE_BOARD) : current.createdBy === me) ? (
              <Dropdown.Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void deleteView(boardId, current.id)}>
                <Trash2 className="size-4" aria-hidden /> {t('boards.deleteView')}
              </Dropdown.Item>
            ) : null}
          </Dropdown.Content>
        </Dropdown.Portal>
      </Dropdown.Root>
      {saving ? <SaveViewDialog boardId={boardId} prefs={prefs} canShare={hasBit(perms, MANAGE_BOARD)} onClose={() => setSaving(false)} /> : null}
    </>
  );
}

function SaveViewDialog({ boardId, prefs, canShare, onClose }: { boardId: string; prefs: BoardPrefs; canShare: boolean; onClose: () => void }): ReactNode {
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = (): void => {
    if (!name.trim()) return;
    setBusy(true);
    void saveView(boardId, name.trim(), shared, prefs).then((v) => {
      setBusy(false);
      if (v) onClose();
    });
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={t('boards.saveView')}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={submit} busy={busy} disabled={!name.trim()} data-testid="save-view-submit">
            {t('common.save')}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="flex flex-col gap-3"
      >
        <Field label={t('boards.viewName')}>
          <Input autoFocus value={name} maxLength={40} onChange={(e) => setName(e.target.value)} data-testid="view-name" />
        </Field>
        {canShare ? <Switch checked={shared} onChange={setShared} label={t('boards.viewShared')} hint={t('boards.viewSharedHint')} /> : null}
      </form>
    </Modal>
  );
}

const GROUPS: ReadonlyArray<{ v: GroupBy; label: 'boards.group.status' | 'boards.group.focus' | 'boards.group.assignee' | 'boards.group.priority' | 'boards.group.label' | 'boards.group.milestone' | 'boards.group.project' | 'boards.group.release' | 'boards.group.none' }> = [
  { v: 'status', label: 'boards.group.status' },
  { v: 'focus', label: 'boards.group.focus' },
  { v: 'assignee', label: 'boards.group.assignee' },
  { v: 'priority', label: 'boards.group.priority' },
  { v: 'label', label: 'boards.group.label' },
  { v: 'milestone', label: 'boards.group.milestone' },
  { v: 'project', label: 'boards.group.project' },
  { v: 'release', label: 'boards.group.release' },
  { v: 'none', label: 'boards.group.none' },
];
const NESTINGS: ReadonlyArray<{ value: Nesting; label: 'boards.nesting.all' | 'boards.nesting.matching' | 'boards.nesting.flat' }> = [
  { value: 'all', label: 'boards.nesting.all' },
  { value: 'matching', label: 'boards.nesting.matching' },
  { value: 'flat', label: 'boards.nesting.flat' },
];

/** The list grouped by «Фокус» has its own order: the sort pref is ignored there. */
const focusOrder = (kind: ViewKind, groupBy: GroupBy, disabled: Parameters<typeof groupOn>[1]): boolean => kind === 'list' && groupBy === 'focus' && groupOn(groupBy, disabled);

const SORTS: ReadonlyArray<{ v: SortBy; label: 'boards.sort.manual' | 'boards.sort.updated' | 'boards.sort.due' | 'boards.sort.priority' | 'boards.sort.key' }> = [
  { v: 'manual', label: 'boards.sort.manual' },
  { v: 'updated', label: 'boards.sort.updated' },
  { v: 'due', label: 'boards.sort.due' },
  { v: 'priority', label: 'boards.sort.priority' },
  { v: 'key', label: 'boards.sort.key' },
];

/**
 * «Сортировка» (desktop, list view only): a header icon with the same choices as «Отображение» →
 * Сортировка, written to `prefs.sort`. Choices of a feature the board switched off are not offered
 * (ADR-0058 §3); lit while the sort is not the board order.
 */
function SortMenu({ boardId }: { boardId: string }): ReactNode {
  const kind = useViewKind(boardId);
  const sort = useBoardsUi((s) => prefsOf(s, boardId).sort);
  const groupBy = useBoardsUi((s) => prefsOf(s, boardId).groupBy);
  const disabled = useDisabledFeatures(boardId);
  if (kind === 'timeline') return null;
  const current = sortOn(sort, disabled) ? sort : 'manual';
  const off = focusOrder(kind, groupBy, disabled);
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild disabled={off}>
        <IconButton bar label={off ? t('boards.sortFocusOff') : t('boards.sortBy')} active={!off && current !== 'manual'} className="data-[state=open]:bg-active disabled:opacity-40" data-testid="sort-menu">
          <ArrowDownUp className="size-[18px]" aria-hidden />
        </IconButton>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={cx(menuBox, 'w-52')} sideOffset={4} align="end">
          {SORTS.filter((g) => sortOn(g.v, disabled)).map((g) => (
            <Dropdown.Item key={g.v} className={menuItem} onSelect={() => useBoardsUi.getState().setPrefs(boardId, { sort: g.v })} data-testid={`sort-${g.v}`}>
              <span className="flex-1">{t(g.label)}</span>
              {current === g.v ? <Check className="size-4" aria-hidden /> : null}
            </Dropdown.Item>
          ))}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** Whether the phone's «…» offers «Отображение» (the list's grouping / sort, hidden columns). */
/** Whether the phone's «…» offers «Отображение»: always — «Показывать» and the sort are there. */
function useHasDisplay(): boolean {
  return true;
}

/**
 * «Отображение» (desktop: a 32 px header icon): «Показывать» (the completion, with the
 * «Завершённые за день / неделю / месяц» values and «Завершённые по давности»), the list's grouping,
 * «Подгруппировка» and «Свойства строки» (CBF-229), the sort, subtasks, hidden columns, «Скрывать пустые столбцы» (CBF-236). `open` /
 * `onOpenChange` (phone): opened from the «…» menu, anchored under the header instead of a trigger.
 */
function DisplayMenu({ boardId, open, onOpenChange }: { boardId: string; open?: boolean; onOpenChange?: (o: boolean) => void }): ReactNode {
  const prefs = useBoardsUi((s) => prefsOf(s, boardId));
  const kind = useViewKind(boardId);
  const disabled = useDisabledFeatures(boardId);
  const set = (p: Partial<BoardPrefs>): void => useBoardsUi.getState().setPrefs(boardId, p);
  const sel = 'h-7 rounded-[var(--radius-control)] border border-line bg-elev px-2 text-control text-fg';
  const phone = open !== undefined;
  const focusOff = focusOrder(kind, prefs.groupBy, disabled);
  const subsOn = featureOn(disabled, BoardFeature.SUBTASKS);
  const by = groupOn(prefs.groupBy, disabled) ? prefs.groupBy : 'status';
  const sub = prefs.subGroup && groupOn(prefs.subGroup, disabled) ? prefs.subGroup : 'none';
  const mask = rowPropsMask(prefs.props);
  return (
    <Popover.Root modal={false} open={open} onOpenChange={onOpenChange}>
      {phone ? (
        <Popover.Anchor className="absolute right-3 top-12 size-0" />
      ) : (
        <Popover.Trigger asChild>
          <IconButton bar label={t('boards.display')} className="data-[state=open]:bg-active" data-testid="display-menu">
            <SlidersHorizontal className="size-[18px]" aria-hidden />
          </IconButton>
        </Popover.Trigger>
      )}
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={4} collisionPadding={8} className="mat-popover anim-in z-[var(--z-popover)] flex max-h-[min(80vh,36rem)] w-[280px] flex-col gap-3 overflow-y-auto rounded-[var(--radius-card)] p-3 text-body" data-testid="display-popover">
          <div className="flex flex-col gap-1" role="radiogroup" aria-label={t('boards.completion.label')} data-testid="completion-switch" data-value={prefs.completion}>
            <span className="text-caption text-muted">{t('boards.show')}</span>
            {COMPLETION_CHOICES.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={prefs.completion === c}
                onClick={() => set({ completion: c })}
                className="flex h-8 items-center gap-2 rounded-[var(--radius-row)] px-2 text-left hover:bg-hover"
                data-testid={`completion-${c}`}
              >
                <span className="flex-1">{t(completionLabel(c))}</span>
                {prefs.completion === c ? <Check className="size-4" aria-hidden /> : null}
              </button>
            ))}
          </div>
          {/* «Завершённые по давности»: only matters while done tasks can be shown. */}
          {prefs.completion !== 'open' ? (
            <div data-testid="done-recent">
              <Switch checked={prefs.doneRecent !== false} onChange={(v) => set({ doneRecent: v })} label={t('boards.doneRecent')} />
            </div>
          ) : null}
          {kind === 'list' ? (
            <label className="flex items-center justify-between gap-3">
              <span className="text-muted">{t('boards.groupBy')}</span>
              <select className={sel} value={groupOn(prefs.groupBy, disabled) ? prefs.groupBy : 'status'} onChange={(e) => set({ groupBy: e.target.value as GroupBy })} data-testid="group-by">
                {GROUPS.filter((g) => groupOn(g.v, disabled)).map((g) => (
                  <option key={g.v} value={g.v}>
                    {t(g.label)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {/* Sub-grouping needs a primary group; its own field, not the groupBy itself. */}
          {kind === 'list' && by !== 'none' ? (
            <label className="flex items-center justify-between gap-3">
              <span className="text-muted">{t('boards.subGroup')}</span>
              <select className={sel} value={sub} onChange={(e) => set({ subGroup: e.target.value as GroupBy })} data-testid="sub-group-by">
                <option value="none">{t('boards.subGroup.none')}</option>
                {GROUPS.filter((g) => g.v !== 'none' && g.v !== by && groupOn(g.v, disabled)).map((g) => (
                  <option key={g.v} value={g.v}>
                    {t(g.label)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {kind === 'list' ? (
            <div className="flex flex-col gap-1">
              <span className="text-caption text-muted">{t('boards.props')}</span>
              <div className="grid grid-cols-2 gap-x-3">
                {ROW_PROPS.filter((pr) => !PROP_FEATURE[pr] || featureOn(disabled, PROP_FEATURE[pr])).map((pr) => (
                  <button
                    key={pr}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={rowPropOn(mask, pr)}
                    onClick={() => set({ props: toggleRowProp(prefs.props, pr) })}
                    className="flex h-7 items-center gap-1.5 rounded-[var(--radius-row)] px-1.5 text-left text-control hover:bg-hover"
                    data-testid={`prop-${pr}`}
                  >
                    <Check className={cx('size-3.5 shrink-0', !rowPropOn(mask, pr) && 'opacity-0')} aria-hidden />
                    <span className="truncate">{t(PROP_LABEL[pr])}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {kind !== 'timeline' ? (
            <div className="flex flex-col gap-1">
              <label className="flex items-center justify-between gap-3">
                <span className="text-muted">{t('boards.sortBy')}</span>
                <select className={cx(sel, 'disabled:opacity-50')} disabled={focusOff} value={sortOn(prefs.sort, disabled) ? prefs.sort : 'manual'} onChange={(e) => set({ sort: e.target.value as SortBy })} data-testid="sort-by">
                  {SORTS.filter((g) => sortOn(g.v, disabled)).map((g) => (
                    <option key={g.v} value={g.v}>
                      {t(g.label)}
                    </option>
                  ))}
                </select>
              </label>
              {focusOff ? <span className="text-caption text-faint" data-testid="sort-focus-off">{t('boards.sortFocusOff')}</span> : null}
            </div>
          ) : null}
          {subsOn && kind !== 'timeline' ? (
            <div className="flex flex-col gap-2 border-t border-line pt-2">
              <Switch checked={subtasksShown(prefs)} onChange={(v) => set({ subtasks: v })} label={t('boards.showSubtasks')} />
              {kind === 'list' && subtasksShown(prefs) ? (
                <label className="flex items-center justify-between gap-3" data-testid="nesting">
                  <span className="text-muted">{t('boards.nesting.label')}</span>
                  <select className={sel} value={prefs.nesting ?? 'matching'} onChange={(e) => set({ nesting: e.target.value as Nesting })} data-testid="nesting-mode">
                    {NESTINGS.map((n) => (
                      <option key={n.value} value={n.value}>
                        {t(n.label)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
          ) : null}
          {kind === 'kanban' ? (
            <div data-testid="hide-empty">
              <Switch checked={prefs.hideEmpty === true} onChange={(v) => set({ hideEmpty: v })} label={t('boards.hideEmpty')} />
            </div>
          ) : null}
          {prefs.hidden.length ? (
            <button type="button" className="self-start text-caption text-accent-text hover:underline" onClick={() => set({ hidden: [] })}>
              {t('boards.showHidden', { n: prefs.hidden.length })}
            </button>
          ) : null}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function BoardMoreMenu({ boardId, workspaceId, manage, onDisplay }: { boardId: string; workspaceId: string; manage: boolean; onDisplay?: () => void }): ReactNode {
  const kind = useViewKind(boardId);
  // CBF-73: an editor (EDIT_TASKS) opens the settings on «Статусы»; «Доступ» stays the manager's.
  const entry = useBoards((s) => settingsEntryTab(s.boards[boardId]?.permissions));
  const timeline = useFeatureOn(boardId, BoardFeature.TIMELINE);
  const hasDisplay = useHasDisplay();
  const ctx = useMatchCtx(boardId);
  const mobile = useMobile();
  const [forms, setForms] = useState(false);
  const formsOn = useFeatureOn(boardId, BoardFeature.FORMS);
  const [projects, setProjects] = useState(false);
  const projectsOn = useFeatureOn(boardId, BoardFeature.PROJECTS);
  const scopedMenu = useBoardScoped(boardId);
  // A board seen only through cards has no archive view (the server lists none to it).
  const scoped = useBoardScoped(boardId);
  const archive = async (): Promise<void> => {
    const b = useBoards.getState().boards[boardId];
    if (!b) return;
    if (await confirmAction(t('boards.archiveBoardTitle', { name: b.name }), t('boards.archiveBoardText'), t('boards.archiveBoard'))) void removeBoard(boardId, false);
  };
  return (
    <>
      {forms ? <BoardForms boardId={boardId} workspaceId={workspaceId} onClose={() => setForms(false)} /> : null}
      {projects ? <ProjectsDialog boardId={boardId} workspaceId={workspaceId} onClose={() => setProjects(false)} /> : null}
      <Dropdown.Root modal={false}>
        <Dropdown.Trigger asChild>
          <IconButton bar tip={false} label={t('boards.more')} className="data-[state=open]:bg-active" data-testid="board-more">
            <Ellipsis className="size-[18px] mobile:size-5" aria-hidden />
          </IconButton>
        </Dropdown.Trigger>
        <Dropdown.Portal>
          <Dropdown.Content className={cx(menuBox, 'w-60')} sideOffset={4} align="end" collisionPadding={16}>
            {entry ? (
              <>
                <Dropdown.Item className={menuItem} onSelect={() => useBoardsUi.getState().openSettings({ boardId, workspaceId, tab: entry })} data-testid="board-settings">
                  <Settings className="size-4" aria-hidden /> {t('boards.settings')}
                </Dropdown.Item>
                {manage ? (
                  <Dropdown.Item className={menuItem} onSelect={() => useBoardsUi.getState().openSettings({ boardId, workspaceId, tab: 'access' })}>
                    <Shield className="size-4" aria-hidden /> {t('boards.access')}
                  </Dropdown.Item>
                ) : null}
                <Dropdown.Separator className={menuSeparator} />
              </>
            ) : null}
            {mobile ? (
              <>
                <Dropdown.Label className={menuLabel}>{t('boards.view.label')}</Dropdown.Label>
                <Dropdown.RadioGroup value={kind} onValueChange={(v) => useBoardsUi.getState().setPrefs(boardId, { kind: v as ViewKind })}>
                  {KINDS.filter((k) => (timeline || k.kind !== 'timeline') && (k.kind !== 'projects' || (projectsOn && !scopedMenu))).map((k) => (
                    <Dropdown.RadioItem key={k.kind} value={k.kind} className={menuItem} data-testid={`view-${k.kind}`}>
                      <k.icon className="size-4" aria-hidden /> <span className="flex-1">{t(k.label)}</span>
                      {kind === k.kind ? <Check className="size-4" aria-hidden /> : null}
                    </Dropdown.RadioItem>
                  ))}
                </Dropdown.RadioGroup>
                {hasDisplay ? (
                  <Dropdown.Item className={menuItem} onSelect={() => onDisplay?.()} data-testid="display-menu">
                    <SlidersHorizontal className="size-4" aria-hidden /> {t('boards.display')}
                  </Dropdown.Item>
                ) : null}
                <Dropdown.Separator className={menuSeparator} />
              </>
            ) : null}
            {/* ADR-0175: every viewer of the board sees its projects (a board seen only through cards has no list). */}
            {projectsOn && !scoped ? (
              <>
                <Dropdown.Item className={menuItem} onSelect={() => setProjects(true)} data-testid="board-projects">
                  <FolderKanban className="size-4" aria-hidden /> {t('projects.title')}
                </Dropdown.Item>
                <Dropdown.Separator className={menuSeparator} />
              </>
            ) : null}
            <Dropdown.Item className={menuItem} onSelect={() => copyText(boardLink(boardId), t('boards.linkCopied'))}>
              <Link2 className="size-4" aria-hidden /> {t('boards.copyLink')}
            </Dropdown.Item>
            <Dropdown.Item className={menuItem} onSelect={() => exportCsv(boardId, ctx)}>
              <Download className="size-4" aria-hidden /> {t('boards.exportCsv')}
            </Dropdown.Item>
            {scoped ? null : (
              <Dropdown.Item className={menuItem} onSelect={() => useBoardsUi.getState().setArchiveOf(boardId)} data-testid="board-archive-open">
                <ArchiveRestore className="size-4" aria-hidden /> {t('boards.archiveView')}
              </Dropdown.Item>
            )}
            {manage ? (
              <>
                {formsOn ? (
                  <>
                    <Dropdown.Separator className={menuSeparator} />
                    <Dropdown.Item className={menuItem} onSelect={() => setForms(true)}>
                      <FileText className="size-4" aria-hidden /> {t('forms.title')}
                    </Dropdown.Item>
                  </>
                ) : null}
                <Dropdown.Separator className={menuSeparator} />
                <Dropdown.Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void archive()}>
                  <Archive className="size-4" aria-hidden /> {t('boards.archive')}
                </Dropdown.Item>
              </>
            ) : null}
          </Dropdown.Content>
        </Dropdown.Portal>
      </Dropdown.Root>
    </>
  );
}
