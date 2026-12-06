import * as Dropdown from '../../components/radix/dropdown-menu';
import { ArrowRight, CalendarRange, Check, Ellipsis, Pencil, Pin, PinOff, SquareKanban } from 'lucide-react';
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { BoardProjectStatus, WorkspaceRole, type BoardProject } from '@calaba/protocol';
import { IconButton, Spinner, Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { datesValid, PROJECT_STATUSES, projectClosed, projectProgress, projectStatusLabel } from '../../lib/boards/projects';
import { listProjects, openProjectsView, setProjectFavorite, updateProject, useProjectPinned } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { memberName, useWorkspaces } from '../../stores/workspaces';
import { useMobile } from '../../lib/mobile';
import { nameOf } from '../people/members';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';
import { Bar } from '../../components/Bar';
import { DateMenu, MemberAvatar, useToday } from './menus';
import { mayEditBoardItems } from './model';
import { ProjectEditor } from './ProjectsDialog';
import { ProjectIcon } from './ProjectIcon';
import { useBoardScoped } from './useTaskPerms';
import { formatDue } from './visuals';

/**
 * The project screen's one work row (CBF-263 round 2, ADR-0185 addendum 2; round 3: the status
 * moved to the title): the lead, the start and target dates, the progress of GET …/projects —
 * with the board's «+ Условие» and «Отображение» (`right`) and the project's ⋯ («Редактировать»,
 * «Закрепить / Открепить в колонке», «Все проекты…») in the same line. EDIT_TASKS changes the
 * lead and dates; without it everything reads. On a phone the row wraps the meta under the name;
 * the condition chips (without the fixed «Проект» one — the title already names the project) are
 * their own band below, only while extra conditions exist.
 */
export function ProjectWorkRow({ boardId, workspaceId, project, right }: { boardId: string; workspaceId: string; project: BoardProject; right?: ReactNode }): ReactNode {
  const perms = useBoards((s) => s.boards[boardId]?.permissions);
  const scoped = useBoardScoped(boardId);
  const canEdit = mayEditBoardItems(perms) && !scoped;
  const mobile = useMobile();
  const live = useBoards(useShallow((s) => s.boards[boardId]?.projects ?? []));
  const [details, setDetails] = useState<readonly BoardProject[] | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    void listProjects(boardId, ac.signal).then((list) => {
      if (!ac.signal.aborted && list) setDetails(list);
    });
    return () => ac.abort();
  }, [boardId, live]);
  const full = useMemo(() => details?.find((p) => p.id === project.id) ?? project, [details, project]);
  const prog = projectProgress(full.progress);
  const pinned = useProjectPinned(project.id);
  const [editing, setEditing] = useState(false);
  const items = (kit: { Item: typeof Dropdown.Item; Separator: typeof Dropdown.Separator }): ReactNode => (
    <>
      <kit.Item className={menuItem} onSelect={() => setEditing(true)} data-testid="project-screen-edit">
        <Pencil className="size-4" aria-hidden /> {t('projects.edit')}
      </kit.Item>
      <kit.Item className={menuItem} onSelect={() => void setProjectFavorite(boardId, project.id, !pinned)} data-testid="project-screen-pin">
        {pinned ? <PinOff className="size-4" aria-hidden /> : <Pin className="size-4" aria-hidden />}
        {pinned ? t('projects.unpin') : t('projects.pin')}
      </kit.Item>
      <kit.Separator className={menuSeparator} />
      <kit.Item className={menuItem} onSelect={() => openProjectsView(workspaceId, boardId)} data-testid="project-screen-all">
        <SquareKanban className="size-4" aria-hidden /> {t('projects.all')}
      </kit.Item>
    </>
  );
  return (
    <>
      {editing ? (
        <ProjectEditor
          boardId={boardId}
          workspaceId={workspaceId}
          existing={full}
          onDone={() => setEditing(false)}
        />
      ) : null}
      {/* The phone wraps the meta under the name: a plain band, not a 48 px header row (the
          wrapping is the design, the phone's bar-height invariant measures headers only). */}
      {(() => {
        const row = (
          <>
            <ProjectLeadButton boardId={boardId} workspaceId={workspaceId} project={project} canEdit={canEdit} />
            <ProjectDates boardId={boardId} project={project} canEdit={canEdit} />
            <span className="min-w-0 flex-1" />
            <ProjectProgress percent={prog.percent} done={prog.done} total={prog.total} loading={!details} />
            {right}
            <Dropdown.Root modal={false}>
              <Dropdown.Trigger asChild>
                <IconButton bar tip={false} label={t('boards.more')} className="data-[state=open]:bg-active" data-testid="project-more">
                  <Ellipsis className="size-[18px] mobile:size-5" aria-hidden />
                </IconButton>
              </Dropdown.Trigger>
              <Dropdown.Portal>
                <Dropdown.Content className={cx(menuBox, 'w-60')} sideOffset={4} align="end" collisionPadding={16}>
                  {items(Dropdown)}
                </Dropdown.Content>
              </Dropdown.Portal>
            </Dropdown.Root>
          </>
        );
        return mobile ? (
          <div data-bar className="flex min-h-12 flex-wrap items-center gap-2 border-b border-line px-3 py-2" data-testid="project-bar">
            {row}
          </div>
        ) : (
          <Bar plain className="gap-1.5 pl-2 pr-2" data-testid="project-bar">
            {row}
          </Bar>
        );
      })()}
    </>
  );
}

