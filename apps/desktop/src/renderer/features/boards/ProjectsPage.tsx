import * as Dropdown from '../../components/radix/dropdown-menu';
import { ChevronDown, ChevronRight, Ellipsis, Pencil, Pin, PinOff, Plus } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { BoardProjectStatus, type BoardProject } from '@calaba/protocol';
import { Button, cx } from '../../components/ui';
import { t } from '../../i18n';
import { PROJECT_STATUSES, projectClosed, projectProgress, projectStatusLabel, withDetails } from '../../lib/boards/projects';
import { listProjects, openProjectScreen, setProjectFavorite, updateProject, useProjectPinned } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { useBoardsUi } from '../../stores/boardsUi';
import { memberName } from '../../stores/workspaces';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';
import { MemberAvatar, useToday } from './menus';
import { mayEditBoardItems } from './model';
import { ProjectEditor } from './ProjectsDialog';
import { ProjectStatusButton } from './ProjectScreen';
import { ProjectIcon } from './ProjectIcon';
import { useBoardScoped } from './useTaskPerms';
import { formatDue } from './visuals';

const NO_PROJECTS: readonly BoardProject[] = [];

/**
 * The «Проекты» page of a board (ADR-0184 addendum 2026-12-06; CBF-263 rounds 2–3): the fourth
 * view of the board — every project as a row in status groups, the way a project table reads.
 * The name search and «+ Новый проект» live in the title row above (one search, one accent); no
 * count line of its own (round 3 — the status groups already carry their counts). A row opens
 * the project's screen, its ⋯ edits, pins to the column; a drag reorders the board's projects
 * (the global position — the status groups stay, each keeps its slice of the order). Rows come
 * from Board.projects (kept current by BOARD_UPDATE); description and progress from GET
 * …/projects, refetched whenever the board's list changes.
 */
