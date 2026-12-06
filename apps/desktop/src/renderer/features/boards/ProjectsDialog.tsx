import { BoardProjectStatus, WorkspaceRole, type BoardProject } from '@calaba/protocol';
import { Pencil, Pin, PinOff, Plus } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { confirmAction } from '../../components/Confirm';
import { Button, Field, IconButton, Input, Modal, Select, Spinner, TextArea, Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { PROJECT_STATUSES, datesValid, projectClosed, projectProgress, projectStatusLabel, withDetails } from '../../lib/boards/projects';
import { createProject, deleteProject, listProjects, openProjectScreen, setProjectFavorite, updateProject, useProjectPinned } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { memberName, useWorkspaces } from '../../stores/workspaces';
import { nameOf } from '../people/members';
import { DateMenu, MemberAvatar, useToday } from './menus';
import { mayEditBoardItems } from './model';
import { ProjectStatusButton } from './ProjectScreen';
import { useBoardScoped } from './useTaskPerms';
import { formatDue } from './visuals';

const NO_PROJECTS: readonly BoardProject[] = [];
const NAME_MAX = 80;
const DESCRIPTION_MAX = 10_000;

/**
 * «Проекты» of a board (ADR-0175 §9): the list with status, lead, dates and progress; a row opens
 * the project's screen (ADR-0184 §B) over the board. With EDIT_TASKS — create, edit, delete (the
 * editor replaces the list in the same sheet, like «Формы») and pin to the column's «Проекты»
 * group. Rows come from Board.projects (kept current by BOARD_UPDATE); description and progress
 * from GET …/projects, refetched whenever the board's list changes.
 */
export function ProjectsDialog({ boardId, workspaceId, onClose }: { boardId: string; workspaceId: string; onClose: () => void }): ReactNode {
  const live = useBoards(useShallow((s) => s.boards[boardId]?.projects ?? NO_PROJECTS));
  const perms = useBoards((s) => s.boards[boardId]?.permissions);
  const scoped = useBoardScoped(boardId);
  const canEdit = mayEditBoardItems(perms) && !scoped;
  const [details, setDetails] = useState<BoardProject[] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState<BoardProject | 'new'>();
  useEffect(() => {
    const ac = new AbortController();
    void listProjects(boardId, ac.signal).then((list) => {
      if (ac.signal.aborted) return;
      if (list) setDetails(list);
      setLoaded(true);
    });
    return () => ac.abort();
  }, [boardId, live]);
  const rows = useMemo(() => withDetails(live, details), [live, details]);
  const open = useCallback(
    (id: string) => {
      openProjectScreen(workspaceId, boardId, id);
      onClose();
    },
    [boardId, workspaceId, onClose],
  );
  const edit = useCallback((p: BoardProject) => setEditing(p), []);
  if (editing)
    return (
      <ProjectEditor
        boardId={boardId}
        workspaceId={workspaceId}
        existing={editing === 'new' ? undefined : (rows.find((p) => p.id === editing.id) ?? editing)}
        onDone={() => setEditing(undefined)}
      />
    );
  return (
    <Modal
      open
      onClose={onClose}
      title={t('projects.title')}
      medium
      footer={
        // The empty state carries its own «Новый проект» — no twin in the footer while there are no rows.
        canEdit && rows.length > 0 ? (
          <Button onClick={() => setEditing('new')} data-testid="project-new">
            <Plus className="size-4" aria-hidden />
            {t('projects.new')}
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-1" data-testid="projects-dialog">
        {!rows.length && !loaded ? <Spinner className="mx-auto my-6" /> : null}
        {!rows.length && loaded ? (
          <div className="flex flex-col items-center gap-3 py-6" data-testid="projects-empty">
            <p className="text-center text-body text-muted">{t(canEdit ? 'projects.emptyEditor' : 'projects.empty')}</p>
            {canEdit ? (
              <Button onClick={() => setEditing('new')} data-testid="projects-empty-new">
                <Plus className="size-4" aria-hidden />
                {t('projects.new')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {rows.map((p) => (
          <ProjectRow key={p.id} project={p} boardId={boardId} workspaceId={workspaceId} canEdit={canEdit} onOpen={open} onEdit={edit} />
        ))}
      </div>
    </Modal>
  );
}

const ProjectRow = memo(function ProjectRow({
  project: p,
  boardId,
  workspaceId,
  canEdit,
  onOpen,
  onEdit,
}: {
  project: BoardProject;
  boardId: string;
  workspaceId: string;
  canEdit: boolean;
  onOpen: (id: string) => void;
  onEdit: (p: BoardProject) => void;
}): ReactNode {
  const today = useToday();
  const prog = projectProgress(p.progress);
  const closed = projectClosed(p.status);
  const pinned = useProjectPinned(p.id);
  const overdue = !closed && !!p.targetOn && p.targetOn < today;
  const dates = p.startOn || p.targetOn ? `${p.startOn ? formatDue(p.startOn, today) : '…'} → ${p.targetOn ? formatDue(p.targetOn, today) : '…'}` : '';
  return (
    <div className="group flex items-start gap-1 rounded-[var(--radius-row)] hover:bg-hover" data-testid="project-row">
      {/* Round 5: the same status glyph+menu as everywhere; the row opens the project by the name. */}
      <span className="mt-2 pl-1">
        <ProjectStatusButton boardId={boardId} project={p} canEdit={canEdit} size={14} testId="dialog-project-status" />
      </span>
      <button type="button" onClick={() => onOpen(p.id)} className="flex min-w-0 flex-1 flex-col gap-1 px-2 py-2 text-left" title={t('projects.openHint')}>
        <span className="flex min-w-0 items-center gap-2">
          <span className={cx('min-w-0 truncate text-body font-medium', closed && 'text-muted')}>{p.name}</span>
          <span className="shrink-0 text-caption text-muted">{t(projectStatusLabel(p.status))}</span>
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted">
          {p.leadId ? (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <MemberAvatar workspaceId={workspaceId} userId={p.leadId} size={16} />
              <span className="truncate">{memberName(workspaceId, p.leadId)}</span>
            </span>
          ) : null}
          {dates ? <span className={cx('tabular-nums', overdue && 'text-danger-text')}>{dates}</span> : null}
          {p.progress ? (
            <span className="inline-flex items-center gap-2">
              <span
                role="progressbar"
                aria-label={t('projects.progress')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={prog.percent}
                className="relative h-1 w-20 overflow-hidden rounded-full bg-[var(--color-fill)]"
              >
                <span className="absolute inset-y-0 left-0 rounded-full bg-accent-strong" style={{ width: `${prog.percent}%` }} />
              </span>
              <span className="tabular-nums" data-testid="project-progress">
                {t('projects.progressValue', { percent: prog.percent, done: prog.done, total: prog.total })}
              </span>
            </span>
          ) : null}
        </span>
      </button>
      <Tip label={pinned ? t('projects.unpin') : t('projects.pin')}>
        <IconButton
          label={pinned ? t('projects.unpinNamed', { name: p.name }) : t('projects.pinNamed', { name: p.name })}
          aria-pressed={pinned}
          className={cx('mr-0.5 mt-1.5 shrink-0', pinned && 'text-warn')}
          onClick={() => void setProjectFavorite(boardId, p.id, !pinned)}
          data-testid="project-pin"
        >
          {pinned ? <PinOff className="size-3.5" aria-hidden /> : <Pin className="size-3.5" aria-hidden />}
        </IconButton>
      </Tip>
      {canEdit ? (
        <IconButton label={t('projects.edit')} className="mr-1 mt-1.5 shrink-0" onClick={() => onEdit(p)} data-testid="project-edit">
          <Pencil className="size-3.5" aria-hidden />
        </IconButton>
      ) : null}
    </div>
  );
});

/** Create or edit one project; «Удалить» with a confirmation. Back to the list on save / cancel;
 * `onDone` receives the freshly created project (create only) — the caller may open its screen. */
export function ProjectEditor({ boardId, workspaceId, existing, onDone }: { boardId: string; workspaceId: string; existing: BoardProject | undefined; onDone: (created?: BoardProject) => void }): ReactNode {
  const [name, setName] = useState(existing?.name ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [status, setStatus] = useState<BoardProjectStatus>(existing?.status || BoardProjectStatus.BACKLOG);
  const [leadId, setLeadId] = useState(existing?.leadId ?? '');
  const [startOn, setStartOn] = useState(existing?.startOn ?? '');
  const [targetOn, setTargetOn] = useState(existing?.targetOn ?? '');
  const [busy, setBusy] = useState(false);
  const today = useToday();
  const members = useWorkspaces((s) => s.byId[workspaceId]?.members);
  const people = useMemo(
    () =>
      Object.values(members ?? {})
        .filter((m) => m.user && m.role !== WorkspaceRole.GUEST)
        .map((m) => ({ id: m.user?.id ?? '', name: nameOf(m) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [members],
  );
  const datesOk = datesValid(startOn, targetOn);
  const valid = !!name.trim() && datesOk;
  const save = async (): Promise<void> => {
    if (!valid || busy) return;
    setBusy(true);
    const n = name.trim();
    if (existing) {
      const ok = await updateProject(boardId, existing.id, {
        ...(n !== existing.name ? { name: n } : {}),
        // The board's copy has no description: send it only when the GET's text is known and changed.
        ...(description !== existing.description ? { description } : {}),
        ...(status !== existing.status ? { status } : {}),
        ...(leadId !== existing.leadId ? { leadId } : {}),
        ...(startOn !== existing.startOn ? { startOn } : {}),
        ...(targetOn !== existing.targetOn ? { targetOn } : {}),
      });
      setBusy(false);
      if (ok) onDone();
      return;
    }
    const board = await createProject(boardId, { name: n, description, status, leadId, startOn, targetOn });
    setBusy(false);
    if (board) onDone([...board.projects].find((x) => x.name === n));
  };
  const remove = async (): Promise<void> => {
    if (!existing) return;
    if (!(await confirmAction(t('projects.deleteTitle', { name: existing.name }), t('projects.deleteText'), t('common.delete')))) return;
    if (await deleteProject(boardId, existing.id)) onDone();
  };
  const dateBtn = 'inline-flex h-8 w-full items-center rounded-[var(--radius-control)] border border-line bg-elev px-2.5 text-left text-control data-[state=open]:border-[var(--color-focus)]';
  return (
    <Modal
      open
      onClose={() => onDone()}
      medium
      title={existing ? t('projects.editTitle') : t('projects.newTitle')}
      footer={
        <>
          {existing ? (
            <Button variant="destructive" className="mr-auto" onClick={() => void remove()} data-testid="project-delete">
              {t('common.delete')}
            </Button>
          ) : null}
          <Button variant="secondary" onClick={() => onDone()}>
            {t('common.cancel')}
          </Button>
          <Button disabled={!valid} busy={busy} onClick={() => void save()} data-testid="project-save">
            {existing ? t('common.save') : t('common.create')}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        data-testid="project-editor"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Field label={t('projects.name')}>
          <Input value={name} maxLength={NAME_MAX} autoFocus onChange={(e) => setName(e.target.value)} placeholder={t('projects.namePlaceholder')} data-testid="project-name" />
        </Field>
        <Field label={t('projects.description')}>
          <TextArea value={description} maxLength={DESCRIPTION_MAX} rows={4} onChange={(e) => setDescription(e.target.value)} placeholder={t('projects.descriptionPlaceholder')} />
        </Field>
        <div className="grid grid-cols-2 gap-3 mobile:grid-cols-1">
          <Field label={t('projects.status')}>
            <Select value={String(status)} onChange={(e) => setStatus(PROJECT_STATUSES.find((x) => String(x) === e.target.value) ?? BoardProjectStatus.BACKLOG)} data-testid="project-status">
              {PROJECT_STATUSES.map((s) => (
                <option key={s} value={String(s)}>
                  {t(projectStatusLabel(s))}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('projects.lead')}>
            <Select value={leadId} onChange={(e) => setLeadId(e.target.value)} data-testid="project-lead">
              <option value="">{t('projects.noLead')}</option>
              {leadId && !people.some((p) => p.id === leadId) ? <option value={leadId}>{memberName(workspaceId, leadId)}</option> : null}
              {people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('projects.startOn')}>
            <DateMenu value={startOn} onPick={setStartOn} title={t('projects.startOn')}>
              <button type="button" className={cx(dateBtn, !startOn && 'text-muted')} data-testid="project-start">
                {startOn ? formatDue(startOn, today) : t('boards.setDate')}
              </button>
            </DateMenu>
          </Field>
          <Field label={t('projects.targetOn')} error={datesOk ? null : t('projects.err.dates')}>
            <DateMenu value={targetOn} onPick={setTargetOn} title={t('projects.targetOn')}>
              <button type="button" className={cx(dateBtn, !targetOn && 'text-muted')} data-testid="project-target">
                {targetOn ? formatDue(targetOn, today) : t('boards.setDate')}
              </button>
            </DateMenu>
          </Field>
        </div>
      </form>
    </Modal>
  );
}