/** The status of the project: a click opens the neutral menu of the five statuses (EDIT_TASKS to change). In the title row since CBF-263 round 3. */
export const ProjectStatusButton = memo(function ProjectStatusButton({ boardId, project, canEdit }: { boardId: string; project: BoardProject; canEdit: boolean }): ReactNode {
  const set = (status: BoardProjectStatus): void => {
    if (!canEdit || status === project.status) return;
    void updateProject(boardId, project.id, { status });
  };
  const [open, setOpen] = useState(false);
  const label = t(projectStatusLabel(project.status));
  return (
    <Dropdown.Root modal={false} open={open} onOpenChange={setOpen}>
      <Dropdown.Trigger asChild>
        <button
          type="button"
          disabled={!canEdit}
          aria-label={t('projects.statusMenu', { status: label })}
          // In the title row the project's name wins the width: the pill yields first (its label
          // truncates, then hides below 800 px of board — the glyph, the menu and the full label
          // in it stay).
          className="inline-flex h-(--control-h-bar) min-w-0 items-center gap-1.5 rounded-full border border-line px-2.5 text-control text-muted hover:bg-hover hover:text-fg data-[state=open]:bg-active disabled:cursor-default disabled:hover:bg-transparent bar-hit [--bar-hit-pad:5px]"
          data-testid="project-status"
        >
          <ProjectIcon status={project.status} size={14} />
          <span className="hidden truncate @[800px]:inline">{label}</span>
        </button>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={cx(menuBox, 'w-52')} sideOffset={4} align="start" collisionPadding={8}>
          {PROJECT_STATUSES.map((s) => (
            <Dropdown.Item key={s} className={menuItem} disabled={!canEdit} onSelect={() => set(s)} data-testid={`project-status-${String(s)}`}>
              <ProjectIcon status={s} size={14} />
              <span className="min-w-0 flex-1 truncate">{t(projectStatusLabel(s))}</span>
              {project.status === s ? <Check className="size-4 shrink-0" aria-hidden /> : null}
            </Dropdown.Item>
          ))}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
});

/** The project's lead: a click opens the members menu (EDIT_TASKS to change; '' = none). */
const ProjectLeadButton = memo(function ProjectLeadButton({ boardId, workspaceId, project, canEdit }: { boardId: string; workspaceId: string; project: BoardProject; canEdit: boolean }): ReactNode {
  const members = useWorkspaces((s) => s.byId[workspaceId]?.members);
  const people = useMemo(
    () =>
      Object.values(members ?? {})
        .filter((m) => m.user && m.role !== WorkspaceRole.GUEST)
        .map((m) => ({ id: m.user?.id ?? '', name: nameOf(m) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [members],
  );
  const [open, setOpen] = useState(false);
  const set = (leadId: string): void => {
    if (!canEdit || leadId === project.leadId) return;
    void updateProject(boardId, project.id, { leadId });
  };
  const current = project.leadId ? memberName(workspaceId, project.leadId) : t('projects.noLead');
  return (
    <Dropdown.Root modal={false} open={open} onOpenChange={setOpen}>
      <Dropdown.Trigger asChild>
        <button
          type="button"
          disabled={!canEdit}
          aria-label={`${t('projects.leadMenu')}: ${current}`}
          className="inline-flex h-(--control-h-bar) min-w-0 shrink-0 items-center gap-1.5 rounded-full border border-line px-2.5 text-control text-muted hover:bg-hover hover:text-fg data-[state=open]:bg-active disabled:cursor-default disabled:hover:bg-transparent bar-hit [--bar-hit-pad:5px]"
          data-testid="project-lead"
        >
          {project.leadId ? <MemberAvatar workspaceId={workspaceId} userId={project.leadId} size={16} /> : null}
          <span className="hidden max-w-40 truncate @[560px]:inline">{current}</span>
        </button>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={cx(menuBox, 'w-56')} sideOffset={4} align="start" collisionPadding={8}>
          <Dropdown.Item className={menuItem} disabled={!canEdit} onSelect={() => set('')} data-testid="project-lead-none">
            <span className="min-w-0 flex-1 truncate">{t('projects.noLead')}</span>
            {!project.leadId ? <Check className="size-4 shrink-0" aria-hidden /> : null}
          </Dropdown.Item>
          {people.map((p) => (
            <Dropdown.Item key={p.id} className={menuItem} disabled={!canEdit} onSelect={() => set(p.id)}>
              <MemberAvatar workspaceId={workspaceId} userId={p.id} size={16} />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              {project.leadId === p.id ? <Check className="size-4 shrink-0" aria-hidden /> : null}
            </Dropdown.Item>
          ))}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
});

/** The start and target dates: a click opens the calendar (EDIT_TASKS to change). */
const ProjectDates = memo(function ProjectDates({ boardId, project, canEdit }: { boardId: string; project: BoardProject; canEdit: boolean }): ReactNode {
  const today = useToday();
  const closed = projectClosed(project.status);
  const overdue = !closed && !!project.targetOn && project.targetOn < today;
  const set = (what: 'startOn' | 'targetOn', day: string): void => {
    if (!canEdit) return;
    const startOn = what === 'startOn' ? day : project.startOn;
    const targetOn = what === 'targetOn' ? day : project.targetOn;
    if (!datesValid(startOn, targetOn) || (what === 'startOn' ? startOn === project.startOn : targetOn === project.targetOn)) return;
    void updateProject(boardId, project.id, { startOn, targetOn });
  };
  const chip = 'inline-flex h-(--control-h-bar) min-w-0 shrink-0 items-center gap-1.5 rounded-full border border-line px-2.5 text-control text-muted hover:bg-hover hover:text-fg data-[state=open]:bg-active disabled:cursor-default disabled:hover:bg-transparent bar-hit [--bar-hit-pad:5px]';
  const date = (what: 'startOn' | 'targetOn', value: string): ReactNode => {
    const label = t(what === 'startOn' ? 'projects.startOn' : 'projects.targetOn');
    // The visible date is part of the name (axe label-content-name-mismatch).
    const name = value ? `${label}: ${formatDue(value, today)}` : label;
    // The phone keeps the target alone: the start (and the arrow) would not fit its row.
    const keptOnPhone = what === 'targetOn';
    return (
      <DateMenu value={value} onPick={(day) => set(what, day)} title={label}>
        <button
          type="button"
          disabled={!canEdit}
          aria-label={name}
          title={name}
          className={cx(chip, !value && 'text-faint', what === 'targetOn' && overdue && 'text-danger-text', !keptOnPhone && 'hidden @[860px]:inline-flex')}
          data-testid={what === 'startOn' ? 'project-start' : 'project-target'}
        >
          {what === 'startOn' ? null : <ArrowRight className="size-3 shrink-0 text-faint hidden @[860px]:inline" aria-hidden />}
          {value ? <span className="tabular-nums">{formatDue(value, today)}</span> : <CalendarRange className="size-3.5 shrink-0" aria-hidden />}
        </button>
      </DateMenu>
    );
  };
  if (!project.startOn && !project.targetOn && !canEdit) return null;
  return (
    <span className="flex min-w-0 items-center gap-1">
      {date('startOn', project.startOn)}
      {date('targetOn', project.targetOn)}
    </span>
  );
});

/** «N из M» with the bar; nothing to count and nothing loaded yet hides the numbers. */
function ProjectProgress({ percent, done, total, loading }: { percent: number; done: number; total: number; loading: boolean }): ReactNode {
  if (loading) return <Spinner className="mx-1 size-4" />;
  return (
    <Tip label={t('projects.progressTip', { done, total })}>
      <span className="inline-flex h-(--control-h-bar) shrink-0 items-center gap-2 pl-1 text-caption text-muted" data-testid="project-progress">
        <span
          role="progressbar"
          aria-label={t('projects.progress')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="relative h-1 w-16 shrink-0 overflow-hidden rounded-full bg-[var(--color-fill)] hidden @[720px]:block"
        >
          <span className="absolute inset-y-0 left-0 rounded-full bg-accent-strong" style={{ width: `${percent}%` }} />
        </span>
        <span className="whitespace-nowrap tabular-nums">{t('projects.progressCount', { done, total })}</span>
      </span>
    </Tip>
  );
}