export function ProjectsPage({ boardId, workspaceId }: { boardId: string; workspaceId: string }): ReactNode {
  const live = useBoards(useShallow((s) => s.boards[boardId]?.projects ?? NO_PROJECTS));
  const perms = useBoards((s) => s.boards[boardId]?.permissions);
  const scoped = useBoardScoped(boardId);
  const canEdit = mayEditBoardItems(perms) && !scoped;
  const [details, setDetails] = useState<readonly BoardProject[] | null>(null);
  const [editing, setEditing] = useState(false);
  const query = useBoardsUi((s) => s.projectQuery[boardId] ?? '');
  useEffect(() => {
    const ac = new AbortController();
    void listProjects(boardId, ac.signal).then((list) => {
      if (!ac.signal.aborted && list) setDetails(list);
    });
    return () => ac.abort();
  }, [boardId, live]);
  const rows = useMemo(() => withDetails(live, details), [live, details]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? rows.filter((p) => p.name.toLowerCase().includes(q)) : rows;
  }, [rows, query]);
  const groups = useMemo(() => PROJECT_STATUSES.map((status) => ({ status, list: shown.filter((p) => p.status === status) })), [shown]);

  // The row drag (round 3): the same mechanic as the boards column — a press that moves past
  // 5 px becomes a drag (a click still opens), an accent line marks the drop, the drop writes the
  // project's global position (PATCH; the server reorders, the groups keep their slices).
  const scroller = useRef<HTMLDivElement>(null);
  const press = useRef<{ id: string; x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [line, setLine] = useState<number | null>(null);
  const dropAt = useCallback(
    (clientY: number): { id: string; before: boolean } | null => {
      const el = scroller.current;
      if (!el) return null;
      for (const row of [...el.querySelectorAll<HTMLElement>('[data-project-page-row]')]) {
        const r = row.getBoundingClientRect();
        if (clientY >= r.top && clientY <= r.bottom) return { id: row.dataset.projectPageRow ?? '', before: clientY < r.top + r.height / 2 };
      }
      return null;
    },
    [],
  );
  const onRowPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>, id: string) => {
    if (e.button !== 0) return;
    press.current = { id, x: e.clientX, y: e.clientY };
  }, []);
  useEffect(() => {
    const move = (e: PointerEvent): void => {
      const p = press.current;
      if (!p) return;
      if (!drag && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 5) return;
      if (!drag) setDrag(p.id);
      const at = dropAt(e.clientY);
      const el = scroller.current;
      if (!el || !at) {
        setLine(null);
        return;
      }
      const row = el.querySelector<HTMLElement>(`[data-project-page-row="${at.id}"]`);
      if (!row) {
        setLine(null);
        return;
      }
      const r = row.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      setLine((at.before ? r.top : r.bottom) - box.top + el.scrollTop - 2);
    };
    const up = (e: PointerEvent): void => {
      const p = press.current;
      press.current = null;
      if (!p || !drag) return;
      const at = dropAt(e.clientY);
      setDrag(null);
      setLine(null);
      if (!at || at.id === p.id) return;
      // The insert index among all of the board's projects (the drag runs over the filtered
      // view, the position lands in the full order): the target's place, +1 when dropping below
      // it or moving something from above past it.
      const ids = rows.map((x) => x.id);
      const target = ids.indexOf(at.id);
      const from = ids.indexOf(p.id);
      if (target < 0 || from < 0) return;
      const position = target + (at.before || from < target ? 0 : 1);
      if (position === from || position === from + 1) return; // a no-op drop
      void updateProject(boardId, p.id, { position });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [drag, dropAt, rows, boardId]);
  // A finished drag must not open the row's screen: the click that follows the pointerup dies here.
  const onClickCapture = useCallback((e: ReactMouseEvent) => {
    if (drag) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, [drag]);

  return (
    <div ref={scroller} className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto" data-testid="projects-page" onClickCapture={onClickCapture}>
      {/* A created project opens in its screen at once (round 3): that is what «+» was for. */}
      {editing ? (
        <ProjectEditor
          boardId={boardId}
          workspaceId={workspaceId}
          existing={undefined}
          onDone={(created) => {
            setEditing(false);
            if (created) openProjectScreen(workspaceId, boardId, created.id);
          }}
        />
      ) : null}
      {!rows.length ? (
        <div className="flex flex-col items-center gap-3 p-12 text-center" data-testid="projects-page-empty">
          <p className="text-body text-muted">{t(canEdit ? 'projects.emptyEditor' : 'projects.empty')}</p>
          {canEdit ? (
            <Button onClick={() => setEditing(true)} data-testid="projects-page-empty-new">
              <Plus className="size-4" aria-hidden />
              <span>{t('projects.new')}</span>
            </Button>
          ) : null}
        </div>
      ) : !shown.length ? (
        <p className="px-4 py-8 text-center text-body text-muted" data-testid="projects-page-nomatch">
          {t('projects.noMatch')}
        </p>
      ) : (
        groups.map(({ status, list }) => (list.length ? <StatusGroup key={status} status={status} boardId={boardId} workspaceId={workspaceId} projects={list} canEdit={canEdit} dragging={drag} onRowPointerDown={canEdit ? onRowPointerDown : undefined} /> : null))
      )}
      {line !== null ? <div aria-hidden className="pointer-events-none absolute inset-x-4 z-10 h-0.5 rounded-full bg-accent" style={{ top: line }} /> : null}
    </div>
  );
}

/** One status group of the page: the label with the count, collapsible; a finished group starts folded. */
const StatusGroup = memo(function StatusGroup({ status, boardId, workspaceId, projects, canEdit, dragging, onRowPointerDown }: { status: BoardProjectStatus; boardId: string; workspaceId: string; projects: readonly BoardProject[]; canEdit: boolean; dragging: string | null; onRowPointerDown?: ((e: ReactPointerEvent<HTMLDivElement>, id: string) => void) | undefined }): ReactNode {
  const [open, setOpen] = useState(!projectClosed(status));
  return (
    <section className="px-4 mobile:px-2" data-testid="projects-group">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex h-10 w-full items-center gap-2 rounded-[var(--radius-row)] px-2 text-left text-caption font-medium text-muted hover:text-fg"
        data-testid="projects-group-header"
      >
        <ChevronDown className={cx('size-3.5 shrink-0 transition-transform duration-[var(--motion-fast)]', !open && '-rotate-90')} strokeWidth={2.25} aria-hidden />
        <ProjectIcon status={status} size={14} />
        <span>{t(projectStatusLabel(status))}</span>
        <span className="tabular-nums text-faint" data-testid="projects-group-count">
          {projects.length}
        </span>
      </button>
      {open ? (
        <div className="flex flex-col pb-2">
          {projects.map((p) => (
            <ProjectPageRow key={p.id} project={p} boardId={boardId} workspaceId={workspaceId} canEdit={canEdit} dragging={dragging === p.id} onPointerDown={onRowPointerDown ? (e) => onRowPointerDown(e, p.id) : undefined} />
          ))}
        </div>
      ) : null}
    </section>
  );
});

/**
 * A row of the page: the status glyph, the name over the description's first line, the lead, the
 * dates, the progress «N из M» with its bar; a click opens the project's screen, ⋯ — edit and
 * pin. On the phone the meta wraps under the name.
 */
const ProjectPageRow = memo(function ProjectPageRow({ project: p, boardId, workspaceId, canEdit, dragging, onPointerDown }: { project: BoardProject; boardId: string; workspaceId: string; canEdit: boolean; dragging: boolean; onPointerDown?: ((e: ReactPointerEvent<HTMLDivElement>) => void) | undefined }): ReactNode {
  const today = useToday();
  const prog = projectProgress(p.progress);
  const closed = projectClosed(p.status);
  const overdue = !closed && !!p.targetOn && p.targetOn < today;
  const pinned = useProjectPinned(p.id);
  const [menu, setMenu] = useState(false);
  const [edit, setEdit] = useState(false);
  const open = (): void => openProjectScreen(workspaceId, boardId, p.id);
  const dates = p.startOn || p.targetOn ? `${p.startOn ? formatDue(p.startOn, today) : '…'} → ${p.targetOn ? formatDue(p.targetOn, today) : '…'}` : '';
  return (
    <>
      {edit ? <ProjectEditor boardId={boardId} workspaceId={workspaceId} existing={p} onDone={() => setEdit(false)} /> : null}
      <div
        onPointerDown={onPointerDown}
        className={cx(
          'group/pr flex items-center gap-3 rounded-[var(--radius-row)] px-2 py-2 hover:bg-hover mobile:flex-col mobile:items-stretch mobile:gap-1.5',
          closed && 'opacity-75',
          dragging && 'opacity-40',
          onPointerDown && 'cursor-grab touch-none',
        )}
        data-project-page-row={p.id}
        data-testid="project-page-row"
      >
        {/* Round 5: the row's first element is the status glyph with its menu — the same pattern
            the project screen's title and a task's status row have; the name follows at once. */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ProjectStatusButton boardId={boardId} project={p} canEdit={canEdit} testId="page-project-status" />
          <button type="button" onClick={open} className="flex min-w-0 flex-1 flex-col text-left" data-testid="project-page-open">
            <span className="min-w-0">
              <span className={cx('block truncate text-body font-medium', closed ? 'text-muted' : 'text-fg')}>{p.name}</span>
              {p.description ? <span className="block truncate text-caption text-faint">{p.description}</span> : null}
            </span>
          </button>
        </div>
        <span className="flex shrink-0 items-center gap-3 text-caption text-muted mobile:justify-between">
          {p.leadId ? (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <MemberAvatar workspaceId={workspaceId} userId={p.leadId} size={18} />
              <span className="hidden max-w-32 truncate lg:inline">{memberName(workspaceId, p.leadId)}</span>
            </span>
          ) : null}
          {dates ? <span className={cx('whitespace-nowrap tabular-nums', overdue && 'text-danger-text')}>{dates}</span> : null}
          <span className="inline-flex items-center gap-2">
            <span role="progressbar" aria-label={t('projects.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={prog.percent} className="relative h-1 w-14 overflow-hidden rounded-full bg-[var(--color-fill)]">
              <span className="absolute inset-y-0 left-0 rounded-full bg-accent-strong" style={{ width: `${prog.percent}%` }} />
            </span>
            <span className="w-14 text-right tabular-nums" data-testid="project-page-progress">
              {t('projects.progressCount', { done: prog.done, total: prog.total })}
            </span>
          </span>
          <Dropdown.Root modal={false} open={menu} onOpenChange={setMenu}>
            <Dropdown.Trigger asChild>
              <button
                type="button"
                data-row-menu
                aria-label={t('projects.rowMenu', { name: p.name })}
                className={cx(
                  'grid size-6 shrink-0 place-items-center rounded-[var(--radius-icon)] text-muted hover:bg-hover hover:text-fg focus-visible:opacity-100 mobile:size-11',
                  menu ? 'opacity-100' : 'opacity-0 group-hover/pr:opacity-100 mobile:opacity-100',
                )}
                data-testid="project-page-more"
              >
                <Ellipsis className="size-4 mobile:size-5" aria-hidden />
              </button>
            </Dropdown.Trigger>
            <Dropdown.Portal>
              <Dropdown.Content className={menuBox} sideOffset={4} align="end" collisionPadding={16} data-testid="project-page-menu">
                <Dropdown.Item className={menuItem} onSelect={open} data-testid="project-page-open-item">
                  <ChevronRight className="size-4" aria-hidden /> {t('projects.open')}
                </Dropdown.Item>
                {canEdit ? (
                  <Dropdown.Item className={menuItem} onSelect={() => setEdit(true)} data-testid="project-page-edit">
                    <Pencil className="size-4" aria-hidden /> {t('projects.edit')}
                  </Dropdown.Item>
                ) : null}
                <Dropdown.Separator className={menuSeparator} />
                <Dropdown.Item className={menuItem} onSelect={() => void setProjectFavorite(boardId, p.id, !pinned)} data-testid="project-page-pin">
                  {pinned ? <PinOff className="size-4" aria-hidden /> : <Pin className="size-4" aria-hidden />}
                  {pinned ? t('projects.unpin') : t('projects.pin')}
                </Dropdown.Item>
              </Dropdown.Content>
            </Dropdown.Portal>
          </Dropdown.Root>
        </span>
      </div>
    </>
  );
});
