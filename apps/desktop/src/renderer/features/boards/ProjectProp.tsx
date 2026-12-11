import * as ContextMenu from '../../components/radix/context-menu';
import { BoardProjectStatus, type BoardProject, type Task } from '@calaba/protocol';
import { ArrowRight, CircleSlash, FolderKanban } from 'lucide-react';
import { memo, useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { IconButton, Spinner, Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { projectProgress, projectStatusLabel } from '../../lib/boards/projects';
import { useMobile } from '../../lib/mobile';
import { WEB_BUILD, auxOpenProps, openInBrowserTab, projectPath } from '../../lib/newTab';
import { listProjects, openProjectScreen, updateTask } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { useMemberName } from '../../stores/workspaces';
import { menuBox, menuItem } from '../shell/menu';
import { MemberAvatar, ProjectMenu, useToday } from './menus';
import { ProjectIcon } from './ProjectIcon';
import { valueBtn } from './TaskPanel';
import { formatDue } from './visuals';

/**
 * Opens a project's screen (ADR-0184 §B) from a click. The web build sends a Ctrl/⌘-click to a
 * new browser tab at the project's address (`/b/<board>?project=<id>`, lib/newTab.ts), as task
 * links do; the desktop app has no project tabs, so there it opens in place.
 */
export function openProjectFrom(workspaceId: string, boardId: string, projectId: string, e?: Pick<MouseEvent, 'metaKey' | 'ctrlKey'> | null): void {
  if (WEB_BUILD && e && (e.metaKey || e.ctrlKey)) openInBrowserTab(projectPath(boardId, projectId));
  else openProjectScreen(workspaceId, boardId, projectId);
}

/**
 * The task's «Проект» value (ADR-0175, ADR-0184): a click on the pill opens the picker
 * («Сменить проект», with search) as before; hovering it shows the project's card; a right click
 * opens «Открыть проект» / «Убрать из проекта»; the arrow next to it opens the project's screen
 * (middle / Ctrl/⌘-click: a new browser tab on the web). The phone has no hover and no right click:
 * the arrow (a 44 px target there) and the picker cover it. Without a project — only the picker.
 */
export const ProjectProp = memo(function ProjectProp({ task, canEdit }: { task: Task; canEdit: boolean }): ReactNode {
  const projectId = task.projectId;
  // Primitives only: a rename or a status change of the project re-renders this value, not the card.
  const name = useBoards((s) => (projectId ? (s.boards[task.boardId]?.projects.find((p) => p.id === projectId)?.name ?? '') : ''));
  const status = useBoards((s) => (projectId ? (s.boards[task.boardId]?.projects.find((p) => p.id === projectId)?.status ?? BoardProjectStatus.BACKLOG) : BoardProjectStatus.BACKLOG));
  const mobile = useMobile();
  const [picking, setPicking] = useState(false);
  const pick = (p: string): void => {
    if (p !== task.projectId) void updateTask(task.id, { projectId: p });
  };
  if (!name) {
    return (
      <ProjectMenu boardId={task.boardId} value={task.projectId} onPick={pick}>
        <button type="button" disabled={!canEdit} className={cx(valueBtn, 'text-muted')} data-testid="prop-project">
          {t('boards.noProject')}
        </button>
      </ProjectMenu>
    );
  }
  const open = (e?: MouseEvent): void => openProjectFrom(task.workspaceId, task.boardId, projectId, e);
  const face = (
    <>
      <ProjectIcon status={status} /> <span className="truncate">{name}</span>
    </>
  );
  const pill = canEdit ? (
    <ProjectMenu boardId={task.boardId} value={task.projectId} onPick={pick} open={picking} onOpenChange={setPicking}>
      <button type="button" aria-label={`${t('projects.change')}: ${name}`} className={valueBtn} data-testid="prop-project">
        {face}
      </button>
    </ProjectMenu>
  ) : (
    <span className={cx(valueBtn, 'hover:bg-transparent')} data-testid="prop-project">
      {face}
    </span>
  );
  // The span is the Tip's trigger: the picker inside keeps its own popover trigger. While the
  // picker is open there is no card at all (it would hang over the menu and take the first Esc).
  const plate = <span className="inline-flex min-w-0 max-w-full">{pill}</span>;
  return (
    <div className="flex min-w-0 max-w-full items-center gap-0.5">
      <ContextMenu.Root modal={false}>
        <ContextMenu.Trigger asChild disabled={mobile}>
          <span className="inline-flex min-w-0 max-w-full" data-testid="prop-project-target">
            {picking || mobile ? (
              plate
            ) : (
              <Tip label={<ProjectCard boardId={task.boardId} workspaceId={task.workspaceId} projectId={projectId} />} side="left" block>
                {plate}
              </Tip>
            )}
          </span>
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Content className={cx(menuBox, 'min-w-52')} data-testid="project-context">
            <ContextMenu.Item className={menuItem} onSelect={() => open()} data-testid="project-context-open">
              <FolderKanban className="size-4" aria-hidden /> {t('projects.openProject')}
            </ContextMenu.Item>
            {canEdit ? (
              <ContextMenu.Item className={menuItem} onSelect={() => pick('')} data-testid="project-context-remove">
                <CircleSlash className="size-4" aria-hidden /> {t('projects.removeFrom')}
              </ContextMenu.Item>
            ) : null}
          </ContextMenu.Content>
        </ContextMenu.Portal>
      </ContextMenu.Root>
      <IconButton size="sm" label={t('projects.openProject')} onClick={open} {...auxOpenProps(projectPath(task.boardId, projectId))} className="shrink-0 text-muted" data-testid="prop-project-open">
        <ArrowRight className="size-3.5" aria-hidden />
      </IconButton>
    </div>
  );
});

/** GET …/projects answers of this session by board, reused for a minute: one request per hover burst. */
const details = new Map<string, { at: number; list: Promise<BoardProject[] | null> }>();
const DETAILS_TTL = 60_000;

function projectDetails(boardId: string): Promise<BoardProject[] | null> {
  const hit = details.get(boardId);
  if (hit && Date.now() - hit.at < DETAILS_TTL) return hit.list;
  const list = listProjects(boardId).then((l) => {
    if (!l) details.delete(boardId); // a failure is not cached
    return l;
  });
  details.set(boardId, { at: Date.now(), list });
  return list;
}

/**
 * The hover card of a task's project: status glyph and name, the description (two lines), the
 * status, the lead, the target date and the progress (done of the counted tasks). Name, status,
 * lead and dates come from the board in the store; the description and the progress from
 * GET …/projects (the same request the project screen makes), loaded when the card mounts.
 */
export function ProjectCard({ boardId, workspaceId, projectId }: { boardId: string; workspaceId: string; projectId: string }): ReactNode {
  const project = useBoards((s) => s.boards[boardId]?.projects.find((p) => p.id === projectId));
  const [full, setFull] = useState<BoardProject | null | undefined>(undefined);
  const today = useToday();
  useEffect(() => {
    let live = true;
    void projectDetails(boardId).then((list) => {
      if (live) setFull(list ? (list.find((p) => p.id === projectId) ?? null) : null);
    });
    return () => {
      live = false;
    };
  }, [boardId, projectId]);
  if (!project) return null;
  const prog = projectProgress(full?.progress);
  const description = full?.description.trim() ?? '';
  return (
    <div className="flex w-64 max-w-full flex-col gap-1.5 px-1 py-0.5 text-caption" data-testid="project-card">
      <span className="flex min-w-0 items-center gap-1.5 text-control font-medium text-fg">
        <ProjectIcon status={project.status} size={16} />
        <span className="min-w-0 truncate">{project.name}</span>
      </span>
      {description ? <span className="line-clamp-2 whitespace-pre-line break-words text-muted">{description}</span> : null}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1">
        <dt className="text-faint">{t('projects.status')}</dt>
        <dd className="truncate text-fg">{t(projectStatusLabel(project.status))}</dd>
        <dt className="text-faint">{t('projects.lead')}</dt>
        <dd className="min-w-0">{project.leadId ? <Lead workspaceId={workspaceId} userId={project.leadId} /> : <span className="text-muted">{t('projects.noLead')}</span>}</dd>
        {project.targetOn ? (
          <>
            <dt className="text-faint">{t('projects.targetOn')}</dt>
            <dd className="truncate text-fg">{formatDue(project.targetOn, today)}</dd>
          </>
        ) : null}
        <dt className="text-faint">{t('projects.progress')}</dt>
        <dd className="flex min-w-0 items-center gap-2">
          {full === undefined ? (
            <Spinner className="size-3.5" />
          ) : full === null ? (
            <span className="text-muted">—</span>
          ) : (
            <>
              <span role="progressbar" aria-label={t('projects.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={prog.percent} className="relative h-1 w-12 shrink-0 overflow-hidden rounded-full bg-[var(--color-fill)]">
                <span className="absolute inset-y-0 left-0 rounded-full bg-accent-strong" style={{ width: `${prog.percent}%` }} />
              </span>
              <span className="whitespace-nowrap tabular-nums text-fg" data-testid="project-card-progress">
                {t('projects.progressValue', { percent: prog.percent, done: prog.done, total: prog.total })}
              </span>
            </>
          )}
        </dd>
      </dl>
    </div>
  );
}

function Lead({ workspaceId, userId }: { workspaceId: string; userId: string }): ReactNode {
  const name = useMemberName(workspaceId, userId);
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-fg">
      <MemberAvatar workspaceId={workspaceId} userId={userId} size={16} />
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}
