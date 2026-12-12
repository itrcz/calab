import * as ContextMenu from '../../components/radix/context-menu';
import { BoardFeature, BoardProjectStatus, type Task, BoardStatusType, TaskApprovalState } from '@calaba/protocol';
import { AppWindow, CalendarClock, ChevronDown, ChevronRight, Copy, CopyPlus, Diamond, GitFork, Link2, ListChecks, MessageSquare, Paperclip, Archive, UserPlus, SquareArrowOutUpRight, UserRound } from 'lucide-react';
import { memo, useCallback, useMemo, useState, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { blockedStatusIds } from '../../lib/boards/approvals';
import { addAssignee, draftsOf, toggleAssignee } from '../../lib/boards/assignees';
import { matchTask, type FilterState, type MatchCtx } from '../../lib/boards/filter';
import { archiveTask, copyTaskKey, copyTaskLink, duplicateTask, openProjectScreen, pickStatus, setAssignees, updateTask } from '../../services/boards';
import { featureOn } from '../../lib/boards/features';
import { checklistProgress, milestoneChipOf, useBoards } from '../../stores/boards';
import { prefsOf, useBoardsUi, type CardMenu } from '../../stores/boardsUi';
import { myUserId } from '../../stores/session';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';
import { DRAG_USER, dragKind } from '../calendar/dragState';
import { ApprovalTag } from './Approvals';
import { GitBadge } from './GitLinks';
import { ProjectIcon } from './ProjectIcon';
import { AssigneeStack } from './AssigneeStack';
import { LabelsOverflow, stopClick } from './LabelsOverflow';
import { MARK_KINDS, MarkAsPicker, type MarkKind } from './MarkAsMenu';
import { useTaskAux } from '../../lib/newTab';
import { openInTab, tabClick } from './TaskTabs';
import { AssigneeMenu, DateMenu, LabelMenu, MemberAvatar, PriorityMenu, StatusMenu, useToday } from './menus';
import { StatusSpansTip } from './StatusSpansTip';
import { doneType, hasBit, mayArchiveTask, mayEditTask, subtaskIdsOf, CREATE_TASKS, MANAGE_BOARD } from './model';
import { PRIORITY_LABEL, PriorityIcon, StatusIcon, formatDue, isOverdue, PRIORITIES } from './visuals';
import { chordLabel, BOARD_HOTKEYS, type BoardHotkeyId } from './hotkeys';
import { IS_MAC } from '../../services/hotkeys';
import { useDisabledFeatures, useFeatureOn, useMatchCtx } from './useBoardView';
import { UnreadDot } from './UnreadDot';
import { useBoardScoped, useTaskPerms } from './useTaskPerms';
import { asEnum } from '../../lib/enums';

/** A label dragged onto a card (from the panel / settings): the card gets it. */
export const DRAG_LABEL = 'application/x-calab-label';

const keyOf = (id: BoardHotkeyId): string => {
  const c = BOARD_HOTKEYS.find((h) => h.id === id)?.chords[0];
  return c ? chordLabel(c, IS_MAC) : '';
};

/**
 * A kanban card (ADR-0042 §5, owner: «элементы разные кликабельные»): key, status glyph,
 * title (2 lines), labels, priority, due date (red when overdue), assignees (lead first, with a
 * dot; tooltip «Имя — за что отвечает»), subtask / comment counters. The subtask counter opens
 * the subtasks' list inside the card (CBF-277: subtask cards are not drawn on the kanban).
 * Every element opens its menu in place without opening the task; a click elsewhere opens the
 * task panel. Memo, selects its own task by id: a TASK_UPDATE re-renders this card only.
 */
export const TaskCard = memo(function TaskCard({
  id,
  workspaceId,
  boardId,
  dragging = false,
  onPointerDownCapture,
}: {
  id: string;
  workspaceId: string;
  boardId: string;
  /** The card is the source of a drag (faded; the overlay moves). */
  dragging?: boolean;
  onPointerDownCapture?: (e: React.PointerEvent) => void;
}): ReactNode {
  const task = useBoards((s) => s.tasks[id]);
  const perms = useTaskPerms(task);
  const scoped = useBoardScoped(boardId);
  const statusType = useBoards((s) => (task ? s.boards[boardId]?.statuses.find((x) => x.id === task.statusId)?.type : undefined));
  const statusColor = useBoards((s) => (task ? (s.boards[boardId]?.statuses.find((x) => x.id === task.statusId)?.color ?? 0) : 0));
  const statusIcon = useBoards((s) => (task ? (s.boards[boardId]?.statuses.find((x) => x.id === task.statusId)?.icon ?? '') : ''));
  const blocked = useBlockedStatuses(task, boardId);
  const focused = useBoardsUi((s) => s.focused === id);
  const selected = useBoardsUi((s) => !!s.selected[id]);
  const open = useBoardsUi((s) => s.taskId === id);
  // A hotkey menu (S, A, P…) goes to the open task's view, not to its card underneath.
  const menuReq = useBoardsUi((s) => (s.menu?.taskId === id && !s.taskId ? s.menu : null));
  const today = useToday();
  // Board features (ADR-0058 §3): the board's array, stable until BOARD_UPDATE.
  const disabled = useDisabledFeatures(boardId);
  const [dropOver, setDropOver] = useState(false);
  // CBF-277: the subtask list expands inside the card; local state — a card remembers it while
  // it stays mounted (a hidden column or a filter change unmounts it and it starts folded).
  const [subsOpen, setSubsOpen] = useState(false);
  const me = myUserId();

  const onClick = useCallback(
    (e: MouseEvent) => {
      const ui = useBoardsUi.getState();
      if (tabClick(id, e, workspaceId, boardId)) return;
      if (e.shiftKey || e.metaKey || e.ctrlKey) {
        // No selection without a bulk bar on a scoped board (ADR-0059).
        if (useBoards.getState().boards[boardId]?.taskScoped) return;
        ui.toggleSelected(id);
        ui.setFocused(id);
        return;
      }
      ui.clearSelection();
      ui.setFocused(id);
      ui.openTask(id);
    },
    [id, boardId, workspaceId],
  );

  const aux = useTaskAux(task?.key);
  if (!task) return null;
  const on = (f: BoardFeature): boolean => featureOn(disabled, f);
  const canEdit = mayEditTask(task, perms, me);
  const manage = !scoped && hasBit(perms, MANAGE_BOARD); // ADR-0108: may move past an incomplete approval
  const done = doneType(statusType);
  const overdue = isOverdue(task.dueOn, today, done);

  // Native drops: a member → assignee, a label → label (owner: «участника … на карточку»).
  const onDragOver = (e: DragEvent): void => {
    if (!canEdit) return;
    const kind = dragKind(e.dataTransfer);
    if (kind === 'user' || (on(BoardFeature.LABELS) && e.dataTransfer.types.includes(DRAG_LABEL))) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!dropOver) setDropOver(true);
    }
  };
  const onDrop = (e: DragEvent): void => {
    setDropOver(false);
    const userId = e.dataTransfer.getData(DRAG_USER);
    const labelId = e.dataTransfer.getData(DRAG_LABEL);
    if (!userId && !labelId) return;
    e.preventDefault();
    if (userId) void setAssignees(id, addAssignee(draftsOf(task.assignees), userId));
    if (labelId && !task.labelIds.includes(labelId)) void updateTask(id, { labelIds: [...task.labelIds, labelId] });
  };

  const menuOpen = (kind: CardMenu): { open?: boolean; onOpenChange?: (v: boolean) => void } => ({
    // A click goes through the store too (CBF-252): the status tip steps aside for its menu, and
    // the click and the hotkey share one path.
    open: menuReq?.kind === kind,
    onOpenChange: (v: boolean) => {
      const ui = useBoardsUi.getState();
      if (v) ui.openMenu(id, kind);
      else ui.closeMenu();
    },
  });

  const stop = (e: MouseEvent): void => e.stopPropagation();
  const chip = 'inline-flex h-5 max-w-full items-center gap-1 rounded-full border border-line px-1.5 text-micro text-muted transition-colors duration-[var(--motion-fast)] hover:border-[var(--color-fill-hover)] hover:text-fg';

  const card = (
    <article
      aria-label={`${task.key} ${task.title}`}
      data-open={open || undefined}
      data-testid="task-card"
      data-task={id}
      data-key={task.key}
      onClick={onClick}
      {...aux}
      onPointerDownCapture={onPointerDownCapture}
      onDragOver={onDragOver}
      onDragLeave={() => setDropOver(false)}
      onDrop={onDrop}
      className={cx(
        'group/card tap-inert relative flex cursor-default select-none flex-col gap-1.5 rounded-[var(--radius-card)] border bg-elev px-3 py-2.5 text-left transition-[border-color,opacity] duration-[var(--motion-fast)]',
        open || focused ? 'border-accent' : selected ? 'border-[color-mix(in_srgb,var(--color-accent)_60%,transparent)]' : 'border-line hover:border-[var(--color-fill-hover)]',
        selected && 'bg-[color-mix(in_srgb,var(--color-accent)_10%,var(--color-bg-elevated))]',
        dragging && 'opacity-40',
        dropOver && 'ring-2 ring-accent',
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={(e) => {
            stop(e);
            copyTaskLink(task.key);
          }}
          title={t('boards.copyLink')}
          className="min-w-0 truncate rounded-[4px] text-caption tabular-nums text-muted hover:text-fg"
          data-testid="card-key"
        >
          {task.key}
        </button>
        <UnreadDot id={id} />
        <span className="flex-1" />
        <AssigneeMenu
          workspaceId={workspaceId}
          boardId={boardId}
          value={task.assignees.map((a) => a.userId)}
          onToggle={(u) => void setAssignees(id, toggleAssignee(draftsOf(task.assignees), u))}
          onNone={() => void setAssignees(id, [])}
          align="end"
          {...menuOpen('assignee')}
        >
          <button type="button" onClick={stop} disabled={!canEdit} aria-label={t('boards.f.assignee')} className="flex shrink-0 items-center rounded-full disabled:cursor-default" data-testid="card-assignees">
            {task.assignees.length === 0 ? <UserRound className="size-4 text-faint" aria-hidden /> : <AssigneeStack workspaceId={workspaceId} assignees={task.assignees} />}
          </button>
        </AssigneeMenu>
      </div>
      <div className="flex min-w-0 items-start gap-2">
        <StatusSpansTip taskId={id}>
          <StatusMenu boardId={boardId} value={task.statusId} blocked={blocked} overridable={manage} onPick={(s) => void pickStatus(id, s, manage)} {...menuOpen('status')}>
            <button type="button" onClick={stop} disabled={!canEdit} aria-label={t('boards.f.status')} className="mt-[3px] shrink-0 rounded-full disabled:cursor-default" data-testid="card-status">
              <StatusIcon type={statusType ?? BoardStatusType.UNSPECIFIED} color={statusColor} icon={statusIcon} />
            </button>
          </StatusMenu>
        </StatusSpansTip>
        <span className={cx('line-clamp-2 min-w-0 flex-1 break-words text-control font-medium', done ? 'text-muted' : 'text-fg')} data-testid="card-title">
          {task.title}
        </span>
      </div>
      {on(BoardFeature.LABELS) ? <CardLabels task={task} boardId={boardId} canEdit={canEdit} canCreate={hasBit(perms, CREATE_TASKS) && !scoped} req={menuOpen('label')} /> : null}
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {on(BoardFeature.PRIORITY) ? (
          <PriorityMenu value={task.priority} onPick={(p) => p !== task.priority && void updateTask(id, { priority: p })} {...menuOpen('priority')}>
            <button type="button" onClick={stop} disabled={!canEdit} aria-label={`${t('boards.f.priority')}: ${t(PRIORITY_LABEL[task.priority] ?? 'boards.prio.none')}`} className={cx(chip, 'px-1')} data-testid="card-priority">
              <PriorityIcon priority={task.priority} />
            </button>
          </PriorityMenu>
        ) : null}
        {on(BoardFeature.DUE_DATE) && (task.dueOn || menuReq?.kind === 'due') ? (
          <DateMenu value={task.dueOn} onPick={(d) => void updateTask(id, { dueOn: d })} title={t('boards.f.dueOn')} {...menuOpen('due')}>
            <button type="button" onClick={stop} disabled={!canEdit} className={cx(chip, overdue && 'border-[color-mix(in_srgb,var(--color-red)_45%,transparent)] text-danger-text')} data-testid="card-due">
              <CalendarClock className="size-3" aria-hidden />
              {task.dueOn ? formatDue(task.dueOn, today) : t('boards.f.dueOn')}
            </button>
          </DateMenu>
        ) : null}
        {on(BoardFeature.APPROVALS) ? <ApprovalTag id={id} /> : null}
        {on(BoardFeature.SUBTASKS) && task.subtaskCount > 0 ? (
          // CBF-277: the counter opens the subtasks' list inside the card (no subtask cards on the
          // kanban). It stays tappable inside the one-target card on a phone; a 20 px chip — the
          // compact-target marker keeps the phone invariant quiet (docs/08 «Размеры контролов»).
          <button
            type="button"
            onClick={(e) => {
              stop(e);
              setSubsOpen((v) => !v);
            }}
            aria-expanded={subsOpen}
            aria-label={t('boards.subtasks')}
            title={t('boards.subtaskProgress', { done: String(task.subtaskDone), total: String(task.subtaskCount) })}
            className={cx(chip, 'px-1.5 hover:bg-hover')}
            data-tap-live
            data-allow-small-target
            data-testid="card-subtasks"
          >
            <GitFork className="size-3" aria-hidden />
            <span className="tabular-nums">
              {task.subtaskDone}/{task.subtaskCount}
            </span>
            <ChevronDown className={cx('size-3 transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none', subsOpen && 'rotate-180')} aria-hidden />
          </button>
        ) : null}
        {on(BoardFeature.CHECKLISTS) ? <ChecklistBadge id={id} /> : null}
        {on(BoardFeature.MILESTONES) ? <MilestoneBadge id={id} /> : null}
        {on(BoardFeature.PROJECTS) ? <ProjectBadge boardId={boardId} id={id} /> : null}
        {on(BoardFeature.GIT_LINKS) ? <GitBadge id={id} /> : null}
        {on(BoardFeature.ATTACHMENTS) && task.attachmentCount > 0 ? (
          <span className="inline-flex h-5 items-center gap-1 px-1 text-micro tabular-nums text-muted" title={t('boards.files')} data-testid="card-files">
            <Paperclip className="size-3" aria-hidden />
            {task.attachmentCount}
          </span>
        ) : null}
        {on(BoardFeature.COMMENTS) && task.commentCount > 0 ? (
          <span className="inline-flex h-5 items-center gap-1 px-1 text-micro tabular-nums text-muted" title={t('boards.comments')}>
            <MessageSquare className="size-3" aria-hidden />
            {task.commentCount}
          </span>
        ) : null}
      </div>
      {subsOpen && on(BoardFeature.SUBTASKS) && task.subtaskCount > 0 ? <CardSubtasks id={id} boardId={boardId} workspaceId={workspaceId} /> : null}
    </article>
  );

  return (
    <TaskContextMenu
      task={task}
      canEdit={canEdit}
      canArchive={mayArchiveTask(task, perms, me)}
      manage={!scoped && hasBit(perms, MANAGE_BOARD)}
      markReq={menuReq?.kind === 'markSub' ? { open: true, onOpenChange: (v) => !v && useBoardsUi.getState().closeMenu() } : null}
    >
      {card}
    </TaskContextMenu>
  );
});

/**
 * The parent card's expanded subtasks (CBF-277): the loaded subtasks in board order, a compact
 * row each (status glyph, key, title, assignee), a click opens the subtask. With a filter on, a
 * subtask that matches stays bright and the rest dim — a parent kept by a matching subtask shows
 * which one kept it. Mounted only while the card is open, so its subscriptions live with it.
 */
const CardSubtasks = memo(function CardSubtasks({ id, boardId, workspaceId }: { id: string; boardId: string; workspaceId: string }): ReactNode {
  const kids = useBoards(useShallow((s) => subtaskIdsOf(s, boardId, id)));
  const filter = useBoardsUi((s) => prefsOf(s, boardId).filter);
  const ctx = useMatchCtx(boardId);
  if (kids.length === 0) return null;
  return (
    <ul className="-mx-1 flex flex-col gap-px border-t border-line pb-0.5 pt-1" data-testid="card-subtasks-list" data-allow-small-target>
      {kids.map((k) => (
        <CardSubtaskRow key={k} id={k} boardId={boardId} workspaceId={workspaceId} filter={filter} ctx={ctx} />
      ))}
    </ul>
  );
});

/** One subtask row of the expanded list: 28 px, opens the subtask; memo — reads its own task. */
const CardSubtaskRow = memo(function CardSubtaskRow({ id, boardId, workspaceId, filter, ctx }: { id: string; boardId: string; workspaceId: string; filter: FilterState; ctx: MatchCtx }): ReactNode {
  const task = useBoards((s) => s.tasks[id]);
  const status = useBoards((s) => (task ? s.boards[boardId]?.statuses.find((x) => x.id === task.statusId) : undefined));
  if (!task) return null;
  const done = doneType(status?.type);
  const matched = matchTask(task, filter, ctx);
  const dimmed = filter.conds.length > 0 && !matched;
  const assignee = task.assignees[0]?.userId ?? '';
  const open = (e: MouseEvent): void => {
    // The card underneath must not open too (the click stops at the row).
    e.stopPropagation();
    const ui = useBoardsUi.getState();
    ui.clearSelection();
    ui.setFocused(id);
    ui.openTask(id);
  };
  return (
    <li>
      <button
        type="button"
        onClick={open}
        title={`${task.key} ${task.title}`}
        data-tap-live
        data-testid="card-subtask"
        data-key={task.key}
        data-matched={filter.conds.length > 0 ? matched || undefined : undefined}
        className={cx(
          'flex h-7 min-w-0 items-center gap-1.5 rounded-[var(--radius-row)] px-1.5 text-left transition-opacity duration-[var(--motion-fast)] hover:bg-hover',
          dimmed && 'opacity-45 hover:opacity-80',
        )}
      >
        <StatusIcon type={status?.type ?? BoardStatusType.UNSPECIFIED} color={status?.color ?? 0} icon={status?.icon} />
        <span className="shrink-0 text-caption tabular-nums text-muted">{task.key}</span>
        <span className={cx('min-w-0 flex-1 truncate text-caption', done ? 'text-muted' : 'text-fg')}>{task.title}</span>
        {assignee ? <MemberAvatar workspaceId={workspaceId} userId={assignee} size={18} /> : null}
      </button>
    </li>
  );
});

/**
 * The card's checklist progress «3/7» (ADR-0058 §2, always shown when the task has items): a leaf
 * subscribed to the counters only — a tick in the panel re-renders this chip, not the card.
 */
export const ChecklistBadge = memo(function ChecklistBadge({ id, slot }: { id: string; slot?: string }): ReactNode {
  const text = useBoards((s) => checklistProgress(s, id));
  const [done, total] = text.split('/');
  const badge = text ? (
    <Tip label={t('boards.cl.tip', { done: done ?? '', total: total ?? '' })}>
      <span className="inline-flex h-5 items-center gap-1 px-1 text-micro tabular-nums text-muted" data-testid="card-checklist">
        <ListChecks className="size-3" aria-hidden />
        {text}
      </span>
    </Tip>
  ) : null;
  // `slot`: a fixed-width column cell (the list row) that stays, empty, when there are no items.
  return slot !== undefined ? <span className={slot}>{badge}</span> : badge;
});

/**
 * The card's milestones chip «◇ 2/4» (ADR-0063 §5, shown while the task has milestones): a leaf
 * with a primitive selector — a milestone change re-renders this chip, not the card.
 */
export const MilestoneBadge = memo(function MilestoneBadge({ id }: { id: string }): ReactNode {
  const text = useBoards((s) => milestoneChipOf(s, id));
  if (!text) return null;
  const [done, total] = text.split('/');
  return (
    <Tip label={t('boards.ms.chip', { done: done ?? '', total: total ?? '' })}>
      <span className="inline-flex h-5 items-center gap-1 px-1 text-micro tabular-nums text-muted" data-testid="card-milestones">
        <Diamond className="size-3" aria-hidden />
        {text}
      </span>
    </Tip>
  );
});

/**
 * The card's project chip «◐ Инфраструктура» (ADR-0175): a leaf with primitive selectors — a
 * project change or rename re-renders this chip, not the card. A click opens the project's
 * screen (ADR-0184 §B).
 */
export const ProjectBadge = memo(function ProjectBadge({ boardId, id }: { boardId: string; id: string }): ReactNode {
  const projectId = useBoards((s) => s.tasks[id]?.projectId ?? '');
  const name = useBoards((s) => (projectId ? (s.boards[boardId]?.projects.find((p) => p.id === projectId)?.name ?? '') : ''));
  const status = useBoards((s) => (projectId ? (s.boards[boardId]?.projects.find((p) => p.id === projectId)?.status ?? BoardProjectStatus.BACKLOG) : BoardProjectStatus.BACKLOG));
  const workspaceId = useBoards((s) => s.boards[boardId]?.workspaceId ?? '');
  if (!name) return null;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        if (projectId && workspaceId) openProjectScreen(workspaceId, boardId, projectId);
      }}
      title={t('projects.openHint')}
      className="inline-flex h-5 min-w-0 max-w-[10rem] items-center gap-1 rounded-full border border-line px-1.5 text-micro text-muted hover:border-[var(--color-fill-hover)] hover:text-fg"
      data-testid="card-project"
    >
      <ProjectIcon status={status} size={12} />
      <span className="truncate">{name}</span>
    </button>
  );
});

