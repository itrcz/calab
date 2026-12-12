import { BoardForms } from './BoardForms';
import { ProjectEditor, ProjectsDialog } from './ProjectsDialog';
import * as Dropdown from '../../components/radix/dropdown-menu';
import * as Popover from '../../components/radix/popover';
import { Archive, ArchiveRestore, ArrowLeft, CalendarDays, Check, ChevronDown, Columns3, Download, Ellipsis, FileText, FolderKanban, GanttChart, Layers, Link2, List, Pin, PinOff, Plus, Search, Settings, Shield, SlidersHorizontal, Trash2, UserRound } from 'lucide-react';
import { BoardFeature, TaskField, type BoardProject } from '@calaba/protocol';
import { memo, useRef, useState, type ReactNode } from 'react';
import { COMPLETION_CHOICES, completionLabel } from '../../lib/boards/completion';
import { PROP_FEATURE, PROP_LABEL, ROW_PROPS, rowPropOn, rowPropsMask, toggleRowProp } from '../../lib/boards/rowProps';
import { confirmAction } from '../../components/Confirm';
import { Button, Field, IconButton, Input, Modal, Switch, Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { featureOn, groupOn, sortOn } from '../../lib/boards/features';
import { filterKey, fromTaskFilter } from '../../lib/boards/filter';
import { applyView, boardLink, closeProjectScreen, copyText, deleteView, openProjectScreen, openProjectsView, removeBoard, saveView, setProjectFavorite, useProjectPinned } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { prefsOf, subtasksShown, useBoardsUi, type BoardPrefs, type GroupBy, type Nesting, type SortBy, type ViewKind } from '../../stores/boardsUi';
import { myUserId } from '../../stores/session';
import { menuBox, menuItem, menuLabel, menuSeparator } from '../shell/menu';
import { AddCondition, FilterChips, FilterRow } from './FilterBar';
import { BoardSearchField } from './TaskSearch';
import { useTaskSearch } from '../../stores/taskSearch';
import { exportCsv } from './exportCsv';
import { hasBit, mayEditBoardItems, settingsEntryTab, CREATE_TASKS, MANAGE_BOARD } from './model';
import { useDisabledFeatures, useFeatureOn, useMatchCtx, useViewKind } from './useBoardView';
import { useBoardScoped } from './useTaskPerms';
import { CreateButton } from '../../components/CreateButton';
import { Bar } from '../../components/Bar';
import { NavButton } from '../../components/PhoneHeader';
import { useMobile } from '../../lib/mobile';
import { ProjectStatusButton, ProjectWorkRow } from './ProjectScreen';

const KINDS: ReadonlyArray<{ kind: ViewKind; label: 'boards.view.kanban' | 'boards.view.list' | 'boards.view.timeline' | 'boards.view.calendar'; icon: typeof Columns3; key: string }> = [
  { kind: 'kanban', label: 'boards.view.kanban', icon: Columns3, key: '1' },
  { kind: 'list', label: 'boards.view.list', icon: List, key: '2' },
  { kind: 'timeline', label: 'boards.view.timeline', icon: GanttChart, key: '3' },
  { kind: 'calendar', label: 'boards.view.calendar', icon: CalendarDays, key: '5' },
];

/**
 * The board header (CBF-263, ADR-0185): two rows split by meaning. Row 1 «title» — the emoji and
 * name, the object tabs «Задачи | Проекты», the saved views menu, then the tab's own search, «…»
 * and the one accent: the tasks' board search and «+ Задача» (C), or — on the «Проекты» tab — the
 * projects' name search and «+ Новый проект» (one search, one action per screen). Row 2 «work» —
 * the condition chips with «+ Условие» (F), «Все условия / Любое», «Сбросить» and «Отображение»
 * (the display kind lives in its popover, not in the header); the «Проекты» page has no work row —
 * its list carries only a thin count line. With `project` set the title is the project's screen
 * head (ADR-0184 §B): «‹» back to the «Проекты» page, the project's glyph and name, the «Проекты»
 * tab on; row 2 is the project's own strip — status, lead, dates, progress — with «+ Условие» and
 * «Отображение» in the same line, and the fixed «Проект» chip is not repeated (the title names
 * the project). The phone keeps row 1 standard («‹» · name · «…» · «+») and puts the tabs with
 * the tab's search and «+ Условие» into its scrollable second row; «Отображение» stays in «…»,
 * the project's meta wraps under the name.
 */
export function BoardHeader({ boardId, workspaceId, project }: { boardId: string; workspaceId: string; project?: BoardProject | undefined }): ReactNode {
  const name = useBoards((s) => s.boards[boardId]?.name ?? '');
  const emoji = useBoards((s) => s.boards[boardId]?.emoji ?? '');
  const perms = useBoards((s) => s.boards[boardId]?.permissions);
  const humansOnly = useBoards((s) => !!s.boards[boardId]?.humansOnly);
  const manage = hasBit(perms, MANAGE_BOARD);
  const mobile = useMobile();
  const searching = useTaskSearch((s) => !!s.boardText[boardId]?.trim());
  // Phone: «Отображение» opens from «…» (owner 07.10); the popover is anchored under the rows.
  const [displayOpen, setDisplayOpen] = useState(false);
  // CBF-263 round 2: the projects tab's editor lives behind the row's one accent.
  const [newProject, setNewProject] = useState(false);
  // ADR-0184: the tabs and the projects page wait while the feature is off or the viewer is scoped.
  const projectsOn = useFeatureOn(boardId, BoardFeature.PROJECTS);
  const scopedHeader = useBoardScoped(boardId);
  const showTabs = projectsOn && !scopedHeader;
  const kind = useBoardsUi((s) => s.prefs[boardId]?.kind ?? 'kanban');
  // The tab decides the right side of the title row (one search, one accent): the projects page
  // carries the name search and «+ Новый проект», no work row of its own.
  const projectsTab = kind === 'projects';
  const projectsPage = projectsTab && !searching;
  const canEditProjects = mayEditBoardItems(perms) && !scopedHeader;
  const projectPinned = useProjectPinned(project?.id ?? '');
  const locked = project ? TaskField.PROJECT : undefined;
  const create = (): void => useBoardsUi.getState().openCreate({ boardId, ...(project ? { projectId: project.id } : {}) });
  return (
    // @container: at the minimum window (960 → ~650 px for the board) the secondary labels go
    // («+ Задача» → «+», «+ Условие» and «Отображение» → icons), the name and the tabs stay.
    <div className="@container relative shrink-0" data-testid="board-head">
      {/* Phone: the standard PhoneHeader row — «‹» · emoji + title on the free width · «…» · «+», 44 px targets, 16 px gutter. */}
      <Bar plain={!mobile} className="gap-2 pl-4 pr-2" data-testid="board-header">
        {mobile ? <NavButton /> : null}
        {project ? (
          <span className="flex min-w-0 items-center gap-2 mobile:flex-1 mobile:pl-1.5">
            {!mobile ? (
              <Tip label={t('projects.back')}>
                {/* «‹» returns to the «Проекты» page (the predictable back, CBF-263 round 2): the tab's own land. */}
                <IconButton bar tip={false} label={t('projects.back')} onClick={() => openProjectsView(workspaceId, boardId)} data-testid="project-back">
                  <ArrowLeft className="size-[18px]" aria-hidden />
                </IconButton>
              </Tip>
            ) : null}
            {/* Round 5: the status is the same compact glyph+menu a task's status has — one
                pattern everywhere; the name follows the glyph at once. */}
            <ProjectStatusButton boardId={boardId} project={project} canEdit={canEditProjects} size={18} />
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
        {/* The object tabs (desktop): the entity choice, the only thing between the title and the spacer. */}
        {mobile || !showTabs ? null : <BoardTabs boardId={boardId} workspaceId={workspaceId} project={!!project} />}
        {/* Saved views: task views — they wait on the «Проекты» page and the project screen (a view would replace its condition). */}
        {mobile || project || projectsTab ? null : <ViewsMenu boardId={boardId} />}
        {mobile ? null : <span className="flex-1" />}
        {/* The tab's own search: the board's task search, or the projects' name search. */}
        {mobile ? null : projectsTab ? <ProjectsSearchField boardId={boardId} /> : <BoardSearchField boardId={boardId} />}
        {/* The project's pin (round 3): one click in the title row; the ⋯ item stays as the other way. */}
        {mobile || !project ? null : (
          <Tip label={projectPinned ? t('projects.unpin') : t('projects.pin')}>
            <IconButton
              bar
              tip={false}
              label={projectPinned ? t('projects.unpin') : t('projects.pin')}
              aria-pressed={projectPinned}
              onClick={() => void setProjectFavorite(boardId, project.id, !projectPinned)}
              className={cx('data-[state=open]:bg-active', projectPinned && 'text-fg')}
              data-testid="project-pin"
            >
              {projectPinned ? <PinOff className="size-[18px]" aria-hidden /> : <Pin className="size-[18px]" aria-hidden />}
            </IconButton>
          </Tip>
        )}
        {/* «⋯» before the accent on both platforms: search · «⋯» · the accent — the accent closes the row. */}
        {mobile ? (
          <BoardMoreMenu boardId={boardId} workspaceId={workspaceId} manage={manage} onDisplay={() => setDisplayOpen(true)} />
        ) : (
          <BoardMoreMenu boardId={boardId} workspaceId={workspaceId} manage={manage} />
        )}
        {/* The one accent: the tab's own action — «+ Задача» (C) on the tasks, «+ Новый проект» on the projects. */}
        {projectsTab ? (
          canEditProjects ? (
            mobile ? (
              <CreateButton label={t('projects.new')} tip={false} onClick={() => setNewProject(true)} data-testid="projects-new" />
            ) : (
              <Button size="md" aria-label={t('projects.new')} className="ml-1" onClick={() => setNewProject(true)} data-testid="projects-new">
                <Plus className="size-4" aria-hidden />
                <span className="hidden @[520px]:inline">{t('projects.new')}</span>
              </Button>
            )
          ) : null
        ) : hasBit(perms, CREATE_TASKS) ? (
          mobile ? (
            <CreateButton label={t('boards.newTask')} tip={false} onClick={create} data-testid="new-task" />
          ) : (
            <Tip label={t('boards.newTask')} shortcut="C">
              <Button size="md" aria-label={t('boards.newTask')} className="ml-1" onClick={create} data-testid="new-task">
                <Plus className="size-4" aria-hidden />
                <span className="hidden @[520px]:inline">{t('boards.task')}</span>
              </Button>
            </Tip>
          )
        ) : null}
      </Bar>
      {/* The project screen's one work row: the project's meta with «+ Условие» and «Отображение»
          (the phone keeps its tabs/search row below and wraps the meta instead). */}
      {project ? (
        <ProjectWorkRow
          boardId={boardId}
          workspaceId={workspaceId}
          project={project}
          right={
            mobile ? null : (
              <>
                <AddCondition boardId={boardId} workspaceId={workspaceId} lockedField={locked} labelClassName="hidden @[560px]:inline" />
                {searching ? null : <DisplayMenu boardId={boardId} />}
              </>
            )
          }
        />
      ) : null}
      {/* A created project opens in its screen at once (round 3): that is what «+» was for. */}
      {newProject ? (
        <ProjectEditor
          boardId={boardId}
          workspaceId={workspaceId}
          existing={undefined}
          onDone={(created) => {
            setNewProject(false);
            if (created) openProjectScreen(workspaceId, boardId, created.id);
          }}
        />
      ) : null}
      {mobile ? (
        <>
          <DisplayMenu boardId={boardId} open={displayOpen} onOpenChange={setDisplayOpen} />
          <div className="relative">
            <div className="flex h-12 min-w-0 items-center gap-1.5 overflow-x-auto pl-4 [scrollbar-width:none]" data-testid="filter-row">
              {showTabs ? <BoardTabs boardId={boardId} workspaceId={workspaceId} project={!!project} /> : null}
              {projectsTab && !project ? (
                <ProjectsSearchField boardId={boardId} phone />
              ) : (
                <>
                  <BoardSearchField boardId={boardId} phone />
                  <AddCondition boardId={boardId} workspaceId={workspaceId} lockedField={locked} labelClassName="inline" />
                </>
              )}
              {/* A real end gap: WebKit drops the padding at the end of a flex scroller. */}
              <span className="w-4 shrink-0" aria-hidden />
            </div>
            <span className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-[var(--color-bg)] to-transparent" aria-hidden />
          </div>
          {/* The project's own condition is not repeated as a chip (the title names the project). */}
          <FilterChips boardId={boardId} workspaceId={workspaceId} lockedField={locked} hideField={locked} />
        </>
      ) : project ? (
        <FilterChips boardId={boardId} workspaceId={workspaceId} lockedField={locked} hideField={locked} />
      ) : projectsPage ? null : (
        <FilterRow boardId={boardId} workspaceId={workspaceId} lockedField={locked}>
          {/* While searching the board shows the search's list: the display choices wait. */}
          {searching ? null : <DisplayMenu boardId={boardId} />}
        </FilterRow>
      )}
    </div>
  );
}

/**
 * The «Проекты» tab's name search of the title row (CBF-263 round 2): one search per screen — the
 * page's list filters by it (`boardsUi.projectQuery`); the tasks' board search waits on this tab.
 * A narrow header (the 960 px window) shows the 32 px icon; a click or text opens the field — the
 * board's own search behaves the same, and the title keeps its width.
 */
function ProjectsSearchField({ boardId, phone = false }: { boardId: string; phone?: boolean }): ReactNode {
  const value = useBoardsUi((s) => s.projectQuery[boardId] ?? '');
  const [opened, setOpened] = useState(false);
  const open = phone || opened || value !== '';
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      {open ? null : (
        <IconButton
          bar
          label={t('projects.search')}
          className="@[880px]:hidden"
          onClick={() => {
            setOpened(true);
            window.requestAnimationFrame(() => input.current?.focus());
          }}
          data-testid="projects-search-open"
        >
          <Search className="size-[18px]" aria-hidden />
        </IconButton>
      )}
      <div className={cx('min-w-0 shrink-0', phone ? 'w-[148px]' : 'w-[180px]', !open && 'hidden @[880px]:block')}>
        <Input
          ref={input}
          icon={<Search />}
          type="search"
          value={value}
          maxLength={80}
          onChange={(e) => useBoardsUi.getState().setProjectQuery(boardId, e.target.value)}
          onClear={() => useBoardsUi.getState().setProjectQuery(boardId, '')}
          onBlur={() => setOpened(false)}
          onKeyDown={(e) => e.stopPropagation()}
          placeholder={t('projects.search')}
          aria-label={t('projects.search')}
          data-testid="projects-search"
        />
      </div>
    </>
  );
}

/** One text tab of the title row's object tabs; the active one carries the accent underline. */
function Tab({ active, onClick, testId, children }: { active: boolean; onClick: () => void; testId: string; children: ReactNode }): ReactNode {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cx('relative h-full min-w-0 whitespace-nowrap px-2.5 text-control transition-colors duration-[var(--motion-fast)] hover:text-fg', active ? 'font-medium text-fg' : 'text-muted')}
      data-testid={testId}
    >
      <span className="truncate">{children}</span>
      {active ? <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-accent" aria-hidden /> : null}
    </button>
  );
}

/**
 * «Задачи | Проекты» — the board's object tabs (CBF-263, ADR-0185): the entity choice, not a
 * display kind. «Проекты» opens the page (the key 4); on the project screen it is the active one,
 * and «Задачи» returns to the board's tasks — to the task view the viewer left (`lastKind`).
 */
const BoardTabs = memo(function BoardTabs({ boardId, workspaceId, project }: { boardId: string; workspaceId: string; project: boolean }): ReactNode {
  const kind = useBoardsUi((s) => s.prefs[boardId]?.kind ?? 'kanban');
  const onProjects = kind === 'projects' || project;
  const mobile = useMobile();
  const toTasks = (): void => {
    const ui = useBoardsUi.getState();
    const wasPage = ui.prefs[boardId]?.kind === 'projects';
    const back = ui.prefs[boardId]?.lastKind;
    if (ui.projectOf[workspaceId]) closeProjectScreen(workspaceId, boardId);
    if (wasPage) ui.setPrefs(boardId, { kind: back && back !== 'projects' ? back : mobile ? 'list' : 'kanban' });
  };
  const toProjects = (): void => {
    const ui = useBoardsUi.getState();
    if (ui.projectOf[workspaceId]) closeProjectScreen(workspaceId, boardId);
    // The tab changes the search too: the projects' name field waits for the board's task query.
    useTaskSearch.getState().setBoardText(boardId, '');
    ui.setPrefs(boardId, { kind: 'projects' });
  };
  return (
    <div role="tablist" aria-label={t('boards.tab.label')} className="flex h-full shrink-0 items-center gap-1" data-testid="board-tabs">
      <Tab active={!onProjects} onClick={toTasks} testId="board-tab-tasks">
        {t('boards.tab.tasks')}
      </Tab>
      <Tab active={onProjects} onClick={toProjects} testId="board-tab-projects">
        {t('projects.title')}
      </Tab>
    </div>
  );
});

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
 * `Доска | Список | Таймлайн | Календарь` (1 / 2 / 3 / 5) — the first block of «Отображение»
 * (CBF-263): the display kind lives inside the popover, not in the header. Compact per the owner
 * (round 4, the card-like tiles read too big): icon inline with the label, a 32 px segment in a
 * 44 px track, the same visual weight as the popover's other rows (never taller than ~1.2× of
 * them); equal widths (flex-1), a small radius, the selected segment clearly brighter (bg-active +
 * text-fg), the rest text-muted; each segment's hotkey lives in its Tip. TIMELINE off (ADR-0058
 * §3) hides «Таймлайн», DUE_DATE off hides «Календарь»; a saved view of a hidden kind still opens
 * as the list (`useViewKind`).
 */