/**
 * Statuses a task waiting for approval may not go to (ADR-0049; none when the board's gate is off,
 * ADR-0160), stable while its approval state, status and the board's statuses / gate stay (the
 * status menu memoizes on it).
 */
export function useBlockedStatuses(task: Task | undefined, boardId: string): ReadonlySet<string> | undefined {
  const statuses = useBoards((s) => s.boards[boardId]?.statuses);
  const gate = useBoards((s) => s.boards[boardId]?.approvalGate);
  const state = task?.approvalState ?? 0;
  const statusId = task?.statusId ?? '';
  return useMemo(() => (statuses ? blockedStatusIds({ approvalState: asEnum(TaskApprovalState, state), statusId }, statuses, gate) : undefined), [statuses, state, statusId, gate]);
}

function CardLabels({ task, boardId, canEdit, canCreate, req }: { task: Task; boardId: string; canEdit: boolean; canCreate: boolean; req: { open?: boolean; onOpenChange?: (v: boolean) => void } }): ReactNode {
  const labels = useBoards((s) => s.boards[boardId]?.labels);
  const labelIds = task.labelIds;
  const mine = useMemo(() => (labels ?? []).filter((l) => labelIds.includes(l.id)), [labels, labelIds]);
  if (mine.length === 0 && !req.open) return null;
  const row = <LabelsOverflow labels={mine} interactive={canEdit} onClick={stopClick} data-testid="card-labels" />;
  if (!canEdit) return row;
  return (
    <LabelMenu
      boardId={boardId}
      value={labelIds}
      canCreate={canCreate}
      onToggle={(l) => void updateTask(task.id, { labelIds: labelIds.includes(l) ? labelIds.filter((x) => x !== l) : [...labelIds, l] })}
      {...req}
    >
      {row}
    </LabelMenu>
  );
}