function ViewSwitch({ boardId }: { boardId: string }): ReactNode {
  const kind = useViewKind(boardId);
  const setPrefs = useBoardsUi((s) => s.setPrefs);
  const timeline = useFeatureOn(boardId, BoardFeature.TIMELINE);
  const due = useFeatureOn(boardId, BoardFeature.DUE_DATE);
  return (
    <div
      role="radiogroup"
      aria-label={t('boards.view.label')}
      className="flex h-11 w-full shrink-0 items-center gap-0.5 overflow-hidden rounded-[10px] bg-fill p-1"
      data-testid="view-switch"
    >
      {KINDS.filter((k) => (timeline || k.kind !== 'timeline') && (due || k.kind !== 'calendar')).map((k, i) => (
        <Tip key={k.kind} label={t(k.label)} shortcut={k.key}>
          <button
            type="button"
            role="radio"
            aria-checked={kind === k.kind}
            aria-label={t(k.label)}
            onClick={() => setPrefs(boardId, { kind: k.kind })}
            className={cx(
              'inline-flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[8px] px-2 text-[13px] font-medium transition-colors duration-[var(--motion-fast)]',
              i > 0 && 'ml-0.5',
              kind === k.kind ? 'bg-active text-fg' : 'text-muted hover:bg-[var(--color-fill-hover)] hover:text-fg',
            )}
            data-testid={`view-${k.kind}`}
          >
            <k.icon className={cx('size-4 shrink-0', kind !== k.kind && 'opacity-75')} aria-hidden />
            <span className="min-w-0 truncate">{t(k.label)}</span>
          </button>
        </Tip>
      ))}
    </div>
  );
}

/**
 * «Отображение» (CBF-263): the one popover of the work row. First the display kind
 * (`Доска | Список | Таймлайн`, 1 / 2 / 3 — it absorbed the header's view switch and the sort
 * icon), then «Показывать» (the completion, with the «Завершённые за день / неделю / месяц»
 * values and «Завершённые по давности»), the list's grouping, «Подгруппировка» and «Свойства
 * строки» (CBF-229), the sort, subtasks, hidden columns, «Скрывать пустые столбцы» (CBF-236).
 * `open` / `onOpenChange` (phone): opened from the «…» menu, anchored under the rows. The work
 * row's pill keeps its label while the header is wide, an icon alone below 560 px.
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
        <Popover.Anchor className="absolute right-3 top-24 size-0" />
      ) : (
        <Popover.Trigger asChild>
          {/* No Tip here: Esc restores the focus to this trigger and its tooltip then lingers over
              the header (CBF-252) — the visible label names the button, the icon keeps aria-label. */}
          <button
            type="button"
            aria-label={t('boards.display')}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2 text-control text-muted hover:bg-hover hover:text-fg data-[state=open]:bg-active data-[state=open]:text-fg"
            data-testid="display-menu"
          >
            <SlidersHorizontal className="size-3.5" aria-hidden />
            <span className="hidden @[560px]:inline">{t('boards.display')}</span>
          </button>
        </Popover.Trigger>
      )}
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={4}
          collisionPadding={8}
          // No auto-focus into the content: it would land on a view tile and wake its Tip, and
          // the tip's own layer then eats the first Esc (the CBF-252 pattern) — the popover
          // itself must take Esc. Keyboard users Tab in; the tiles' Tips stay hover-only.
          onOpenAutoFocus={(e) => e.preventDefault()}
          // The view-switch block made it tall: cap to the space Radix measured below the trigger,
          // so nothing sticks out past the window bottom and the lower controls stay reachable.
          style={{ maxHeight: 'min(36rem, var(--radix-popover-content-available-height))' }}
          // 340 px: the kind switcher's equal thirds stay comfortable (round 4).
          className="mat-popover anim-in z-[var(--z-popover)] flex w-[340px] flex-col gap-3 overflow-y-auto rounded-[var(--radius-card)] p-3 text-body"
          data-testid="display-popover"
        >
          <ViewSwitch boardId={boardId} />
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
          {/* CBF-277: the kanban keeps subtasks inside the parent card — the switch is the list's tree. */}
          {subsOn && kind === 'list' ? (
            <div className="flex flex-col gap-2 border-t border-line pt-2">
              <Switch checked={subtasksShown(prefs)} onChange={(v) => set({ subtasks: v })} label={t('boards.showSubtasks')} />
              {subtasksShown(prefs) ? (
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
  // CBF-73: an editor (EDIT_TASKS) opens the settings on «Статусы»; «Доступ» is everyone's (CBF-266).
  const entry = useBoards((s) => settingsEntryTab(s.boards[boardId]?.permissions));
  const ctx = useMatchCtx(boardId);
  const mobile = useMobile();
  const [forms, setForms] = useState(false);
  const formsOn = useFeatureOn(boardId, BoardFeature.FORMS);
  const [projects, setProjects] = useState(false);
  const projectsOn = useFeatureOn(boardId, BoardFeature.PROJECTS);
  // A board seen only through cards has no archive view (the server lists none to it).
  const scoped = useBoardScoped(boardId);
  const archive = async (): Promise<void> => {
    const b = useBoards.getState().boards[boardId];
    if (!b) return;
    if (await confirmAction(t('boards.archiveBoardTitle', { name: b.name }), t('boards.archiveBoardText'), t('boards.archive'))) void removeBoard(boardId, false);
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
              <Dropdown.Item className={menuItem} onSelect={() => useBoardsUi.getState().openSettings({ boardId, workspaceId, tab: entry })} data-testid="board-settings">
                <Settings className="size-4" aria-hidden /> {t('boards.settings')}
              </Dropdown.Item>
            ) : null}
            {/* CBF-266: every viewer reads who has access (read-only without MANAGE_BOARD). */}
            <Dropdown.Item className={menuItem} onSelect={() => useBoardsUi.getState().openSettings({ boardId, workspaceId, tab: 'access' })} data-testid="board-access-item">
              <Shield className="size-4" aria-hidden /> {t('boards.access')}
            </Dropdown.Item>
            <Dropdown.Separator className={menuSeparator} />
            {/* Phone: «Отображение» opens here (owner 07.10) — the view switch is its first block. */}
            {mobile ? (
              <>
                <Dropdown.Item className={menuItem} onSelect={() => onDisplay?.()} data-testid="display-menu">
                  <SlidersHorizontal className="size-4" aria-hidden /> {t('boards.display')}
                </Dropdown.Item>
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