/** Right click on a card / row: the actions of the hotkeys, with their keys. */
export function TaskContextMenu({ task, canEdit, canArchive, manage, children, markReq }: { task: Task; canEdit: boolean; canArchive: boolean; manage: boolean; children: ReactNode; markReq?: { open: boolean; onOpenChange: (v: boolean) => void } | null }): ReactNode {
  const statuses = useBoards((s) => s.boards[task.boardId]?.statuses);
  const blocked = useBlockedStatuses(task, task.boardId);
  const priority = useFeatureOn(task.boardId, BoardFeature.PRIORITY);
  const subtasksOn = useFeatureOn(task.boardId, BoardFeature.SUBTASKS);
  const relationsOn = useFeatureOn(task.boardId, BoardFeature.RELATIONS);
  const scoped = useBoardScoped(task.boardId);
  // ADR-0108: MANAGE_BOARD picks a status the approval gate holds, after a confirmation.
  const perms = useTaskPerms(task);
  const override = !scoped && hasBit(perms, MANAGE_BOARD);
  const me = myUserId();
  // «Отметить как…»: the kind chosen in this menu, or the hotkey's ⌘⇧P (a subtask of the picked task).
  const [mark, setMark] = useState<MarkKind | null>(null);
  // Key hints are for a keyboard: not on a phone (the long-press menu there).
  const kbd = (id: BoardHotkeyId): ReactNode => <span className="ml-auto pl-4 text-caption text-muted group-data-[highlighted]:text-inherit mobile:hidden">{keyOf(id)}</span>;
  const item = cx(menuItem, 'group');
  const sub = cx(menuItem, 'group data-[state=open]:not-data-[highlighted]:bg-hover');
  const canCreate = canEdit && !scoped && hasBit(perms, CREATE_TASKS);
  // One level (ADR-0042, the server refuses the rest): a subtask takes no subtask of its own, a
  // task with subtasks becomes no one's subtask, and a subtask takes no children at all.
  const markKinds = MARK_KINDS.filter((m) => (m.kind === 'subOf' ? subtasksOn && !task.subtaskCount : m.kind === 'parentOf' ? subtasksOn && !task.parentId : relationsOn));
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={cx(menuBox, 'w-60')} data-testid="task-context-menu">
          <ContextMenu.Item className={item} onSelect={() => useBoardsUi.getState().openTask(task.id)}>
            <SquareArrowOutUpRight className="size-4" aria-hidden /> {t('boards.open')}
            {kbd('open')}
          </ContextMenu.Item>
          <ContextMenu.Item className={cx(item, 'mobile:hidden')} onSelect={() => openInTab(task.id, task.workspaceId, task.boardId)} data-testid="task-open-in-tab">
            <AppWindow className="size-4" aria-hidden /> {t('boards.openInTab')}
          </ContextMenu.Item>
          {canEdit ? (
            <>
              <ContextMenu.Separator className={menuSeparator} />
              <ContextMenu.Sub>
                <ContextMenu.SubTrigger className={sub}>
                  <StatusIcon type={statuses?.find((s) => s.id === task.statusId)?.type ?? BoardStatusType.UNSPECIFIED} color={statuses?.find((s) => s.id === task.statusId)?.color ?? 0} icon={statuses?.find((s) => s.id === task.statusId)?.icon} /> {t('boards.f.status')}
                  <span className="ml-auto pl-4 text-caption text-muted group-data-[highlighted]:text-inherit mobile:hidden">{keyOf('status')}</span>
                  <ChevronRight className="size-4 mobile:ml-auto" aria-hidden />
                </ContextMenu.SubTrigger>
                <ContextMenu.Portal>
                  <ContextMenu.SubContent className={cx(menuBox, 'w-52')} sideOffset={4} collisionPadding={16}>
                    {[...(statuses ?? [])]
                      .sort((a, b) => a.position - b.position)
                      .map((s) => (
                        <ContextMenu.Item key={s.id} className={item} disabled={!override && blocked?.has(s.id)} onSelect={() => void pickStatus(task.id, s.id, override)}>
                          <StatusIcon type={s.type} color={s.color} icon={s.icon} /> {s.name}
                          {blocked?.has(s.id) ? <span className="ml-auto pl-3 text-caption text-muted">{t('boards.gate.hint')}</span> : null}
                        </ContextMenu.Item>
                      ))}
                  </ContextMenu.SubContent>
                </ContextMenu.Portal>
              </ContextMenu.Sub>
              {priority ? (
                <ContextMenu.Sub>
                  <ContextMenu.SubTrigger className={sub}>
                    <PriorityIcon priority={task.priority} /> {t('boards.f.priority')}
                    <span className="ml-auto pl-4 text-caption text-muted group-data-[highlighted]:text-inherit mobile:hidden">{keyOf('priority')}</span>
                    <ChevronRight className="size-4 mobile:ml-auto" aria-hidden />
                  </ContextMenu.SubTrigger>
                  <ContextMenu.Portal>
                    <ContextMenu.SubContent className={cx(menuBox, 'w-52')} sideOffset={4} collisionPadding={16}>
                      {PRIORITIES.map((p) => (
                        <ContextMenu.Item key={p} className={item} onSelect={() => p !== task.priority && void updateTask(task.id, { priority: p })}>
                          <PriorityIcon priority={p} /> {t(PRIORITY_LABEL[p] ?? 'boards.prio.none')}
                        </ContextMenu.Item>
                      ))}
                    </ContextMenu.SubContent>
                  </ContextMenu.Portal>
                </ContextMenu.Sub>
              ) : null}
              {!task.assignees.some((a) => a.userId === me) ? (
                <ContextMenu.Item className={item} onSelect={() => void setAssignees(task.id, addAssignee(draftsOf(task.assignees), me))}>
                  <UserPlus className="size-4" aria-hidden /> {t('boards.assignMe')}
                </ContextMenu.Item>
              ) : null}
              {canCreate && (subtasksOn || relationsOn) ? (
                <ContextMenu.Sub>
                  <ContextMenu.SubTrigger className={sub}>
                    <GitFork className="size-4" aria-hidden /> {t('boards.createRelated')}
                    <ChevronRight className="ml-auto size-4 mobile:ml-auto" aria-hidden />
                  </ContextMenu.SubTrigger>
                  <ContextMenu.Portal>
                    <ContextMenu.SubContent className={cx(menuBox, 'w-56')} sideOffset={4} collisionPadding={16}>
                      {subtasksOn && !task.parentId ? (
                        <ContextMenu.Item className={item} onSelect={() => useBoardsUi.getState().openCreate({ boardId: task.boardId, parentId: task.id })} data-testid="cr-subtask">
                          {t('boards.cr.sub')}
                          {kbd('newSubtask')}
                        </ContextMenu.Item>
                      ) : null}
                      {subtasksOn && !task.subtaskCount ? (
                        <ContextMenu.Item className={item} onSelect={() => useBoardsUi.getState().openCreate({ boardId: task.boardId, markParentOf: task.id })} data-testid="cr-parent">
                          {t('boards.cr.parent')}
                        </ContextMenu.Item>
                      ) : null}
                      {relationsOn ? (
                        <ContextMenu.Item className={item} onSelect={() => useBoardsUi.getState().openCreate({ boardId: task.boardId, blockRelation: { otherId: task.id, direction: 'blocks' } })} data-testid="cr-blocking">
                          {t('boards.cr.blocking')}
                        </ContextMenu.Item>
                      ) : null}
                      {relationsOn ? (
                        <ContextMenu.Item className={item} onSelect={() => useBoardsUi.getState().openCreate({ boardId: task.boardId, blockRelation: { otherId: task.id, direction: 'blocked' } })} data-testid="cr-blocked">
                          {t('boards.cr.blocked')}
                        </ContextMenu.Item>
                      ) : null}
                    </ContextMenu.SubContent>
                  </ContextMenu.Portal>
                </ContextMenu.Sub>
              ) : null}
              {markKinds.length ? (
                <ContextMenu.Sub>
                  <ContextMenu.SubTrigger className={sub}>
                    <Link2 className="size-4" aria-hidden /> {t('boards.markAs')}
                    <ChevronRight className="ml-auto size-4 mobile:ml-auto" aria-hidden />
                  </ContextMenu.SubTrigger>
                  <ContextMenu.Portal>
                    <ContextMenu.SubContent className={cx(menuBox, 'w-56')} sideOffset={4} collisionPadding={16}>
                      {markKinds.map((m) => (
                        <ContextMenu.Item
                          key={m.kind}
                          className={item}
                          onSelect={() => {
                            if (m.kind === 'subOf') {
                              // ⌘⇧P opens straight into this picker.
                              useBoardsUi.getState().openMenu(task.id, 'markSub');
                            } else window.setTimeout(() => setMark(m.kind), 0);
                          }}
                          data-testid={`ma-${m.kind}`}
                        >
                          {t(m.label)}
                          {m.kind === 'subOf' ? kbd('markSub') : null}
                        </ContextMenu.Item>
                      ))}
                    </ContextMenu.SubContent>
                  </ContextMenu.Portal>
                </ContextMenu.Sub>
              ) : null}
            </>
          ) : null}
          <ContextMenu.Separator className={menuSeparator} />
          <ContextMenu.Item className={item} onSelect={() => copyTaskKey(task.key)}>
            <Copy className="size-4" aria-hidden /> {t('boards.copyKey')}
            {kbd('copyKey')}
          </ContextMenu.Item>
          <ContextMenu.Item className={item} onSelect={() => copyTaskLink(task.key)}>
            <Link2 className="size-4" aria-hidden /> {t('boards.copyLink')}
            {kbd('copyLink')}
          </ContextMenu.Item>
          {!scoped && (manage || canEdit) ? (
            <ContextMenu.Item className={item} onSelect={() => void duplicateTask(task.id)}>
              <CopyPlus className="size-4" aria-hidden /> {t('boards.duplicate')}
            </ContextMenu.Item>
          ) : null}
          {canArchive ? (
            <>
              <ContextMenu.Separator className={menuSeparator} />
              <ContextMenu.Item className={cx(item, 'text-danger-text')} onSelect={() => void archiveTask(task.id)}>
                <Archive className="size-4" aria-hidden /> {t('boards.archive')}
                {kbd('archive')}
              </ContextMenu.Item>
            </>
          ) : null}
        </ContextMenu.Content>
      </ContextMenu.Portal>
      {/* «Отметить как…»: picked in the menu (any kind) or woken by the ⌘⇧P hotkey (subOf). */}
      {mark !== null || markReq?.open ? (
        <MarkAsPicker
          task={task}
          kind={mark ?? 'subOf'}
          req={mark !== null ? { open: true, onOpenChange: () => setMark(null) } : { open: true, onOpenChange: () => markReq?.onOpenChange(false) }}
          onDone={() => setMark(null)}
        />
      ) : null}
    </ContextMenu.Root>
  );
}
