import { pushOnTab } from '../lib/phoneNav';
import { showNotification } from '../lib/notifyHold';
import { toSource } from '../lib/notifyClick';
import { holdBoardsAddress } from './boardsAddress';
import { useInbox } from '../stores/inbox';
import { create as createMsg, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampMs, timestampNow } from '@bufbuild/protobuf/wkt';
import {
  ApproverState,
  BoardStatusType,
  BoardViewKind,
  NotificationLevel,
  Permission,
  PresenceStatus,
  TaskApproverSchema,
  TaskAssigneeSchema,
  TaskNoticeKind,
  TaskSchema,
  TaskMilestoneProgressSchema,
  type Board,
  type BoardCategory,
  type BoardFavoriteFolder,
  type BoardProjectFolder,
  type BoardPlacement,
  BoardPlacementSchema,
  type BoardProject,
  type BoardProjectDocument,
  type BoardFeature,
  type BoardStatus,
  type BoardView,
  type BoardWebhook,
  type EstimateScale,
  type LockedTask,
  type TaskChecklist,
  type TaskMilestone,
  type CreateTaskRequestSchema,
  type DispatchEvent,
  type Room,
  type Task,
  type TaskApprovalDecision,
  TaskPriority,
  type TaskRelationKind,
  type UpdateTaskRequestSchema,
  type TaskResponse,
  type TaskStatusSpan,
  type TaskNotice,
  type TaskUpdate,
  type WorkspaceSnapshot,
  TaskNoticeEntrySchema,
  TaskField,
  TaskOp,
} from '@calaba/protocol';
import { t, type MessageKey } from '../i18n';
import { ApiError } from '../lib/api/client';
import { api } from '../lib/api/endpoints';
import { approvedCount, blockedStatusIds, clampRequired, quorumOf, rejecters, statusPick } from '../lib/boards/approvals';
import { planMissing, type PlanField } from '../lib/boards/plan';
import { boardVisible } from '../lib/boards/access';
import { parseKeyJump } from '../lib/boards/keyJump';
import { MAX_BOARD_TASKS } from '../lib/plan';
import { fmt } from '../lib/format';
import { confirmAction } from '../components/Confirm';
import { addAssignee, draftsOf, type AssigneeDraft } from '../lib/boards/assignees';
import { mentionedIds, rebase } from '../lib/boards/externals';
import { confirmExternals, externalsOf } from './externals';
import { toggleWatcher } from '../lib/boards/watchers';
import { editedKey } from '../lib/boards/taskNotify';
import { PRIORITY_LABEL, formatDue } from '../features/boards/visuals';
import { toTaskFilter, type FilterState } from '../lib/boards/filter';
import { between, byPosition } from '../lib/boards/position';
import { countItems, itemPosition, toggledItem, withItem } from '../lib/boards/checklists';
import { milestonePosition, progressOf, withMilestone } from '../lib/boards/milestones';
import { boardLayout, boardPlacements } from '../lib/boards/categories';
import { favLayout, favMove, favPlacements, favWire, favWithoutFolder, projWire, sameFav, sectionLayout, type FavItem } from '../lib/boards/favorites';
import { withMode, type ShowMode } from '../lib/boards/sidebarPrefs';
import { countsUnread } from '../lib/boards/reducers';
import type { Completion } from '../lib/boards/completion';
import { planCategoryMove, planNewCategoryFirst, planRoomMove, type RoomTarget } from '../lib/roomOrder';
import { reportPlanError } from './plan';
import { log } from '../lib/log';
import { platform } from '../platform';
import { useAutomations } from '../stores/automations';
import { useProjectDocuments } from '../stores/projectDocuments';
import { checklistsOf, unreadIds, useBoards, workspaceBoards, workspaceCategories, workspaceFavFolders, workspaceProjectFavs, workspaceProjectFolders, type LastNotice, type RecentEntry, type RecentRef } from '../stores/boards';
import { leaveMail } from '../stores/mailUi';
import { MY_TASKS, prefsOf, useBoardsUi, type BoardPrefs, type ViewKind } from '../stores/boardsUi';
import { prefs } from '../stores/prefs';
import { useRooms, workspaceNotify } from '../stores/rooms';
import { taskNoticeSound } from '../lib/chatSound';
import { playSound } from '../lib/sounds';
import { onceAcrossTabs } from '../lib/crossTab';
import { tabs } from './notify';
import { myUserId, useSession } from '../stores/session';
import { toast, useToasts } from '../stores/toasts';
import { useUi } from '../stores/ui';
import { memberName } from '../stores/workspaces';
import { create } from 'zustand';
import { boardsApi, type TaskScope } from './boardsApi';
import { historyPage, type HistoryPage } from '../lib/boards/history';

/**
 * Task boards (ADR-0042): READY / gateway events 75–81 into stores/boards.ts, loading a board's
 * tasks page by page, the open task's detail and room, and every mutation — optimistic, rolled
 * back with a toast when the server refuses. Components never call the API directly.
 */

// ------------------------------------------------------------------ task detail (the panel)

export interface TaskDetail {
  subtasks: string[];
  related: string[];
  /** Related tasks I cannot open, by id: key, title, status only (CBF-248, ADR-0182). */
  locked: Readonly<Record<string, LockedTask>>;
  /** The relation sides the last full answer resolved (in `related`, in `locked` or hidden), joined by ",". */
  resolved: string;
  /**
   * «Упоминания» (CBF-311, ADR-0194): the other tasks of mention relations I see, joined by ","
   * (a primitive for selectors); only the full answer carries them.
   */
  mentions: string;
  parentId: string;
  roomId: string;
  loaded: boolean;
}

interface DetailState {
  byTask: Readonly<Record<string, TaskDetail>>;
  /** «Мои задачи»: the list per workspace + scope (task ids, newest update first). */
  mine: Readonly<Record<string, { ids: string[]; loading: boolean }>>;
  reset: () => void;
}

export const useTaskDetails = create<DetailState>()((set) => ({
  byTask: {},
  mine: {},
  reset: () => set({ byTask: {}, mine: {} }),
}));

/** Task rooms known to the client: kept apart so a READY (which resets the rooms) restores them. */
const taskRooms = new Map<string, Room>();

function rememberRoom(room: Room | undefined): void {
  if (!room) return;
  taskRooms.set(room.id, room);
  useRooms.getState().upsert(room);
  if (room.lastMessageId) useRooms.getState().setLastMessage(room.id, room.lastMessageId);
}

/** Sign-out: nothing of the boards stays. */
export function resetBoards(): void {
  taskRooms.clear();
  statusSpans.clear();
  useBoards.getState().reset();
  useAutomations.getState().reset();
  useTaskDetails.getState().reset();
  useBoardsUi.setState({ active: false, taskId: null, focused: null, selected: {}, menu: null, createFor: null, settingsFor: null, projectOf: {} });
}

// ------------------------------------------------------------------ READY / events

/** WorkspaceSnapshot.boards / unread_task_ids (READY, WORKSPACE_CREATE). */
export function applySnapshotBoards(snap: WorkspaceSnapshot): void {
  const wsId = snap.workspace?.id;
  if (!wsId) return;
  const s = useBoards.getState();
  s.setWorkspaceBoards(wsId, snap.boards);
  s.setWorkspaceCategories(wsId, snap.boardCategories);
  s.setWorkspaceFavFolders(wsId, snap.boardFavoriteFolders);
  s.setWorkspaceProjectFavs(wsId, snap.boardProjectFavorites, snap.boardProjectFolders);
  s.setUnread(wsId, snap.unreadTaskIds);
}

/** READY resets the rooms store: the task rooms the client knows go back into it. */
export function restoreTaskRooms(): void {
  for (const room of taskRooms.values()) useRooms.getState().upsert(room);
}

/**
 * After READY (a fresh session may have missed events): loaded boards reloaded, the open task
 * refetched, a pending deep link opened.
 */
export function onBoardsReady(): void {
  const { load } = useBoards.getState();
  for (const [boardId, st] of Object.entries(load)) if (st === 'ready' && useBoards.getState().boards[boardId]) void ensureBoardTasks(boardId, true);
  const open = useBoardsUi.getState().taskId;
  if (open) void loadTask(open);
  // «Недавние» of the workspaces already loaded: notices may have come while the socket was away.
  for (const ws of Object.keys(useBoards.getState().recent)) void loadRecent(ws, true);
  takePendingLink();
}

/**
 * After main reset the API connections (docs/09 #146): boards whose tasks failed to load and the
 * open task (its detail / comments room) load again, without a click.
 */
export function retryFailedBoardLoads(): void {
  const { load } = useBoards.getState();
  for (const [boardId, st] of Object.entries(load)) if (st === 'error' && useBoards.getState().boards[boardId]) void ensureBoardTasks(boardId, true);
  const open = useBoardsUi.getState().taskId;
  if (open && !useTaskDetails.getState().byTask[open]?.loaded) void loadTask(open);
}

export function dropWorkspaceBoards(workspaceId: string): void {
  const s = useBoards.getState();
  for (const b of Object.values(s.boards)) if (b.workspaceId === workspaceId) s.removeBoard(b.id);
  s.setWorkspaceCategories(workspaceId, []);
  s.setWorkspaceFavFolders(workspaceId, []);
  s.setWorkspaceProjectFavs(workspaceId, [], []);
  s.setUnread(workspaceId, []);
}

/** Gateway events 75–81, 87–91 (ADR-0058), 126 (CBF-242), 127, 128 (ADR-0180) and 130 (ADR-0184). Returns false for any other event. */
export function applyBoardEvent(ev: DispatchEvent['event']): boolean {
  const s = useBoards.getState();
  switch (ev.case) {
    case 'boardCreate':
    case 'boardUpdate':
      if (ev.value.board) s.upsertBoard(ev.value.board, true);
      return true;
    case 'boardDelete': {
      // The open task panel of this board closes with it (ADR-0059: the last card of a scoped viewer went).
      const ui = useBoardsUi.getState();
      const open = ui.taskId ? s.tasks[ui.taskId] : undefined;
      s.removeBoard(ev.value.boardId);
      useProjectDocuments.getState().dropBoard(ev.value.boardId);
      // Archived, closed, or I lost access: its tasks leave «Недавние» (the server lists none of them).
      s.dropRecentBoard(ev.value.boardId);
      if (open?.boardId === ev.value.boardId) ui.openTask(null);
      if (ui.boardOf[ev.value.workspaceId] === ev.value.boardId) ui.openBoard(ev.value.workspaceId, MY_TASKS);
      return true;
    }
    case 'taskCreate':
      if (ev.value.task) onTask(ev.value.task);
      return true;
    case 'taskUpdate':
      if (ev.value.task) onTask(ev.value.task);
      if (ev.value.notice) {
        rememberNotice(ev.value);
        inboxNotice(ev.value);
        notifyTask(ev.value);
      }
      return true;
    case 'taskDelete': {
      // Purged, or a scoped viewer lost the card (ADR-0059: TASK_DELETE without `purged` = the card is gone for him).
      const scoped = !!s.boards[ev.value.boardId]?.taskScoped;
      s.removeTask(ev.value.taskId);
      // Its row leaves any parent's section list too: that list lives until the next GET.
      useTaskDetails.setState((st) => {
        let gone = false;
        const byTask = { ...st.byTask };
        for (const [id, d] of Object.entries(byTask)) {
          if (d.subtasks.includes(ev.value.taskId)) {
            byTask[id] = { ...d, subtasks: d.subtasks.filter((x) => x !== ev.value.taskId) };
            gone = true;
          }
        }
        return gone ? { byTask } : {};
      });
      if (ev.value.purged || scoped) {
        useInbox.getState().removeTask(ev.value.taskId);
      }
      // Archived too: the server's «Недавние» lists live tasks only.
      s.dropRecent(ev.value.taskId);
      if (useBoardsUi.getState().taskId === ev.value.taskId && (ev.value.purged || scoped)) useBoardsUi.getState().openTask(null);
      return true;
    }
    case 'taskActivity':
      s.appendActivity(ev.value.activity, ev.value.replacedId, ev.value.taskId);
      return true;
    case 'boardFavoriteUpdate':
      // A layout change (ADR-0180) carries the whole «Избранное» and no board.
      if (ev.value.layout) {
        const l = ev.value.layout;
        s.setFavoriteLayout(ev.value.workspaceId, l.folders, new Map(l.boards.map((p) => [p.boardId, { folderId: p.folderId, position: p.position }])));
      } else if (ev.value.boardId) s.setFavorite(ev.value.boardId, ev.value.favorite, ev.value.favorite ? ev.value.position : undefined);
      return true;
    case 'boardHiddenUpdate':
      s.setHidden(ev.value.boardId, ev.value.hidden);
      return true;
    case 'boardPlacementUpdate':
      s.setPlacements(ev.value.workspaceId, ev.value.placements);
      return true;
    case 'boardProjectFavoriteUpdate':
      s.setWorkspaceProjectFavs(ev.value.workspaceId, ev.value.favorites, ev.value.folders);
      return true;
    case 'boardProjectDocumentsUpdate':
      // CBF-293: the whole list after the change, the recipient's rows only. A list this session
      // never loaded (the project's screen never mounted) stays so: its GET runs when it opens.
      useProjectDocuments.getState().applyUpdate(ev.value.boardId, ev.value.projectId, ev.value.documents);
      return true;
    case 'boardCategoryCreate':
    case 'boardCategoryUpdate':
      if (ev.value.category) s.upsertCategory(ev.value.category);
      return true;
    case 'boardCategoryDelete':
      s.removeCategory(ev.value.categoryId);
      return true;
    // No TASK_UPDATE for checklists: the counters come in the event (ADR-0058 §2).
    case 'taskChecklistUpdate':
      s.upsertChecklist(ev.value.taskId, ev.value.checklist, ev.value.checklistTotal, ev.value.checklistDone);
      return true;
    case 'taskChecklistDelete':
      s.removeChecklist(ev.value.taskId, ev.value.checklistId, ev.value.checklistTotal, ev.value.checklistDone);
      return true;
    default:
      return false;
  }
}

function onTask(task: Task): void {
  const s = useBoards.getState();
  // Read on any of my devices (PUT …/read answers with my view of the task): its notices are read (ADR-0176).
  if (task.viewerState && !task.unread) useInbox.getState().readTasks([task.id]);
  if (s.recentRefs[task.id]) s.renameRecent(task.id, recentRef(task));
  // Tasks of boards not loaded are kept only when something shows them (panel, my tasks, a
  // subtask list): otherwise the store would grow with every event of every board.
  // An unread task is kept: «Непрочитанное» shows it (the store grows by the unread set only).
  if (s.load[task.boardId] !== 'ready' && !s.tasks[task.id] && !(task.viewerState && countsUnread(task))) {
    const ids = Object.entries(s.unread).filter(([, ws]) => ws === task.workspaceId).map(([id]) => id);
    if (task.viewerState && countsUnread(task)) s.setUnread(task.workspaceId, [...ids, task.id]);
    else if (task.completedAt && s.unread[task.id]) s.setUnread(task.workspaceId, ids.filter((id) => id !== task.id));
    return;
  }
  // Before the upsert: a re-parent (a teammate's «Отметить как», the properties picker elsewhere)
  // is the diff between the kept parent and the new one.
  const was = s.tasks[task.id];
  s.upsertTask(task);
  // A subtask born under a parent whose page is open (a teammate's create, ⌘⇧O elsewhere) joins
  // the section's list the same way — the ring is already live through TASK_UPDATE, without this
  // the section showed 1/4 with a single row.
  if (was?.parentId !== task.parentId) moveSubtaskRow(task.id, was?.parentId, task.parentId);
}

/**
 * A task gained, lost or changed its parent: its row moves between the parents' «Подзадачи» lists,
 * which only GET answers fill otherwise (the ring counters are live through TASK_UPDATE). The
 * lists of parents not loaded this session stay as they are — a GET fills them.
 */
function moveSubtaskRow(taskId: string, from: string | undefined, to: string | undefined): void {
  const a = from || undefined; // '' (proto's "no parent") and undefined are the same here
  const b = to || undefined;
  if (a === b) return;
  useTaskDetails.setState((st) => {
    const byTask = { ...st.byTask };
    let moved = false;
    const old = a !== undefined ? byTask[a] : undefined;
    if (a !== undefined && old?.subtasks.includes(taskId)) {
      byTask[a] = { ...old, subtasks: old.subtasks.filter((x) => x !== taskId) };
      moved = true;
    }
    const fresh = b !== undefined ? byTask[b] : undefined;
    if (b !== undefined && fresh && !fresh.subtasks.includes(taskId)) {
      byTask[b] = { ...fresh, subtasks: [...fresh.subtasks, taskId] };
      moved = true;
    }
    return moved ? { byTask } : {};
  });
}

/** The task's last notice (not my own action): why «Непрочитанное» lists it. */
function rememberNotice(u: TaskUpdate): void {
  const task = u.task;
  const n = u.notice;
  if (!task || !n || n.actorId === myUserId()) return;
  const s = useBoards.getState();
  s.setNotice(task.id, lastNotice(n, Date.now()));
  s.bumpRecent(task.workspaceId, task.id, recentRef(task));
}

function lastNotice(n: TaskNotice, at: number): LastNotice {
  return { kind: n.kind, actorId: n.actorId, text: n.text, reRequested: n.reRequested, dueOn: n.dueOn, daysLeft: n.daysLeft, at };
}

function recentRef(t: Pick<Task, 'workspaceId' | 'key' | 'title' | 'boardId' | 'dueOn'>): RecentRef {
  return { workspaceId: t.workspaceId, key: t.key, title: t.title, boardId: t.boardId, dueOn: t.dueOn };
}

const recentInflight = new Set<string>();

/**
 * «Недавние» (CBF-179): the latest notice of each task of the workspace from the server — the
 * tab's rows, and the reason lines of «Непрочитанное» after a reload. Once per session (until
 * the store resets): live notices (bumpRecent), TASK_DELETE / BOARD_DELETE and INBOX_DISMISS keep
 * it current, READY refetches it (`force`).
 */
export async function loadRecent(workspaceId: string, force = false): Promise<void> {
  if (recentInflight.has(workspaceId) || (!force && useBoards.getState().recent[workspaceId])) return;
  recentInflight.add(workspaceId);
  const since = Date.now();
  try {
    const r = await boardsApi.tasks.recent(workspaceId);
    const entries: RecentEntry[] = [];
    for (const e of r.entries) {
      if (!e.notice) continue;
      entries.push({
        taskId: e.taskId,
        ref: { workspaceId: e.workspaceId, key: e.taskKey, title: e.taskTitle, boardId: e.boardId, dueOn: e.taskDueOn },
        notice: lastNotice(e.notice, e.createdAt ? timestampMs(e.createdAt) : 0),
        seenAt: e.openedAt ? timestampMs(e.openedAt) : 0,
      });
    }
    useBoards.getState().setRecent(workspaceId, entries, since);
  } catch (e) {
    // An older server (404) has no «Недавние»: the tab shows its empty state.
    if (e instanceof ApiError && e.status === 404) useBoards.getState().setRecent(workspaceId, []);
    else log.warn('recent tasks failed', e);
  } finally {
    recentInflight.delete(workspaceId);
  }
}

/**
 * A live task notice into the «Упоминания» inbox (ADR-0141), as the history lists it. A notice
 * without an id comes from an older server, which keeps no history: it stays out, so the list
 * never shows what a reload would lose.
 */
export function inboxNotice(u: TaskUpdate): void {
  const task = u.task;
  const n = u.notice;
  if (!task || !n?.id || n.actorId === myUserId()) return;
  useInbox.getState().addLiveNotice(
    createMsg(TaskNoticeEntrySchema, {
      id: n.id,
      workspaceId: task.workspaceId,
      boardId: task.boardId,
      taskId: task.id,
      taskKey: task.key,
      taskTitle: task.title,
      boardName: useBoards.getState().boards[task.boardId]?.name ?? '',
      notice: n,
      createdAt: timestampNow(),
      // My view of the task decides (a recipient without a subscription row reads it as read, ADR-0176).
      unread: task.viewerState ? task.unread : true,
    }),
  );
}

const NO_TASK: Pick<Task, 'approvers' | 'priority'> = { approvers: [], priority: TaskPriority.NONE };

/**
 * «Непрочитанное» / «Недавние»'s reason line: the text of the task's last notice — live or from
 * GET recent-tasks; '' when none is known (the row falls back to «Есть новое»). A task the store
 * lacks is named by its «Недавние» ref, as the inbox does. A primitive.
 */
export function unreadReason(
  s: { tasks: Readonly<Record<string, Task>>; notices: Readonly<Record<string, LastNotice>>; recentRefs: Readonly<Record<string, RecentRef>> },
  taskId: string,
): string {
  const n = s.notices[taskId];
  if (!n) return '';
  const task = s.tasks[taskId];
  const ref = s.recentRefs[taskId];
  if (task) return noticeText(task, n);
  return ref ? noticeText({ ...NO_TASK, workspaceId: ref.workspaceId }, n) : '';
}

const unreadInflight = new Set<string>();

/**
 * «Непрочитанное»: the unread tasks not in the store yet (READY gives only their ids) come one by
 * one (GET /tasks/{id}, 4 at a time, ≤ 100) — no board is loaded for them. Gone ones (404) leave
 * the unread set.
 */
export async function ensureUnreadTasks(workspaceId: string): Promise<void> {
  const s = useBoards.getState();
  const missing = unreadIds(s, workspaceId).filter((id) => !s.tasks[id] && !unreadInflight.has(id)).slice(0, 100);
  for (const id of missing) unreadInflight.add(id);
  const next = async (): Promise<void> => {
    for (let id = missing.shift(); id; id = missing.shift()) {
      try {
        const r = await boardsApi.tasks.get(id);
        if (r.task) useBoards.getState().upsertTask(r.task);
      } catch (e) {
        if (e instanceof ApiError && (e.status === 404 || e.status === 403)) {
          const st = useBoards.getState();
          st.setUnread(workspaceId, unreadIds(st, workspaceId).filter((x) => x !== id));
        } else log.warn('unread task failed', e);
      } finally {
        unreadInflight.delete(id);
      }
    }
  };
  await Promise.all([next(), next(), next(), next()]);
}

/** A task notification (TaskUpdate.notice): a system notification unless I am looking at it. */
function notifyTask(u: TaskUpdate): void {
  const task = u.task;
  const n = u.notice;
  if (!task || !n || n.actorId === myUserId()) return;
  const p = prefs();
  if (p.presence === PresenceStatus.DND) return;
  const visible = document.hasFocus() && useBoardsUi.getState().taskId === task.id;
  // Addressed to me by the server: a sound like a mention (bug #146), unless the workspace is quiet.
  const ws = workspaceNotify(useRooms.getState().wsNotify[task.workspaceId]);
  const sound = taskNoticeSound({
    visible,
    workspaceQuiet: ws.mutedUntil !== null || ws.level === NotificationLevel.NONE,
    dnd: false,
    openChat: p.messageSoundOpenChat,
  });
  if (sound) onceAcrossTabs(`task:${n.id || `${task.id}:${n.kind}`}`, tabs, () => playSound(sound.name, { volume: sound.volume }));
  if (visible) return;
  const what = noticeText(task, n);
  try {
    const note = showNotification(`${task.key} · ${task.title}`, { body: what, silent: true, tag: `task:${task.id}` });
    note.onclick = toSource(() => openTaskAnywhere(task));
  } catch {
    // notifications unavailable
  }
  platform.app.attention();
}

/**
 * The text of a task notice (system notification; the title carries the task). Approvals
 * (ADR-0049 §5) are mandatory: the server sends them past the task level and «Отписаться»; the
 * reminder has no actor; a re-request (the task changed, ADR-0082) has its own text. The
 * triggers of ADR-0089 carry their details (due_on, days_left, text); the due sweep has no
 * actor. A kind this client does not know: «Задача обновлена».
 */
export function noticeText(
  task: Pick<Task, 'workspaceId' | 'approvers' | 'priority'>,
  n: Pick<TaskNotice, 'kind' | 'actorId' | 'text' | 'reRequested' | 'dueOn' | 'daysLeft'>,
): string {
  const { kind, actorId, text } = n;
  const actor = actorId ? memberName(task.workspaceId, actorId) : '';
  switch (kind) {
    case TaskNoticeKind.ASSIGNED:
      return t('boards.notice.assigned', { name: actor });
    case TaskNoticeKind.MENTIONED:
      return t('boards.notice.mentioned', { name: actor });
    case TaskNoticeKind.COMMENT:
      return t('boards.notice.comment', { name: actor });
    case TaskNoticeKind.STATUS:
      return t('boards.notice.status', { name: actor });
    case TaskNoticeKind.APPROVAL_REQUESTED:
      // ADR-0082: the task changed and the recipient's decided vote was reset.
      if (n.reRequested) return t('boards.notice.approvalReRequested');
      return actor ? t('boards.notice.approvalRequested', { name: actor }) : t('boards.notice.approvalReminder');
    case TaskNoticeKind.APPROVED:
      return t('boards.notice.approved');
    // ADR-0108: a board manager recorded an approval on the recipient's behalf.
    case TaskNoticeKind.APPROVED_ON_BEHALF:
      return t('boards.notice.approvedOnBehalf', { name: actor });
    // ADR-0060: the «notify» action of an automation rule — its rendered text.
    case TaskNoticeKind.RULE:
      return text ? t('boards.notice.rule', { text }) : t('rules.noticeDefault');
    case TaskNoticeKind.REJECTED: {
      const who = task.approvers.find((a) => a.state === ApproverState.REJECTED && (!actorId || a.userId === actorId));
      const name = memberName(task.workspaceId, who?.userId ?? actorId);
      return who?.comment ? t('boards.notice.rejectedWhy', { name, comment: who.comment }) : t('boards.notice.rejected', { name });
    }
    // ADR-0089.
    case TaskNoticeKind.UNASSIGNED:
      return actor ? t('boards.notice.unassigned', { name: actor }) : t('boards.notice.unassignedAuto');
    case TaskNoticeKind.WATCHER_ADDED:
      return t('boards.notice.watcherAdded', { name: actor });
    case TaskNoticeKind.DUE_SOON:
      return n.daysLeft > 0 ? t('boards.notice.dueTomorrow') : t('boards.notice.dueToday');
    case TaskNoticeKind.OVERDUE:
      return t('boards.notice.overdue', { date: noticeDay(n.dueOn) });
    case TaskNoticeKind.DUE_CHANGED:
      return n.dueOn ? t('boards.notice.dueChanged', { date: noticeDay(n.dueOn) }) : t('boards.notice.dueRemoved');
    case TaskNoticeKind.PRIORITY:
      return t('boards.notice.priority', { value: t(PRIORITY_LABEL[task.priority] ?? 'boards.prio.none') });
    case TaskNoticeKind.MILESTONE:
      return text ? t('boards.notice.milestone', { value: text }) : t('boards.notice.milestoneRemoved');
    case TaskNoticeKind.MOVED:
      return text ? t('boards.notice.moved', { value: text }) : t('boards.notice.movedNoName');
    case TaskNoticeKind.EDITED:
      return t(editedKey(text));
    case TaskNoticeKind.ATTACHMENT:
      return t('boards.notice.attachment', { value: text });
    case TaskNoticeKind.ARCHIVED:
      return t('boards.notice.archived');
    default:
      return t('boards.notice.updated');
  }
}

/** «14 окт.» (with the year when not this year) of a notice's "YYYY-MM-DD". */
function noticeDay(day: string): string {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return formatDue(day, today);
}

// ------------------------------------------------------------------ loading

const inflight = new Map<string, Promise<void>>();

/** The server's page of a board's tasks (boards.PageSize). */
const TASK_PAGE = 500;

/**
 * Loads a board's live tasks (page by page, ≤ 500 each) unless already loaded. A board holds at
 * most MAX_BOARD_TASKS live tasks (the plan's board_tasks, CBF-270), so that many pages load it whole.
 */
export function ensureBoardTasks(boardId: string, force = false): Promise<void> {
  const s = useBoards.getState();
  if (!force && (s.load[boardId] === 'ready' || s.load[boardId] === 'loading')) return inflight.get(boardId) ?? Promise.resolve();
  const run = (async () => {
    if (s.load[boardId] !== 'ready') s.setLoad(boardId, 'loading');
    try {
      const all: Task[] = [];
      let cursor = '';
      for (let page = 0; page < MAX_BOARD_TASKS / TASK_PAGE; page++) {
        const r = await boardsApi.tasks.list(boardId, cursor ? { cursor } : {});
        all.push(...r.tasks);
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      useBoards.getState().setBoardTasks(boardId, all);
      useBoards.getState().setLoad(boardId, 'ready');
    } catch (e) {
      log.warn('board tasks failed', e);
      useBoards.getState().setLoad(boardId, 'error');
    } finally {
      inflight.delete(boardId);
    }
  })();
  inflight.set(boardId, run);
  return run;
}

/** The board with my personal views (READY carries the shared ones only). */
export async function loadBoard(boardId: string): Promise<void> {
  try {
    const r = await boardsApi.get(boardId);
    if (r.board) useBoards.getState().upsertBoard(r.board);
  } catch (e) {
    log.warn('board failed', e);
  }
}

/** `full`: GET /tasks/{id} (or by key) — the only answer that carries the checklists. */
function applyTaskResponse(r: TaskResponse, full = false): void {
  const s = useBoards.getState();
  if (r.board) s.upsertBoard(r.board);
  const extra = [...r.subtasks, ...r.related, ...(r.parent ? [r.parent] : [])];
  // The full answer is an open on purpose: an archived task the store does not know enters it as
  // the board archive's rows do (CBF-336), else upsertTasks drops it and the view never gets it.
  if (full && r.task) s.knowArchived(r.task);
  s.upsertTasks([...(r.task ? [r.task] : []), ...extra]);
  if (full && r.task) {
    s.setChecklists(r.task.id, r.task.checklists);
    // Git links (ADR-0060 §4) come only with the full task, like the checklists.
    useAutomations.getState().setGitLinks(r.task.id, r.task.gitLinks, true);
  }
  if (r.room) rememberRoom(r.room);
  const task = r.task;
  if (!task) return;
  const prev = useTaskDetails.getState().byTask[task.id];
  const detail: TaskDetail = {
    subtasks: r.subtasks.length || !prev ? r.subtasks.sort(byPosition).map((x) => x.id) : prev.subtasks,
    related: r.related.length || !prev ? r.related.map((x) => x.id) : prev.related,
    // Only the full answer (GET) carries them; another keeps what it had.
    locked: full || !prev ? Object.fromEntries(r.lockedRelated.map((x) => [x.id, x])) : prev.locked,
    resolved: full || !prev ? task.relations.map((x) => (x.taskId === task.id ? x.relatedId : x.taskId)).join(',') : prev.resolved,
    mentions: full || !prev ? [...new Set(r.mentions.map((x) => (x.taskId === task.id ? x.relatedId : x.taskId)))].join(',') : prev.mentions,
    parentId: task.parentId,
    roomId: r.room?.id ?? prev?.roomId ?? task.roomId,
    loaded: prev?.loaded || !!r.room,
  };
  useTaskDetails.setState((st) => ({ byTask: { ...st.byTask, [task.id]: detail } }));
}

/** The open task: full detail, its room (comments) and the unread mark cleared. */
export async function loadTask(taskId: string): Promise<Task | null> {
  try {
    const r = await boardsApi.tasks.get(taskId);
    applyTaskResponse(r, true);
    if (r.task?.unread) void markTaskRead(r.task);
    else if (r.task?.subscribed) markTaskOpened(r.task.id);
    if (!useBoards.getState().tasks[taskId]) giveUpTask(taskId, true);
    return r.task ?? null;
  } catch (e) {
    const gone = e instanceof ApiError && e.status === 404;
    if (!gone) log.warn('task failed', e);
    // A task the store knows stays on screen (live through the gateway); an unknown one would
    // leave the view on its spinner for good.
    if (gone || (useBoardsUi.getState().taskId === taskId && !useBoards.getState().tasks[taskId])) giveUpTask(taskId, gone, e);
    return null;
  }
}

/** The task cannot be shown: a toast and, if it is the open one, back to the screen under it. */
function giveUpTask(taskId: string, gone: boolean, e?: unknown): void {
  if (gone) toast.error(t('boards.err.notFound'));
  else toast.fail(e);
  if (useBoardsUi.getState().taskId === taskId) useBoardsUi.getState().openTask(null);
}

/**
 * The ✕ on a «Недавние» row (CBF-179): the task leaves the list and, as the server deletes every
 * notice of it, the inbox; an unread mark clears like the inbox ✕ does. Rolled back with a toast
 * when the server refuses.
 */
export async function dismissRecentTask(taskId: string): Promise<void> {
  const inbox = useInbox.getState();
  const notices = inbox.notices.filter((e) => e.taskId === taskId);
  markTaskReadById(taskId);
  useBoards.getState().dropRecent(taskId);
  inbox.removeTask(taskId);
  try {
    await api.me.dismissInbox({ taskIds: [taskId] });
  } catch (e) {
    useInbox.getState().undismiss([], notices);
    const ws = useBoards.getState().recentRefs[taskId]?.workspaceId;
    if (ws) void loadRecent(ws, true);
    toast.fail(e, t('shell.inboxDismissFailed'));
  }
}

/**
 * Clears a task's unread mark by id (the inbox ✕, CBF-155): a no-op for a read task — read in the
 * boards' set and in its inbox notices (a closed task is only in the latter, ADR-0176).
 */
export function markTaskReadById(taskId: string): void {
  const s = useBoards.getState();
  if (s.unread[taskId] === undefined && !useInbox.getState().notices.some((e) => e.unread && e.taskId === taskId)) return;
  const task = s.tasks[taskId];
  if (task) void markTaskRead(task);
  else {
    applyTasksRead([taskId]);
    void boardsApi.tasks.markRead(taskId).catch((e: unknown) => log.warn('task read failed', e));
  }
}

/**
 * Tasks read elsewhere — «Прочитать всё», INBOX_READ (ADR-0176): their unread marks go from the
 * boards (store tasks and the unread set) and from the inbox notices, without a request.
 */
export function applyTasksRead(taskIds: readonly string[]): void {
  useInbox.getState().readTasks(taskIds);
  useInbox.getState().dropKept(taskIds); // CBF-331: read on purpose — no personal notice is owed
  const s = useBoards.getState();
  const byWs = new Map<string, string[]>();
  for (const id of taskIds) {
    const task = s.tasks[id];
    if (task?.unread) s.upsertTask({ ...task, unread: false, viewerState: true });
    const ws = useBoards.getState().unread[id];
    if (ws !== undefined) byWs.set(ws, [...(byWs.get(ws) ?? []), id]);
  }
  for (const [ws, ids] of byWs) {
    const st = useBoards.getState();
    st.setUnread(ws, unreadIds(st, ws).filter((x) => !ids.includes(x)));
  }
}

/**
 * Opening a read task still records the open (PUT …/read sets task_subscribers.opened_at): the
 * «по времени просмотра» order of «Недавние» (CBF-223) follows it, here at once and on my other
 * devices after a reload. A subscribed task only — the server keeps no view of any other.
 */
function markTaskOpened(taskId: string): void {
  useBoards.getState().markRecentSeen(taskId, Date.now());
  void boardsApi.tasks.markRead(taskId).catch((e: unknown) => log.warn('task open failed', e));
}

/**
 * A task the card shows again without a fetch (TaskView keeps tasks loaded this session): the
 * open is still recorded for «Недавние» (CBF-223), when I am subscribed and it is read (an
 * unread one is fetched and read by loadTask).
 */
export function noteTaskOpened(taskId: string): void {
  const task = useBoards.getState().tasks[taskId];
  if (task?.viewerState && task.subscribed && !task.unread) markTaskOpened(taskId);
}

async function markTaskRead(task: Task): Promise<void> {
  useBoards.getState().markRecentSeen(task.id, Date.now());
  useInbox.getState().readTasks([task.id]);
  useBoards.getState().upsertTask({ ...task, unread: false, viewerState: true });
  try {
    await boardsApi.tasks.markRead(task.id);
  } catch (e) {
    log.warn('task read failed', e);
  }
}

/** The «Мои задачи» list key: workspace, scope and whether closed tasks are fetched too. */
export function myTasksKey(workspaceId: string, scope: TaskScope, open: boolean): string {
  return `${workspaceId}|${scope}${open ? '' : '|all'}`;
}

/** «Мои задачи» (GET /me/tasks); `open` false also brings the completed / cancelled ones. */
export async function loadMyTasks(workspaceId: string, scope: TaskScope, open = true): Promise<void> {
  const key = myTasksKey(workspaceId, scope, open);
  useTaskDetails.setState((s) => ({ mine: { ...s.mine, [key]: { ids: s.mine[key]?.ids ?? [], loading: true } } }));
  try {
    const r = await boardsApi.tasks.mine(workspaceId, scope, open);
    useBoards.getState().upsertTasks(r.tasks);
    useTaskDetails.setState((s) => ({ mine: { ...s.mine, [key]: { ids: r.tasks.map((x) => x.id), loading: false } } }));
  } catch (e) {
    log.warn('my tasks failed', e);
    useTaskDetails.setState((s) => ({ mine: { ...s.mine, [key]: { ids: s.mine[key]?.ids ?? [], loading: false } } }));
  }
}

/** Most tasks of one «Все задачи» search (the server's MaxSearchSize). */
export const ALL_TASKS_LIMIT = 50;

/**
 * «Мои задачи → Все задачи»: tasks of every board of the workspace the server lets the caller
 * see, by title, key and description, of the completion state; the tasks go to the store, the ids
 * come back in the server's order (exact key, relevance, recency). Throws on failure / abort.
 */
export async function searchAllTasks(workspaceId: string, q: string, state: Completion, signal?: AbortSignal): Promise<string[]> {
  const r = await boardsApi.tasks.search(workspaceId, q, { state, limit: ALL_TASKS_LIMIT }, signal);
  useBoards.getState().upsertTasks(r.tasks);
  return r.tasks.map((x) => x.id);
}

// ------------------------------------------------------------------ navigation

/** Opens a board of the active workspace (boards mode on). */
export function openBoard(workspaceId: string, boardId: string): void {
  useBoardsUi.getState().openBoard(workspaceId, boardId);
  // A phone (ADR-0073 §1): the board is a screen pushed over «Доски».
  if (useUi.getState().phone.on) useUi.getState().setPhone((n) => pushOnTab(n, 'boards', { kind: 'board', ws: workspaceId }));
  if (boardId !== MY_TASKS) {
    void ensureBoardTasks(boardId);
  }
}

/**
 * Opens a task wherever it is: its workspace, its board, the panel. An archived one (the full
 * task in hand, or one the store knows as archived) opens as a row of the board archive does
 * (openArchived), its board under it.
 */
export function openTaskAnywhere(task: Pick<Task, 'id' | 'workspaceId' | 'boardId'> | Task): void {
  const ui = useUi.getState();
  if (ui.activeWorkspaceId !== task.workspaceId) ui.setWorkspace(task.workspaceId);
  const bu = useBoardsUi.getState();
  if (!bu.active || (bu.boardOf[task.workspaceId] !== task.boardId && bu.boardOf[task.workspaceId] !== MY_TASKS)) openBoard(task.workspaceId, task.boardId);
  // The boards may already be active under the mail (their subscription fires only on false → true).
  leaveMail();
  bu.setActive(true);
  const archived = 'archivedAt' in task && task.archivedAt ? task : useBoards.getState().tasks[task.id];
  if (archived?.archivedAt) openArchived(archived);
  else bu.openTask(task.id);
  void loadTask(task.id);
}

/**
 * Opens an archived task (a board archive row, a link, a search hit): it enters the boards store
 * only now, as a known archived task (never in a column; the reducers keep it out of every list),
 * so the task view shows it at once — read-only, «в архиве», «Восстановить» for those allowed —
 * while loadTask brings the full detail.
 */
export function openArchived(task: Task): void {
  useBoards.getState().knowArchived(task);
  useBoardsUi.getState().setFocused(task.id);
  useBoardsUi.getState().openTask(task.id);
}

/** The shareable link of a task: https://<server>/t/<KEY-N>. */
export function taskLink(key: string): string {
  const serverUrl = useSession.getState().serverUrl;
  const web = import.meta.env.VITE_PLATFORM === 'web' && typeof location !== 'undefined' ? location.origin : '';
  const origin = [serverUrl, web].map((s) => s.trim().replace(/\/+$/, '')).find((s) => /^https?:\/\//.test(s));
  return `${origin ?? ''}/t/${key}`;
}

export function boardLink(id: string): string {
  return taskLink('').replace(/\/t\/$/, `/b/${id}`);
}

export function copyText(text: string, done: string): void {
  navigator.clipboard.writeText(text).then(
    () => toast.success(done),
    (e: unknown) => toast.fail(e),
  );
}

export const copyTaskLink = (key: string): void => copyText(taskLink(key), t('boards.linkCopied'));
export const copyTaskKey = (key: string): void => copyText(key, t('boards.keyCopied', { key }));

let pending: { kind: 'board' | 'task'; id: string; project: string | undefined } | null = null;

/**
 * `/b/<id>` and `/t/<KEY-N>` (web path, calab:// deep link): opened once READY is in. A board link
 * with `project` (`/b/<id>?project=<id>`) opens that project's screen while the board still has it.
 */
export function openBoardLink(kind: 'board' | 'task', id: string, project?: string): void {
  pending = { kind, id, project };
  // The web address (/b/…, /t/…) stays while the link is opened; the address sync takes over after.
  if (import.meta.env.VITE_PLATFORM === 'web') holdBoardsAddress(true);
  if (useSession.getState().ready) takePendingLink();
}

function takePendingLink(): void {
  const p = pending;
  pending = null;
  if (!p) return;
  if (p.kind === 'board') {
    const b = useBoards.getState().boards[p.id];
    if (!b) {
      toast.error(t('boards.err.boardNotFound'));
      holdBoardsAddress(false);
      return;
    }
    const ui = useUi.getState();
    if (ui.activeWorkspaceId !== b.workspaceId) ui.setWorkspace(b.workspaceId);
    if (p.project && b.projects.some((x) => x.id === p.project)) openProjectScreen(b.workspaceId, b.id, p.project);
    else openBoard(b.workspaceId, b.id);
    holdBoardsAddress(false);
    return;
  }
  void (async () => {
    try {
      const r = await boardsApi.tasks.byKey(p.id);
      if (!shownByKey(r)) {
        toast.error(t('boards.err.notFound'));
        return;
      }
      applyTaskResponse(r, true);
      openTaskAnywhere(r.task);
    } catch (e) {
      log.warn('task link failed', e);
      toast.error(t('boards.err.notFound'));
    } finally {
      holdBoardsAddress(false);
    }
  })();
}

/**
 * A task found by its key can be shown: the task is there and its board is not archived (the
 * board's tasks are gone for me then, like the board itself). An archived task is shown.
 */
function shownByKey(r: TaskResponse): r is TaskResponse & { task: Task } {
  return !!r.task && !r.board?.archivedAt;
}

/**
 * The breadcrumb's key field (CBF-313): «CBF-312» opens that task, a bare queue key («DEV») opens
 * the queue among the boards I see in `workspaceId`. False when there is nothing to open: no such
 * key, or no access (the server answers the same, so does this). `origins` lets a pasted task link
 * of ours through; `alive` is asked once the server has answered: false (the field was closed, the
 * panel left) means the answer is dropped and nothing is opened.
 */
export async function jumpToKey(workspaceId: string, input: string, opts: { origins?: readonly string[]; alive?: () => boolean } = {}): Promise<boolean> {
  const j = parseKeyJump(input, opts.origins);
  if (!j) return false;
  if (j.kind === 'queue') {
    const b = Object.values(useBoards.getState().boards).find((x) => x.workspaceId === workspaceId && x.key === j.prefix && boardVisible(x));
    if (!b) return false;
    openBoard(b.workspaceId, b.id);
    return true;
  }
  try {
    const r = await boardsApi.tasks.byKey(j.key);
    if (!shownByKey(r)) return false;
    applyTaskResponse(r, true);
    if (opts.alive && !opts.alive()) return false;
    openTaskAnywhere(r.task);
    return true;
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500) log.warn('task key jump failed', e);
    return false;
  }
}

// ------------------------------------------------------------------ task mutations

/** A local change of a task: the fields the UI edits in place. */
export interface TaskPatch {
  title?: string;
  description?: string;
  statusId?: string;
  priority?: TaskPriority;
  estimate?: number;
  startOn?: string;
  dueOn?: string;
  parentId?: string;
  milestoneId?: string;
  /** A subtask's milestone: one of its parent's (ADR-0063); '' = none. */
  taskMilestoneId?: string;
  /** The task's project (ADR-0175); '' = none. */
  projectId?: string;
  labelIds?: string[];
}

function wireOf(p: TaskPatch): MessageInitShape<typeof UpdateTaskRequestSchema> {
  const { labelIds, ...rest } = p;
  return { ...rest, ...(labelIds ? { setLabels: true, labelIds } : {}) };
}

/** JSON field names of FEATURE_DISABLED (`ApiError.field`) → the field's name in the UI. */
const FEATURE_FIELD: Record<string, MessageKey> = {
  estimate: 'boards.f.estimate',
  startOn: 'boards.f.startOn',
  dueOn: 'boards.f.dueOn',
  priority: 'boards.f.priority',
  labelIds: 'boards.f.label',
  milestoneId: 'boards.f.milestone',
  milestones: 'boards.feat.milestones',
  taskMilestoneId: 'boards.feat.milestones',
  projectId: 'boards.f.project',
  projects: 'boards.feat.projects',
  parentId: 'boards.subtasks',
  relatedId: 'boards.relations',
  attachmentIds: 'boards.feat.attachments',
  approverIds: 'boards.feat.approvals',
  approvalRequired: 'boards.feat.approvals',
  decision: 'boards.feat.approvals',
};

/**
 * A refusal by a board feature (409 FEATURE_DISABLED, ADR-0058 §3) or by the plan (409 PLAN_LIMIT:
 * checklists below Team, the webhook below Business — ADR §5): a toast, true. False otherwise.
 */
export function reportFeatureError(e: unknown, workspaceId?: string): boolean {
  if (!(e instanceof ApiError)) return false;
  if (e.reason === 'FEATURE_DISABLED') {
    const key = e.field ? FEATURE_FIELD[e.field] : undefined;
    toast.error(key ? t('boards.err.featureOff', { name: t(key) }) : t('boards.err.featureOffAny'));
    return true;
  }
  if (e.reason === 'PLAN_LIMIT') return reportPlanError(e, workspaceId ?? useUi.getState().activeWorkspaceId);
  return false;
}

/** «Лимит задач на доске — N»: the 409 BOARD_TASK_LIMIT names the workspace plan's limit (CBF-270). */
function taskLimitText(e: ApiError): string {
  return t('boards.err.taskLimit', { n: fmt.number(e.extra.limit ?? MAX_BOARD_TASKS) });
}

function fail(e: unknown, task?: Task): void {
  if (reportFeatureError(e, task?.workspaceId)) return;
  // A restore from the archive or a move to another board into a full board.
  if (e instanceof ApiError && e.reason === 'BOARD_TASK_LIMIT') toast.error(taskLimitText(e));
  else if (e instanceof ApiError && e.reason === 'PLAN_REQUIRED') toast.error(planText(e.field === 'dueOn' ? 'dueOn' : 'estimate'));
  else if (e instanceof ApiError && e.reason === 'HUMANS_ONLY') toast.error(t('boards.humans.refused'));
  else if (e instanceof ApiError && e.reason === 'TASK_APPROVAL_REQUIRED' && task) toast.error(gateText(task, e.extra.used, e.extra.limit));
  else if (e instanceof ApiError && e.status === 403) toast.error(t('boards.err.forbidden'));
  else toast.fail(e, t('boards.err.save'));
}

/**
 * Why a task may not go further (ADR-0049 §6): «Отклонено: <имя>» after a veto, else «Нужно
 * согласование: 1 из 2» (`used` / `limit` of a 409 when there is one, else from the task).
 */
export function gateText(task: Pick<Task, 'workspaceId' | 'approvers' | 'approvalRequired'>, used?: number, limit?: number): string {
  const vetoed = rejecters(task);
  if (vetoed.length) return t('boards.gate.rejected', { name: vetoed.map((u) => memberName(task.workspaceId, u)).join(', ') });
  return t('boards.gate.pending', { n: used ?? approvedCount(task), m: limit ?? quorumOf(task) });
}

/** Why a task may not start yet (ADR-0171): the estimate or the due date is missing. */
function planText(field: PlanField): string {
  return field === 'estimate' ? t('boards.plan.needEstimate') : t('boards.plan.needDue');
}

/**
 * A status change the server would refuse: the approval gate (ADR-0049) or the plan gate
 * (ADR-0171) — a toast, nothing is sent. `next` are the values set in the same change.
 */
function gated(task: Task, statusId: string, next: Partial<Pick<Task, 'estimate' | 'dueOn'>> = {}): boolean {
  if (statusId === task.statusId) return false;
  const board = useBoards.getState().boards[task.boardId];
  const missing = planMissing(task, board, statusId, next);
  if (missing) {
    toast.error(planText(missing));
    return true;
  }
  if (!blockedStatusIds(task, board?.statuses ?? [], board?.approvalGate).has(statusId)) return false;
  toast.error(gateText(task));
  return true;
}

/**
 * Optimistic PATCH: the card changes at once, the answer replaces it, a refusal rolls back.
 * `overrideApproval` (ADR-0108, a board manager after the confirmation): the gate does not stop it.
 */
export async function updateTask(taskId: string, patch: TaskPatch, overrideApproval = false): Promise<void> {
  const s = useBoards.getState();
  const prev = s.tasks[taskId];
  if (!prev) return;
  if (patch.statusId !== undefined && !overrideApproval && gated(prev, patch.statusId, patch)) return;
  // A re-parent (the properties picker, «Отметить как…»): the parents' «Подзадачи» lists move
  // with the optimistic card, and back with the rollback.
  const reParent = patch.parentId !== undefined && patch.parentId !== prev.parentId;
  if (reParent) moveSubtaskRow(taskId, prev.parentId, patch.parentId);
  s.upsertTask({ ...prev, ...patch });
  try {
    const r = await boardsApi.tasks.update(taskId, { ...wireOf(patch), ...(overrideApproval ? { overrideApproval } : {}) });
    if (r.task) useBoards.getState().upsertTask(r.task);
  } catch (e) {
    const cur = useBoards.getState().tasks[taskId];
    if (cur) useBoards.getState().upsertTask({ ...cur, ...pick(prev, Object.keys(patch) as (keyof TaskPatch)[]) });
    if (reParent) moveSubtaskRow(taskId, patch.parentId, prev.parentId);
    fail(e, cur ?? prev);
  }
}

/**
 * A status picked in a status menu (ADR-0108): a move the approval gate holds asks a board
 * manager (`manage` = MANAGE_BOARD) «Согласование не завершено — перевести вручную?» and is sent
 * with `overrideApproval`; anyone else gets the gate's toast. The server decides again.
 */
export async function pickStatus(taskId: string, statusId: string, manage: boolean): Promise<void> {
  const s = useBoards.getState();
  const task = s.tasks[taskId];
  if (!task) return;
  const statuses = s.boards[task.boardId]?.statuses ?? [];
  const how = statusPick(task, statuses, statusId, manage, s.boards[task.boardId]?.approvalGate);
  if (how === 'same') return;
  if (how !== 'override') return updateTask(taskId, { statusId });
  const to = statuses.find((x) => x.id === statusId)?.name ?? '';
  const vetoed = rejecters(task);
  const text = vetoed.length
    ? t('boards.override.textRejected', { name: vetoed.map((u) => memberName(task.workspaceId, u)).join(', '), to })
    : t('boards.override.text', { n: approvedCount(task), m: quorumOf(task), to });
  if (await confirmAction(t('boards.override.title'), text, t('boards.override.action'), 'primary')) await updateTask(taskId, { statusId }, true);
}

function pick(t: Task, keys: (keyof TaskPatch)[]): Partial<Task> {
  const out: Partial<Task> = {};
  for (const k of keys) (out as Record<string, unknown>)[k] = t[k];
  return out;
}

/**
 * A kanban / list move: `statusId` and the neighbours it lands between (as the viewer sees the
 * column; '' = an end). The position is computed locally for the optimistic order; the server
 * gets the neighbours and computes its own (TASK_UPDATE confirms).
 */
export async function moveTask(taskId: string, statusId: string, afterId: string, beforeId: string): Promise<void> {
  const s = useBoards.getState();
  const prev = s.tasks[taskId];
  if (!prev || gated(prev, statusId)) return;
  const a = afterId ? s.tasks[afterId] : undefined;
  const b = beforeId ? s.tasks[beforeId] : undefined;
  const position = between(a?.position ?? null, b?.position ?? null);
  s.upsertTask({ ...prev, statusId, position });
  try {
    const r = await boardsApi.tasks.update(taskId, { statusId, afterTaskId: afterId, beforeTaskId: beforeId });
    if (r.task) useBoards.getState().upsertTask(r.task);
  } catch (e) {
    const cur = useBoards.getState().tasks[taskId];
    if (cur) useBoards.getState().upsertTask({ ...cur, statusId: prev.statusId, position: prev.position });
    fail(e, cur ?? prev);
  }
}

/**
 * PUT the full assignee list (optimistic; the lead invariant is kept by lib/boards/assignees).
 * Someone new who is not an employee is confirmed first (ADR-0199); `asked`: the caller did.
 */
export async function setAssignees(taskId: string, list: AssigneeDraft[], asked = false): Promise<void> {
  const s = useBoards.getState();
  let prev = s.tasks[taskId];
  if (!prev) return;
  let drafts = draftsOf(list);
  const was = draftsOf(prev.assignees);
  const ext = asked ? [] : externalsOf(prev.workspaceId, drafts.flatMap((d) => (was.some((w) => w.userId === d.userId) ? [] : [d.userId])));
  if (ext.length) {
    if (!(await confirmExternals(prev.workspaceId, prev.boardId, ext, [taskId]))) return;
    prev = useBoards.getState().tasks[taskId];
    if (!prev) return;
    drafts = draftsOf(rebase(was, draftsOf(prev.assignees), drafts, (d) => d.userId));
  }
  const before = prev.assignees;
  const me = myUserId();
  s.upsertTask({
    ...prev,
    assignees: drafts.map((d) => {
      const cur = before.find((a) => a.userId === d.userId);
      return cur ? { ...cur, isLead: d.isLead, note: d.note } : createMsg(TaskAssigneeSchema, { userId: d.userId, isLead: d.isLead, note: d.note, assignedBy: me });
    }),
  });
  try {
    const r = await boardsApi.tasks.setAssignees(taskId, drafts);
    if (r.task) useBoards.getState().upsertTask(r.task);
  } catch (e) {
    const cur = useBoards.getState().tasks[taskId];
    if (cur) useBoards.getState().upsertTask({ ...cur, assignees: before });
    fail(e);
  }
}

/** The bulk bar's «Исполнитель»: one more assignee on every task, one question for all of them. */
export async function bulkAssign(ids: readonly string[], userId: string): Promise<void> {
  const tasks = ids.flatMap((id) => useBoards.getState().tasks[id] ?? []).filter((x) => !x.assignees.some((a) => a.userId === userId));
  const first = tasks[0];
  if (!first) return;
  const ext = externalsOf(first.workspaceId, [userId]);
  if (ext.length && !(await confirmExternals(first.workspaceId, first.boardId, ext, tasks.map((x) => x.id)))) return;
  await Promise.all(
    tasks.map(async ({ id }) => {
      const x = useBoards.getState().tasks[id];
      if (x) await setAssignees(id, addAssignee(draftsOf(x.assignees), userId), true);
    }),
  );
}

// ------------------------------------------------------------------ approvals (ADR-0049)

function approversError(e: ApiError): string {
  return e.field === 'required' || e.field === 'approvalRequired' ? t('boards.err.quorum') : t('boards.err.approvers');
}

/**
 * PUT the full approver list and the quorum (optimistic: kept votes stay, new approvers pending;
 * the answer carries the server's approval state). Someone new who is not an employee is
 * confirmed first (ADR-0199).
 */
export async function setApprovers(taskId: string, userIds: string[], required: number): Promise<void> {
  const s = useBoards.getState();
  let prev = s.tasks[taskId];
  if (!prev) return;
  const was = prev.approvers.map((a) => a.userId);
  const ext = externalsOf(prev.workspaceId, userIds.filter((u) => !was.includes(u)));
  if (ext.length) {
    if (!(await confirmExternals(prev.workspaceId, prev.boardId, ext, [taskId]))) return;
    prev = useBoards.getState().tasks[taskId];
    if (!prev) return;
    userIds = rebase(was, prev.approvers.map((a) => a.userId), userIds, (u) => u);
    required = clampRequired(required, userIds.length);
  }
  const me = myUserId();
  const { approvers, approvalRequired } = prev;
  s.upsertTask({
    ...prev,
    approvalRequired: required,
    approvers: userIds.map((u) => approvers.find((a) => a.userId === u) ?? createMsg(TaskApproverSchema, { userId: u, state: ApproverState.PENDING, addedBy: me })),
  });
  try {
    const r = await boardsApi.tasks.setApprovers(taskId, userIds, required);
    if (r.task) useBoards.getState().upsertTask(r.task);
  } catch (e) {
    const cur = useBoards.getState().tasks[taskId];
    if (cur) useBoards.getState().upsertTask({ ...cur, approvers, approvalRequired });
    if (e instanceof ApiError && e.status === 422) toast.error(approversError(e));
    else if (e instanceof ApiError && e.status === 409) toast.error(t('boards.err.archivedTask'));
    else fail(e);
  }
}

/**
 * My vote (APPROVE / REJECT with a comment / WITHDRAW), or with `onBehalfOf` a board manager's
 * APPROVE / WITHDRAW for that approver (ADR-0108). Resolves true when the server took it.
 */
export async function voteApproval(taskId: string, decision: TaskApprovalDecision, comment = '', onBehalfOf = ''): Promise<boolean> {
  try {
    const r = await boardsApi.tasks.approval(taskId, decision, comment, onBehalfOf);
    if (r.task) useBoards.getState().upsertTask(r.task);
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.reason === 'APPROVER_DECIDED') toast.error(t('boards.err.approverDecided'));
    else if (onBehalfOf && e instanceof ApiError && e.status === 403) toast.error(t('boards.err.forbidden'));
    else if (e instanceof ApiError && e.status === 422) toast.error(t('boards.err.rejectComment'));
    else if (e instanceof ApiError && e.status === 403) toast.error(t('boards.err.notApprover'));
    else if (e instanceof ApiError && e.status === 404) toast.error(t('boards.err.notFound'));
    else fail(e);
    return false;
  }
}

/**
 * Creates a task; the answer goes into the board (TASK_CREATE confirms it again, harmless). Everyone
 * it calls who is not an employee is confirmed in one question (ADR-0199); «Отмена» = null.
 * `watcherId`: a watcher the caller adds right after; `quoted`: the source message's text inside the
 * description, whose @mentions call nobody.
 */
export async function createTask(boardId: string, init: MessageInitShape<typeof CreateTaskRequestSchema>, also: { watcherId?: string; quoted?: string } = {}): Promise<Task | null> {
  const workspaceId = useBoards.getState().boards[boardId]?.workspaceId ?? '';
  const quoted = new Set(mentionedIds(also.quoted ?? ''));
  const ext = externalsOf(workspaceId, [
    ...(init.assignees ?? []).map((a) => a.userId ?? ''),
    ...(init.approverIds ?? []),
    ...mentionedIds(init.description ?? '').filter((id) => !quoted.has(id)),
    ...(also.watcherId ? [also.watcherId] : []),
  ]);
  if (ext.length && !(await confirmExternals(workspaceId, boardId, ext, []))) return null;
  try {
    const r = await boardsApi.tasks.create(boardId, init);
    if (r.task) {
      useBoards.getState().upsertTask(r.task);
      return r.task;
    }
  } catch (e) {
    if (e instanceof ApiError && e.reason === 'BOARD_TASK_LIMIT') toast.error(taskLimitText(e));
    else if (e instanceof ApiError && e.reason === 'TASK_APPROVAL_REQUIRED') toast.error(t('boards.err.createApproval'));
    else if (e instanceof ApiError && e.reason === 'PLAN_REQUIRED') toast.error(planText(e.field === 'dueOn' ? 'dueOn' : 'estimate'));
    else if (e instanceof ApiError && e.status === 422 && (e.field?.startsWith('approverIds') || e.field === 'approvalRequired')) toast.error(approversError(e));
    else fail(e);
  }
  return null;
}

export async function archiveTask(taskId: string): Promise<void> {
  const s = useBoards.getState();
  const prev = s.tasks[taskId];
  if (!prev) return;
  s.removeTask(taskId);
  if (useBoardsUi.getState().taskId === taskId) useBoardsUi.getState().openTask(null);
  try {
    await boardsApi.tasks.archive(taskId);
    useToasts.getState().push('info', t('boards.archived', { key: prev.key }), { label: t('boards.undo'), run: () => void restoreTask(taskId) });
  } catch (e) {
    useBoards.getState().upsertTask(prev);
    fail(e);
  }
}

export async function restoreTask(taskId: string): Promise<boolean> {
  try {
    const r = await boardsApi.tasks.restore(taskId);
    if (r.task) useBoards.getState().upsertTask(r.task);
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

/**
 * The status of a duplicate: the source's own, except a finished one (completed / cancelled) —
 * then none, and the server puts the copy into the board's default (initial) status (CBF #103).
 */
export function duplicateStatusId(src: Pick<Task, 'statusId' | 'boardId'>, statuses: readonly BoardStatus[]): string | undefined {
  const st = statuses.find((x) => x.id === src.statusId);
  return st && (st.type === BoardStatusType.COMPLETED || st.type === BoardStatusType.CANCELLED) ? undefined : src.statusId;
}

/**
 * Where the copy goes: right after the source — only while it lands in the source's own status. In
 * the initial status (a finished source, CBF #103) the source is not in that column, and the server
 * refuses a neighbour from another status (400 afterTaskId) — the copy then goes to the column's end (CBF #158).
 */
export function duplicateAfterId(src: Pick<Task, 'id' | 'statusId'>, statusId: string | undefined): string | undefined {
  return statusId === src.statusId ? src.id : undefined;
}

/** «Дублировать»: a copy with the same properties, «(копия)» in the title, right after it. */
export async function duplicateTask(taskId: string): Promise<Task | null> {
  const src = useBoards.getState().tasks[taskId];
  if (!src) return null;
  const statusId = duplicateStatusId(src, useBoards.getState().boards[src.boardId]?.statuses ?? []);
  return createTask(src.boardId, {
    title: t('boards.copyTitle', { title: src.title }).slice(0, 200),
    description: src.description,
    statusId,
    priority: src.priority,
    assignees: src.assignees.map((a) => ({ userId: a.userId, isLead: a.isLead, note: a.note })),
    labelIds: src.labelIds,
    startOn: src.startOn,
    dueOn: src.dueOn,
    estimate: src.estimate,
    parentId: src.parentId,
    milestoneId: src.milestoneId,
    projectId: src.projectId,
    afterTaskId: duplicateAfterId(src, statusId),
  });
}

export async function moveTaskToBoard(taskId: string, boardId: string): Promise<void> {
  try {
    const r = await boardsApi.tasks.update(taskId, { boardId });
    if (r.task) {
      useBoards.getState().removeTask(taskId);
      useBoards.getState().upsertTask(r.task);
      toast.success(t('boards.movedTo', { key: r.task.key }));
    }
  } catch (e) {
    fail(e);
  }
}

// ------------------------------------------------------------------ watchers (ADR-0076)

/**
 * Add or remove a watcher (optimistic on Task.watcherIds). Removing myself from a card I see only
 * as its watcher closes it: the server follows with TASK_DELETE. Someone who is not an employee is
 * confirmed first (ADR-0199); `asked`: the caller did.
 */
export async function setWatcher(taskId: string, userId: string, on: boolean, asked = false): Promise<void> {
  let prev = useBoards.getState().tasks[taskId];
  if (!prev || prev.watcherIds.includes(userId) === on) return;
  const ext = on && !asked ? externalsOf(prev.workspaceId, [userId]) : [];
  if (ext.length) {
    if (!(await confirmExternals(prev.workspaceId, prev.boardId, ext, [taskId]))) return;
    prev = useBoards.getState().tasks[taskId];
    if (!prev || prev.watcherIds.includes(userId)) return;
  }
  useBoards.getState().upsertTask({ ...prev, watcherIds: toggleWatcher(prev.watcherIds, userId) });
  try {
    const r = on ? await boardsApi.tasks.addWatcher(taskId, userId) : await boardsApi.tasks.removeWatcher(taskId, userId);
    if (r.task) useBoards.getState().upsertTask(r.task);
  } catch (e) {
    const cur = useBoards.getState().tasks[taskId];
    if (cur) useBoards.getState().upsertTask({ ...cur, watcherIds: prev.watcherIds });
    if (e instanceof ApiError && e.status === 422) toast.error(t('boards.err.watcher'));
    else if (e instanceof ApiError && e.status === 409) toast.error(prev.archivedAt ? t('boards.err.archivedTask') : t('boards.err.watchersMax'));
    else fail(e, prev);
  }
}

export async function setSubscription(taskId: string, muted: boolean): Promise<void> {
  const prev = useBoards.getState().tasks[taskId];
  if (prev) useBoards.getState().upsertTask({ ...prev, subscribed: true, muted, viewerState: true });
  try {
    const r = await boardsApi.tasks.setSubscription(taskId, muted);
    if (r.task) useBoards.getState().upsertTask(r.task);
  } catch (e) {
    if (prev) useBoards.getState().upsertTask({ ...prev, viewerState: true });
    fail(e);
  }
}

export async function setRelation(taskId: string, relatedId: string, kind: TaskRelationKind, on: boolean): Promise<void> {
  try {
    const r = on ? await boardsApi.tasks.setRelation(taskId, relatedId, kind) : await boardsApi.tasks.removeRelation(taskId, relatedId, kind);
    applyTaskResponse(r);
    if (on) useTaskDetails.setState((s) => {
      const d = s.byTask[taskId];
      return d && !d.related.includes(relatedId) ? { byTask: { ...s.byTask, [taskId]: { ...d, related: [...d.related, relatedId] } } } : {};
    });
  } catch (e) {
    fail(e);
  }
}

/** The description's attachments (uploads to the board, `set_attachments`): the full list. */
export async function setTaskAttachments(taskId: string, ids: string[]): Promise<void> {
  try {
    const r = await boardsApi.tasks.update(taskId, { setAttachments: true, attachmentIds: ids });
    if (r.task) useBoards.getState().upsertTask(r.task);
    await loadTask(taskId);
  } catch (e) {
    fail(e);
  }
}

/**
 * The task history, a page of 100 before `before` (newest first). `only=journal`; a server that
 * does not know it sends comments too — they are dropped here, the cursor still moves past them.
 * null on failure.
 */
export async function loadHistory(taskId: string, before = ''): Promise<HistoryPage | null> {
  try {
    const r = await boardsApi.tasks.activity(taskId, { limit: 100, only: 'journal', ...(before ? { before } : {}) });
    return historyPage(r.items, r.hasMore);
  } catch (e) {
    log.warn('task history failed', e);
    return null;
  }
}

// The status spans of a task for the hover of its status (a session cache): kept until the task
// changes its status again — the open period is the clock of the tooltip, closed ones are final.
const statusSpans = new Map<string, { statusId: string; spans: TaskStatusSpan[] }>();

/** The spans of a task for the «время в статусе» tooltip: cached, refetched after a status change. null on failure. */
export async function loadStatusSpans(taskId: string): Promise<TaskStatusSpan[] | null> {
  const statusId = useBoards.getState().tasks[taskId]?.statusId ?? '';
  const hit = statusSpans.get(taskId);
  if (hit && (hit.statusId === statusId || statusId === '')) return hit.spans;
  try {
    const spans = (await boardsApi.tasks.statusSpans(taskId)).spans;
    statusSpans.set(taskId, { statusId, spans });
    return spans;
  } catch (e) {
    log.warn('task status spans failed', e);
    return null;
  }
}

/** Bulk actions of the list (status, priority, labels, assignee, archive): one request per task. */
export async function bulkUpdate(ids: readonly string[], patch: TaskPatch): Promise<void> {
  // A status for many: the tasks the approval gate holds stay, one toast names them.
  const s = useBoards.getState();
  const held = patch.statusId === undefined ? [] : ids.filter((id) => {
    const x = s.tasks[id];
    return !!x && x.statusId !== patch.statusId && blockedStatusIds(x, s.boards[x.boardId]?.statuses ?? [], s.boards[x.boardId]?.approvalGate).has(patch.statusId ?? '');
  });
  if (held.length) toast.error(t('boards.gate.bulk', { keys: held.map((id) => s.tasks[id]?.key ?? '').join(', ') }));
  await Promise.all(ids.filter((id) => !held.includes(id)).map((id) => updateTask(id, patch)));
}

export async function bulkArchive(ids: readonly string[]): Promise<void> {
  await Promise.all(ids.map((id) => archiveTask(id)));
}

// ------------------------------------------------------------------ board mutations

function boardFail(e: unknown): void {
  if (e instanceof ApiError && (e.reason === 'FEATURE_DISABLED' || (e.reason === 'PLAN_LIMIT' && !/\bboards?\b/i.test(e.message))) && reportFeatureError(e)) return;
  if (e instanceof ApiError && (e.reason === 'PLAN_LIMIT' || e.reason === 'BOARD_LIMIT')) toast.error(t('boards.err.boardLimit'));
  else if (e instanceof ApiError && e.field === 'key') toast.error(t('boards.err.keyTaken'));
  else toast.fail(e, t('boards.err.save'));
}

async function boardCall(p: Promise<{ board?: Board | undefined }>): Promise<Board | null> {
  try {
    const r = await p;
    if (r.board) useBoards.getState().upsertBoard(r.board);
    return r.board ?? null;
  } catch (e) {
    boardFail(e);
    return null;
  }
}

export const createBoard = (workspaceId: string, init: Parameters<typeof boardsApi.create>[1]): Promise<Board | null> => boardCall(boardsApi.create(workspaceId, init));
export const updateBoard = (boardId: string, init: Parameters<typeof boardsApi.update>[1]): Promise<Board | null> => boardCall(boardsApi.update(boardId, init));
export const createStatus = (boardId: string, init: Parameters<typeof boardsApi.statuses.create>[1]): Promise<Board | null> => boardCall(boardsApi.statuses.create(boardId, init));
export const updateStatus = (boardId: string, id: string, init: Parameters<typeof boardsApi.statuses.update>[2]): Promise<Board | null> =>
  boardCall(boardsApi.statuses.update(boardId, id, init));
export const createLabel = (boardId: string, init: Parameters<typeof boardsApi.labels.create>[1]): Promise<Board | null> => boardCall(boardsApi.labels.create(boardId, init));
export const updateLabel = (boardId: string, id: string, init: Parameters<typeof boardsApi.labels.update>[2]): Promise<Board | null> =>
  boardCall(boardsApi.labels.update(boardId, id, init));
export const createMilestone = (boardId: string, init: Parameters<typeof boardsApi.milestones.create>[1]): Promise<Board | null> =>
  boardCall(boardsApi.milestones.create(boardId, init));
export const updateMilestone = (boardId: string, id: string, init: Parameters<typeof boardsApi.milestones.update>[2]): Promise<Board | null> =>
  boardCall(boardsApi.milestones.update(boardId, id, init));

/** Status order: optimistic (the column moves at once). */
export async function moveStatus(boardId: string, statusId: string, index: number): Promise<void> {
  const b = useBoards.getState().boards[boardId];
  if (!b) return;
  const list = [...b.statuses].sort((x, y) => x.position - y.position);
  const from = list.findIndex((s) => s.id === statusId);
  if (from < 0 || from === index) return;
  const [moved] = list.splice(from, 1);
  if (!moved) return;
  list.splice(index, 0, moved);
  useBoards.getState().upsertBoard({ ...b, statuses: list.map((s, i) => ({ ...s, position: i })) });
  const r = await boardCall(boardsApi.statuses.update(boardId, statusId, { position: index }));
  if (!r) useBoards.getState().upsertBoard(b);
}

async function removeCall(p: Promise<void>, boardId: string): Promise<boolean> {
  try {
    await p;
    await loadBoard(boardId);
    return true;
  } catch (e) {
    boardFail(e);
    return false;
  }
}

export const deleteStatus = (boardId: string, id: string, moveTo: string): Promise<boolean> => removeCall(boardsApi.statuses.remove(boardId, id, moveTo), boardId);
export const deleteLabel = (boardId: string, id: string): Promise<boolean> => removeCall(boardsApi.labels.remove(boardId, id), boardId);
export const deleteMilestone = (boardId: string, id: string): Promise<boolean> => removeCall(boardsApi.milestones.remove(boardId, id), boardId);

// ------------------------------------------------------------------ projects (ADR-0175)

function projectFail(e: unknown): void {
  if (e instanceof ApiError && e.reason === 'BOARD_PROJECT_EXISTS') toast.error(t('projects.err.exists'));
  else if (e instanceof ApiError && e.reason === 'BOARD_PROJECT_LIMIT') toast.error(t('projects.err.limit'));
  else if (e instanceof ApiError && e.status === 422 && (e.field === 'targetOn' || e.field === 'target_on')) toast.error(t('projects.err.dates'));
  else boardFail(e);
}

async function projectCall(p: Promise<{ board?: Board | undefined }>): Promise<Board | null> {
  try {
    const r = await p;
    if (r.board) useBoards.getState().upsertBoard(r.board);
    return r.board ?? null;
  } catch (e) {
    projectFail(e);
    return null;
  }
}

/** The board's projects with description and progress (GET, VIEW_BOARD); null on a failure (no toast). */
export async function listProjects(boardId: string, signal?: AbortSignal): Promise<BoardProject[] | null> {
  try {
    return (await boardsApi.projects.list(boardId, signal)).projects;
  } catch (e) {
    if (!signal?.aborted) log.warn('board projects failed', e);
    return null;
  }
}
export const createProject = (boardId: string, init: Parameters<typeof boardsApi.projects.create>[1]): Promise<Board | null> => projectCall(boardsApi.projects.create(boardId, init));
export const updateProject = (boardId: string, id: string, init: Parameters<typeof boardsApi.projects.update>[2]): Promise<Board | null> =>
  projectCall(boardsApi.projects.update(boardId, id, init));
export const deleteProject = (boardId: string, id: string): Promise<boolean> => projectCall(boardsApi.projects.remove(boardId, id)).then((b) => !!b);

// ------------------------------------------------------------------ project documents (CBF-293)

function documentFail(e: unknown): void {
  if (e instanceof ApiError && e.reason === 'BOARD_PROJECT_DOCUMENT_LIMIT') toast.error(t('projects.err.docLimit'));
  else if (e instanceof ApiError && e.status === 403) toast.error(t('boards.err.forbidden'));
  // 422: the page is not a live page of this workspace (a stale picker row); the rest — the generic text.
  else if (e instanceof ApiError && e.status === 422) toast.error(t('projects.err.docPage'));
  else boardFail(e);
}

/**
 * GET …/projects/{pid}/documents: the project's documents by position, only the rows of pages I
 * see. The list lands in stores/projectDocuments; null on a failure (no toast).
 */
export async function listProjectDocuments(boardId: string, projectId: string, signal?: AbortSignal): Promise<readonly BoardProjectDocument[] | null> {
  try {
    const docs = (await boardsApi.projects.documents.list(boardId, projectId, signal)).documents;
    useProjectDocuments.getState().setDocuments(boardId, projectId, docs);
    return docs;
  } catch (e) {
    if (!signal?.aborted) log.warn('project documents failed', e);
    return null;
  }
}

/** POST …/documents: attach a wiki page at the end (a page attached already — a no-op). */
export async function addProjectDocument(boardId: string, projectId: string, wikiPageId: string): Promise<boolean> {
  try {
    const r = await boardsApi.projects.documents.add(boardId, projectId, { wikiPageId });
    useProjectDocuments.getState().setDocuments(boardId, projectId, r.documents);
    return true;
  } catch (e) {
    documentFail(e);
    return false;
  }
}

/** PUT …/documents/order: the visible rows in the dropped order (the server keeps the hidden ones put). */
export async function reorderProjectDocuments(boardId: string, projectId: string, wikiPageIds: readonly string[]): Promise<boolean> {
  if (wikiPageIds.length === 0) return true;
  try {
    const r = await boardsApi.projects.documents.order(boardId, projectId, { wikiPageIds: [...wikiPageIds] });
    useProjectDocuments.getState().setDocuments(boardId, projectId, r.documents);
    return true;
  } catch (e) {
    documentFail(e);
    return false;
  }
}

/** DELETE …/documents/{page_id}: the row leaves the list; the page itself is untouched. */
export async function removeProjectDocument(boardId: string, projectId: string, pageId: string): Promise<boolean> {
  try {
    await boardsApi.projects.documents.remove(boardId, projectId, pageId);
    useProjectDocuments.getState().removeDocument(boardId, projectId, pageId);
    return true;
  } catch (e) {
    documentFail(e);
    return false;
  }
}

const converting = new Set<string>();

/**
 * «Превратить в проект» (ADR-0175 §7): true when the server took it; the moved subtasks come as
 * TASK_UPDATE. The conversion archives the task, so — as «Архивировать» — it leaves the store and
 * its open view closes (the server's TASK_DELETE alone leaves the panel on a task that is gone: an
 * endless spinner). One request per task at a time.
 */
export async function convertTaskToProject(taskId: string): Promise<boolean> {
  if (converting.has(taskId)) return false;
  converting.add(taskId);
  try {
    const r = await boardsApi.tasks.convertToProject(taskId);
    const s = useBoards.getState();
    if (r.board) s.upsertBoard(r.board);
    s.removeTask(taskId);
    s.dropRecent(taskId);
    if (useBoardsUi.getState().taskId === taskId) useBoardsUi.getState().openTask(null);
    toast.success(t('projects.converted', { name: r.project?.name ?? '', n: r.moved }));
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.status === 403) toast.error(t('boards.err.forbidden'));
    else projectFail(e);
    return false;
  } finally {
    converting.delete(taskId);
  }
}

/** The workspace's archived boards (those the viewer manages: the server lists only them). */
export async function listArchivedBoards(workspaceId: string): Promise<Board[]> {
  try {
    return (await boardsApi.list(workspaceId, true)).boards;
  } catch (e) {
    toast.fail(e);
    return [];
  }
}

/** Back from the archive (MANAGE_BOARD): the board returns to the list. */
export async function restoreBoard(boardId: string): Promise<Board | null> {
  try {
    const r = await boardsApi.restore(boardId);
    if (r.board) useBoards.getState().upsertBoard(r.board);
    return r.board ?? null;
  } catch (e) {
    boardFail(e);
    return null;
  }
}

/** Archive (restorable) or delete for good (`purge`). */
export async function removeBoard(boardId: string, purge: boolean): Promise<boolean> {
  try {
    await boardsApi.remove(boardId, purge);
    const b = useBoards.getState().boards[boardId];
    useBoards.getState().removeBoard(boardId);
    if (b && useBoardsUi.getState().boardOf[b.workspaceId] === boardId) useBoardsUi.getState().openBoard(b.workspaceId, MY_TASKS);
    return true;
  } catch (e) {
    boardFail(e);
    return false;
  }
}

// ------------------------------------------------------------------ views

// A view saved while on the «Проекты» page or the calendar opens as the kanban (a saved view is a
// task view; the view contract has no calendar kind — the server is untouched, CBF-274).
const KIND: Record<ViewKind, BoardViewKind> = { kanban: BoardViewKind.KANBAN, list: BoardViewKind.LIST, timeline: BoardViewKind.TIMELINE, calendar: BoardViewKind.KANBAN, projects: BoardViewKind.KANBAN };
const KIND_BACK: Record<number, ViewKind> = { [BoardViewKind.KANBAN]: 'kanban', [BoardViewKind.LIST]: 'list', [BoardViewKind.TIMELINE]: 'timeline' };

/** «Сохранить как вид»: the current filter, view, grouping and sort under a name. */
export async function saveView(boardId: string, name: string, shared: boolean, p: BoardPrefs): Promise<BoardView | null> {
  try {
    const r = await boardsApi.views.create(boardId, {
      name,
      kind: KIND[p.kind],
      filter: toTaskFilter(p.filter),
      groupBy: p.groupBy === 'none' ? '' : p.groupBy,
      sort: p.sort,
      shared,
    });
    const v = r.view;
    if (v) {
      const b = useBoards.getState().boards[boardId];
      if (b) useBoards.getState().upsertBoard({ ...b, views: [...b.views.filter((x) => x.id !== v.id), v] });
      useBoardsUi.getState().setPrefs(boardId, { viewId: v.id });
    }
    return v ?? null;
  } catch (e) {
    toast.fail(e, t('boards.err.save'));
    return null;
  }
}

export async function deleteView(boardId: string, viewId: string): Promise<void> {
  try {
    await boardsApi.views.remove(boardId, viewId);
    const b = useBoards.getState().boards[boardId];
    if (b) useBoards.getState().upsertBoard({ ...b, views: b.views.filter((x) => x.id !== viewId) });
    if (prefsOf(useBoardsUi.getState(), boardId).viewId === viewId) useBoardsUi.getState().setPrefs(boardId, { viewId: '' });
  } catch (e) {
    toast.fail(e, t('boards.err.save'));
  }
}

/** Applies a saved view to the board's prefs. */
export function applyView(boardId: string, v: BoardView, fromFilter: (f: BoardView['filter']) => FilterState): void {
  const groupBy = (v.groupBy || 'status') as BoardPrefs['groupBy'];
  useBoardsUi.getState().setPrefs(boardId, {
    viewId: v.id,
    kind: KIND_BACK[v.kind] ?? 'kanban',
    filter: fromFilter(v.filter),
    groupBy,
    sort: (v.sort.replace(/^-/, '') || 'manual') as BoardPrefs['sort'],
  });
}

/** A detached Task (a draft for the create dialog's preview), for typed helpers. */
export function blankTask(boardId: string): Task {
  return createMsg(TaskSchema, { boardId });
}

export function clearWorkspaceBoards(workspaceId: string): void {
  const tasks = new Set(
    Object.values(useBoards.getState().tasks)
      .filter((task) => task.workspaceId === workspaceId)
      .map((task) => task.id),
  );
  for (const [id, room] of taskRooms) if (room.workspaceId === workspaceId) taskRooms.delete(id);
  useTaskDetails.setState((s) => ({
    byTask: Object.fromEntries(Object.entries(s.byTask).filter(([id]) => !tasks.has(id))),
    mine: Object.fromEntries(Object.entries(s.mine).filter(([id]) => !tasks.has(id))),
  }));
}

// ------------------------------------------------------------------ board features (ADR-0058 §3)

/** Switches the board's features (the whole disabled set) — optimistic; BOARD_UPDATE confirms. */
export async function setBoardFeatures(boardId: string, disabled: BoardFeature[]): Promise<void> {
  const prev = useBoards.getState().boards[boardId];
  if (!prev) return;
  useBoards.getState().upsertBoard({ ...prev, disabledFeatures: disabled });
  const r = await boardCall(boardsApi.update(boardId, { setDisabledFeatures: true, disabledFeatures: disabled }));
  if (!r) useBoards.getState().upsertBoard({ ...(useBoards.getState().boards[boardId] ?? prev), disabledFeatures: prev.disabledFeatures });
}

export async function setEstimateScale(boardId: string, scale: EstimateScale): Promise<void> {
  const prev = useBoards.getState().boards[boardId];
  if (!prev || prev.estimateScale === scale) return;
  useBoards.getState().upsertBoard({ ...prev, estimateScale: scale });
  const r = await boardCall(boardsApi.update(boardId, { estimateScale: scale }));
  if (!r) useBoards.getState().upsertBoard({ ...(useBoards.getState().boards[boardId] ?? prev), estimateScale: prev.estimateScale });
}

// ------------------------------------------------------------------ favourite boards (CBF-242)

/** My «Избранное» of a workspace (ADR-0180): its items in order, with getState() (not in a selector: new arrays). */
export function favItemsOf(workspaceId: string): FavItem[] {
  const s = useBoards.getState();
  return favLayout(workspaceBoards(s.boards, workspaceId), workspaceFavFolders(s.favFolders, workspaceId));
}

/** A snapshot of my sidebar marks and folders of a workspace, to roll an optimistic change back. */
function marksOf(workspaceId: string): () => void {
  const s0 = useBoards.getState();
  const folders = workspaceFavFolders(s0.favFolders, workspaceId);
  const boards = workspaceBoards(s0.boards, workspaceId);
  const placed = new Map(boards.filter((b) => b.favorite).map((b) => [b.id, { folderId: b.favoriteFolderId, position: b.favoritePosition }]));
  const hidden = boards.map((b) => [b.id, b.hidden] as const);
  return () => {
    const s = useBoards.getState();
    s.setFavoriteLayout(workspaceId, folders, placed);
    for (const [id, h] of hidden) s.setHidden(id, h);
  };
}

/** Applies a layout locally (the server stores the same places): `extra` — a folder not in the store yet. */
function applyFavItems(workspaceId: string, items: readonly FavItem[], extra?: BoardFavoriteFolder): void {
  const s = useBoards.getState();
  const { folders, boards } = favPlacements(items);
  const list: BoardFavoriteFolder[] = [];
  for (const [id, position] of folders) {
    const f = id === extra?.id ? extra : s.favFolders[id];
    if (f) list.push({ ...f, position });
  }
  s.setFavoriteLayout(workspaceId, list, boards);
  for (const id of boards.keys()) s.setHidden(id, false);
}

function favFail(e: unknown): void {
  if (e instanceof ApiError && e.reason === 'BOARD_FAVORITE_FOLDER_LIMIT') toast.error(t('boards.folder.limit'));
  else toast.fail(e, t('boards.err.save'));
}

/**
 * Stars / unstars a board for me — optimistic, rolled back on a failure; a new star goes to the
 * end of the root of «Избранное» (favStarOn, ADR-0180) and shows a hidden board again, an unstar
 * takes the board out of its folder or the root (favStarOff, CBF-265: the star is what holds a
 * board in a folder). One board only: the whole-layout apply would rewrite boards whose folder
 * this client does not know yet, and the request persists the toggle alone (the layout PUT never
 * unstars an unlisted board). My other devices get BOARD_FAVORITE_UPDATE.
 */
export async function setBoardFavorite(boardId: string, on: boolean): Promise<void> {
  const s = useBoards.getState();
  const b = s.boards[boardId];
  if (!b || b.favorite === on) return;
  const undo = marksOf(b.workspaceId);
  const last = Math.max(
    -1,
    ...workspaceBoards(s.boards, b.workspaceId).map((x) => (x.favorite ? x.favoritePosition : -1)),
    ...workspaceFavFolders(s.favFolders, b.workspaceId).map((f) => f.position),
  );
  s.setFavorite(boardId, on, on ? last + 1 : undefined);
  if (on) s.setHidden(boardId, false);
  try {
    await boardsApi.favorite(boardId, on);
  } catch (e) {
    undo();
    toast.fail(e, t('boards.err.save'));
  }
}

/**
 * My whole «Избранное» of a workspace in one request (ADR-0180): a drop, «Выше / Ниже», «В папку».
 * A board not starred yet is starred at its place (and shown again if hidden) — optimistic,
 * rolled back on a failure.
 */
export async function setFavoriteItems(workspaceId: string, items: readonly FavItem[]): Promise<void> {
  if (sameFav(favItemsOf(workspaceId), items)) return;
  const undo = marksOf(workspaceId);
  applyFavItems(workspaceId, items);
  try {
    await boardsApi.favoriteLayout(workspaceId, favWire(items));
  } catch (e) {
    undo();
    favFail(e);
  }
}

/**
 * A new folder of mine (ADR-0180): at the end of «Избранное» (`boardId` — star that board into it,
 * CBF-265: a folder holds starred boards only).
 */
export async function createFavFolder(workspaceId: string, name: string, boardId = ''): Promise<boolean> {
  try {
    const r = await boardsApi.favoriteFolders.create(workspaceId, name, boardId);
    const f = r.folder;
    if (!f) return false;
    if (!useBoards.getState().favFolders[f.id]) {
      // The server's layout: the new folder last, the board (if any) moved into it.
      const items: FavItem[] = [...favItemsOf(workspaceId), { kind: 'folder', id: f.id, boards: [] }];
      applyFavItems(workspaceId, boardId ? favMove(items, { board: boardId }, { folder: f.id, index: 0 }) : items, f);
    }
    return true;
  } catch (e) {
    favFail(e);
    return false;
  }
}

/** Renames my folder — optimistic, rolled back on a failure. */
export async function renameFavFolder(workspaceId: string, folderId: string, name: string): Promise<void> {
  const prev = useBoards.getState().favFolders[folderId];
  if (!prev || prev.name === name) return;
  useBoards.getState().renameFavFolder(folderId, name);
  try {
    await boardsApi.favoriteFolders.rename(workspaceId, folderId, name);
  } catch (e) {
    useBoards.getState().renameFavFolder(folderId, prev.name);
    toast.fail(e, t('boards.err.save'));
  }
}

/** Deletes my folder: its boards stay starred, at the end of the root — optimistic, rolled back on a failure. */
export async function deleteFavFolder(workspaceId: string, folderId: string): Promise<void> {
  if (!useBoards.getState().favFolders[folderId]) return;
  const undo = marksOf(workspaceId);
  applyFavItems(workspaceId, favWithoutFolder(favItemsOf(workspaceId), folderId));
  try {
    await boardsApi.favoriteFolders.remove(workspaceId, folderId);
  } catch (e) {
    undo();
    toast.fail(e, t('boards.err.save'));
  }
}

/** Hides a board from my sidebar (unstarring it) or shows it again (ADR-0180) — optimistic, rolled back on a failure. */
export async function setBoardHidden(boardId: string, on: boolean): Promise<void> {
  const s = useBoards.getState();
  const b = s.boards[boardId];
  if (!b || b.hidden === on) return;
  const undo = marksOf(b.workspaceId);
  s.setHidden(boardId, on);
  if (on) s.setFavorite(boardId, false);
  try {
    await boardsApi.hidden(boardId, on);
  } catch (e) {
    undo();
    toast.fail(e, t('boards.err.save'));
  }
}

// ------------------------------------------------------------------ my pinned projects (ADR-0184)

/**
 * My «Проекты» group of a workspace (ADR-0184 + addendum): its items in order — root pins and my
 * folders with their pins — with getState() (not in a selector: new arrays). A `board` item is a
 * pinned project (the shape of «Избранное», lib/boards/favorites).
 */
export function projItemsOf(workspaceId: string): FavItem[] {
  const s = useBoards.getState();
  const rows = workspaceProjectFavs(s.projectFavs, workspaceId).map((f) => ({ id: f.projectId, folderId: f.folderId, position: f.position }));
  return sectionLayout(rows, workspaceProjectFolders(s.projectFolders, workspaceId));
}

/** A snapshot of my pins and folders of a workspace, to roll an optimistic change back. */
function pinsOf(workspaceId: string): () => void {
  const s = useBoards.getState();
  const favs = workspaceProjectFavs(s.projectFavs, workspaceId);
  const folders = workspaceProjectFolders(s.projectFolders, workspaceId);
  return () => useBoards.getState().setWorkspaceProjectFavs(workspaceId, favs, folders);
}

/** Applies a layout of the group locally (the server stores the same places): `extra` — a folder not in the store yet. */
function applyProjItems(workspaceId: string, items: readonly FavItem[], extra?: BoardProjectFolder): void {
  const s = useBoards.getState();
  const { folders, boards } = favPlacements(items);
  const list: BoardProjectFolder[] = [];
  for (const [id, position] of folders) {
    const f = id === extra?.id ? extra : s.projectFolders[id];
    if (f) list.push({ ...f, position });
  }
  // Pins the layout does not hold (of boards out of sight) keep their place.
  const rest = workspaceProjectFavs(s.projectFavs, workspaceId).filter((f) => !boards.has(f.projectId));
  s.setWorkspaceProjectFavs(workspaceId, [...rest, ...[...boards].map(([projectId, p]) => ({ projectId, folderId: p.folderId, position: p.position }))], list);
}

function projFail(e: unknown): void {
  if (e instanceof ApiError && e.reason === 'BOARD_FAVORITE_FOLDER_LIMIT') toast.error(t('boards.folder.projectsLimit'));
  else toast.fail(e, t('boards.err.save'));
}

/** The pin of one project, a primitive for a leaf selector. */
export function useProjectPinned(projectId: string): boolean {
  return useBoards((s) => s.projectFavs[projectId] !== undefined);
}

/**
 * Pins / unpins a project of a board for me — optimistic, rolled back on a failure; a new pin
 * goes to the end of the root of my «Проекты» group (after its folders too). My other devices get
 * BOARD_PROJECT_FAVORITE_UPDATE.
 */
export async function setProjectFavorite(boardId: string, projectId: string, on: boolean): Promise<void> {
  const s = useBoards.getState();
  const b = s.boards[boardId];
  if (!b) return;
  const was = workspaceProjectFavs(s.projectFavs, b.workspaceId);
  const cur = was.some((f) => f.projectId === projectId);
  if (cur === on) return;
  const last = Math.max(-1, ...was.map((f) => f.position), ...workspaceProjectFolders(s.projectFolders, b.workspaceId).map((f) => f.position));
  const next = on ? [...was, { projectId, position: last + 1, folderId: '' }] : was.filter((f) => f.projectId !== projectId);
  useBoards.getState().setWorkspaceProjectFavs(b.workspaceId, next);
  try {
    await boardsApi.projectFavorite(boardId, projectId, on);
  } catch (e) {
    useBoards.getState().setWorkspaceProjectFavs(b.workspaceId, was);
    toast.fail(e, t('boards.err.save'));
  }
}

/**
 * My whole «Проекты» group of a workspace in one request (ADR-0184 + addendum): a drop, «Выше /
 * Ниже», «В папку». A project not pinned yet is pinned at its place — optimistic, rolled back on
 * a failure.
 */
export async function setProjectItems(workspaceId: string, items: readonly FavItem[]): Promise<void> {
  if (sameFav(projItemsOf(workspaceId), items)) return;
  const undo = pinsOf(workspaceId);
  applyProjItems(workspaceId, items);
  try {
    await boardsApi.projectFavoriteLayout(workspaceId, projWire(items));
  } catch (e) {
    undo();
    projFail(e);
  }
}

/** A new folder of my «Проекты» group, at the end of its root (`projectId` — pin that project into it). */
export async function createProjectFolder(workspaceId: string, name: string, projectId = ''): Promise<boolean> {
  try {
    const r = await boardsApi.projectFolders.create(workspaceId, name, projectId);
    const f = r.folder;
    if (!f) return false;
    if (!useBoards.getState().projectFolders[f.id]) {
      // The server's layout: the new folder last, the project (if any) moved into it; the event follows.
      const items: FavItem[] = [...projItemsOf(workspaceId), { kind: 'folder', id: f.id, boards: [] }];
      applyProjItems(workspaceId, projectId ? favMove(items, { board: projectId }, { folder: f.id, index: 0 }) : items, f);
    }
    return true;
  } catch (e) {
    projFail(e);
    return false;
  }
}

/** Renames my folder of the «Проекты» group — optimistic, rolled back on a failure. */
export async function renameProjectFolder(workspaceId: string, folderId: string, name: string): Promise<void> {
  const prev = useBoards.getState().projectFolders[folderId];
  if (!prev || prev.name === name) return;
  useBoards.getState().renameProjectFolder(folderId, name);
  try {
    await boardsApi.projectFolders.rename(workspaceId, folderId, name);
  } catch (e) {
    useBoards.getState().renameProjectFolder(folderId, prev.name);
    toast.fail(e, t('boards.err.save'));
  }
}

/** Deletes my folder of the «Проекты» group: its projects stay pinned, at the end of the root — optimistic, rolled back on a failure. */
export async function deleteProjectFolder(workspaceId: string, folderId: string): Promise<void> {
  if (!useBoards.getState().projectFolders[folderId]) return;
  const undo = pinsOf(workspaceId);
  applyProjItems(workspaceId, favWithoutFolder(projItemsOf(workspaceId), folderId));
  try {
    await boardsApi.projectFolders.remove(workspaceId, folderId);
  } catch (e) {
    undo();
    toast.fail(e, t('boards.err.save'));
  }
}

// ------------------------------------------------------------------ the project screen (ADR-0184 §B)

/**
 * The prefs the project screen writes: the fixed «Проект» condition ('' = leaving the screen:
 * none). `kind` keeps what the viewer had chosen — setPrefs would otherwise materialize the
 * default kanban for a board without prefs and flip a phone (the list there) to kanban.
 */
function projectFilterPrefs(boardId: string, projectId: string): Partial<BoardPrefs> {
  // The screen's body is a task view: coming from the «Проекты» page picks the default one.
  const cur = useBoardsUi.getState().prefs[boardId]?.kind;
  const kind = cur === 'list' || cur === 'timeline' ? cur : useUi.getState().phone.on ? 'list' : 'kanban';
  return {
    viewId: '',
    kind,
    filter: projectId ? { conds: [{ field: TaskField.PROJECT, op: TaskOp.IS, values: [projectId] }], any: false } : { conds: [], any: false },
  };
}

/**
 * Opens a project's screen over its board: the board opens with the project's condition as its
 * filter («Проект» on the screen is fixed, not edited in the filter bar). A phone pushes the
 * board's screen, as a board row does.
 */
export function openProjectScreen(workspaceId: string, boardId: string, projectId: string): void {
  useBoardsUi.getState().openProject(workspaceId, boardId, projectId);
  if (useUi.getState().phone.on) useUi.getState().setPhone((n) => pushOnTab(n, 'boards', { kind: 'board', ws: workspaceId }));
  useBoardsUi.getState().setPrefs(boardId, projectFilterPrefs(boardId, projectId));
}

/** Opens a board on its «Проекты» page (the fourth view, ADR-0184 addendum 2026-12-06). */
export function openProjectsView(workspaceId: string, boardId: string): void {
  openBoard(workspaceId, boardId); // the phone push and the task load come with it
  useBoardsUi.getState().setPrefs(boardId, { kind: 'projects' });
}

/** Back to the plain board: the screen's filter goes with it. */
export function closeProjectScreen(workspaceId: string, boardId: string): void {
  useBoardsUi.getState().closeProject(workspaceId);
  useBoardsUi.getState().setPrefs(boardId, projectFilterPrefs(boardId, ''));
}

// ------------------------------------------------------------------ my placement of boards (ADR-0180)

/** My placements of a workspace's boards. */
function placementsOf(workspaceId: string): BoardPlacement[] {
  return workspaceBoards(useBoards.getState().boards, workspaceId).flatMap((b) => (b.placement ? [b.placement] : []));
}

/**
 * Where I put boards in my own column — a drop (every board of the touched groups at its new
 * place) or `reset` («Сбросить к общему виду») — optimistic, rolled back on a failure; one
 * request. The groups are the shared categories and the boards without a category (CBF-265:
 * folders are not groups, a board follows its star into a folder of «Избранное»).
 */
export async function placeBoards(
  workspaceId: string,
  boards: ReadonlyArray<{ boardId: string; categoryId: string; position: number }>,
  o: { reset?: boolean } = {},
): Promise<void> {
  const before = placementsOf(workspaceId);
  const at = new Map((o.reset ? [] : before).map((p) => [p.boardId, p]));
  for (const p of boards) at.set(p.boardId, createMsg(BoardPlacementSchema, p));
  useBoards.getState().setPlacements(workspaceId, [...at.values()]);
  try {
    await boardsApi.placements(workspaceId, { boards: [...boards], resetToShared: !!o.reset });
  } catch (e) {
    useBoards.getState().setPlacements(workspaceId, before);
    toast.fail(e, t('boards.err.save'));
  }
}

// ------------------------------------------------------------------ sidebar items in «Ещё» (ADR-0180)

/** My settings of the boards column's items (ADR-0180): each list replaced when given. */
export interface SidebarPrefs {
  hidden?: readonly string[];
  counted?: readonly string[];
  order?: readonly string[];
}

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((k, i) => k === b[i]);

/**
 * Changes my settings of the boards column's items (ADR-0180, lib/boards/sidebarPrefs): «Не
 * показывать» (UserSettings.board_sidebar_hidden), «Когда есть счётчик» (board_sidebar_counted)
 * and my order (board_sidebar_order) — the same on every device (PATCH /api/me, one request),
 * optimistic, rolled back on a failure.
 */
export async function setSidebarPrefs(p: SidebarPrefs): Promise<void> {
  const me = useSession.getState().me;
  if (!me?.settings) return;
  const prev = { hidden: me.settings.boardSidebarHidden, counted: me.settings.boardSidebarCounted, order: me.settings.boardSidebarOrder };
  const next = { hidden: [...(p.hidden ?? prev.hidden)], counted: [...(p.counted ?? prev.counted)], order: [...(p.order ?? prev.order)] };
  if (same(next.hidden, prev.hidden) && same(next.counted, prev.counted) && same(next.order, prev.order)) return;
  const put = (v: { hidden: readonly string[]; counted: readonly string[]; order: readonly string[] }): void => {
    const cur = useSession.getState().me;
    if (cur?.settings) useSession.getState().set({ me: { ...cur, settings: { ...cur.settings, boardSidebarHidden: [...v.hidden], boardSidebarCounted: [...v.counted], boardSidebarOrder: [...v.order] } } });
  };
  put(next);
  try {
    const r = await api.me.update({
      ...(p.hidden ? { boardSidebarHidden: { items: next.hidden } } : {}),
      ...(p.counted ? { boardSidebarCounted: { items: next.counted } } : {}),
      ...(p.order ? { boardSidebarOrder: { items: next.order } } : {}),
    });
    if (r.me) useSession.getState().set({ me: r.me });
  } catch (e) {
    put(prev);
    toast.fail(e, t('boards.err.save'));
  }
}

/** Moves an item of the boards column into «Ещё» (`hide`) or back to «Всегда». */
export async function setSidebarHidden(key: string, hide: boolean): Promise<void> {
  const s = useSession.getState().me?.settings;
  if (!s) return;
  const m = withMode(key, hide ? 'never' : 'always', s.boardSidebarHidden, s.boardSidebarCounted);
  await setSidebarPrefs(m);
}

/** «Всегда» / «Когда есть счётчик» / «Не показывать» of an item. */
export async function setSidebarMode(key: string, mode: ShowMode): Promise<void> {
  const s = useSession.getState().me?.settings;
  if (!s) return;
  await setSidebarPrefs(withMode(key, mode, s.boardSidebarHidden, s.boardSidebarCounted));
}

// ------------------------------------------------------------------ board categories (ADR-0058 §1)

function categoryFail(e: unknown): void {
  if (e instanceof ApiError && e.reason === 'BOARD_CATEGORY_LIMIT') toast.error(t('boards.cat.limit'));
  else if (e instanceof ApiError && e.status === 403) toast.error(t('boards.err.forbidden'));
  else toast.fail(e, t('boards.err.save'));
}

/** The list's containers as the viewer sees them (empty categories included: a place to drop). */
function liveLayout(workspaceId: string): ReturnType<typeof boardLayout> {
  const s = useBoards.getState();
  return boardLayout(workspaceBoards(s.boards, workspaceId), workspaceCategories(s.categories, workspaceId), true);
}

/**
 * Applies a reorder at once and sends it as one request (PUT …/boards/order); a refusal brings the
 * previous boards and categories back. The answer (and the BOARD_UPDATE / BOARD_CATEGORY_UPDATE
 * events that follow) is the final word.
 */
async function commitBoardOrder(workspaceId: string, boards: Array<{ boardId: string; categoryId: string; position: number }>, categories: Array<{ categoryId: string; position: number }>): Promise<boolean> {
  if (!boards.length && !categories.length) return true;
  const s = useBoards.getState();
  const prevBoards: Board[] = [];
  const prevCats: BoardCategory[] = [];
  for (const p of boards) {
    const b = s.boards[p.boardId];
    if (!b) continue;
    prevBoards.push(b);
    s.upsertBoard({ ...b, position: p.position, categoryId: p.categoryId });
  }
  for (const p of categories) {
    const c = s.categories[p.categoryId];
    if (!c) continue;
    prevCats.push(c);
    s.upsertCategory({ ...c, position: p.position });
  }
  try {
    const r = await boardsApi.setOrder(workspaceId, { boards, categories });
    const after = useBoards.getState();
    for (const b of r.boards) after.upsertBoard(b, true);
    for (const c of r.categories) after.upsertCategory(c);
    return true;
  } catch (e) {
    const after = useBoards.getState();
    for (const b of prevBoards) after.upsertBoard(b);
    for (const c of prevCats) after.upsertCategory(c);
    categoryFail(e);
    return false;
  }
}

/**
 * Moves a board (drag & drop, «Переместить в категорию»): one request. When every board the move
 * renumbers is mine to manage — PUT …/boards/order with the changed placements; otherwise (a
 * neighbour I may not manage) PUT /boards/{id}/position with the category: the server shifts the
 * others itself, MANAGE_BOARD is needed on the moved board only.
 */
export async function moveBoardTo(workspaceId: string, boardId: string, to: RoomTarget): Promise<boolean> {
  const s = useBoards.getState();
  const layout = liveLayout(workspaceId);
  const placed: Record<string, { id: string; position: number; categoryId: string }> = {};
  for (const b of workspaceBoards(s.boards, workspaceId)) placed[b.id] = { id: b.id, position: b.position, categoryId: b.categoryId };
  const plan = boardPlacements(planRoomMove(layout, placed, boardId, to));
  if (!plan.length) return true;
  if (plan.every((p) => hasManage(s.boards[p.boardId]))) return commitBoardOrder(workspaceId, plan, []);
  const prev = s.boards[boardId];
  if (!prev) return false;
  const categoryId = to.categoryId ?? '';
  s.upsertBoard({ ...prev, categoryId, position: to.index });
  try {
    const r = await boardsApi.move(boardId, to.index, categoryId);
    if (r.board) useBoards.getState().upsertBoard(r.board);
    return true;
  } catch (e) {
    useBoards.getState().upsertBoard(prev);
    categoryFail(e);
    return false;
  }
}

const hasManage = (b: Board | undefined): boolean => !!b && (b.permissions & BigInt(Permission.MANAGE_BOARD)) !== 0n;

/** Moves a category among the categories (CREATE_BOARDS). */
export function moveBoardCategory(workspaceId: string, categoryId: string, index: number): Promise<boolean> {
  const plan = planCategoryMove(workspaceCategories(useBoards.getState().categories, workspaceId), categoryId, index);
  return commitBoardOrder(workspaceId, [], plan);
}

/** A new category goes on top of the categories (as rooms, owner 28.09). */
export async function createBoardCategory(workspaceId: string, name: string): Promise<BoardCategory | null> {
  try {
    const r = await boardsApi.categories.create(workspaceId, { name });
    const cat = r.category;
    if (!cat) return null;
    const others = workspaceCategories(useBoards.getState().categories, workspaceId);
    useBoards.getState().upsertCategory(cat);
    await commitBoardOrder(workspaceId, [], planNewCategoryFirst(others, cat));
    return cat;
  } catch (e) {
    categoryFail(e);
    return null;
  }
}

/** Inline rename: optimistic, the old name back on a refusal. */
export async function renameBoardCategory(categoryId: string, name: string): Promise<void> {
  const prev = useBoards.getState().categories[categoryId];
  if (!prev || !name || name === prev.name) return;
  useBoards.getState().upsertCategory({ ...prev, name });
  try {
    const r = await boardsApi.categories.update(categoryId, { name });
    if (r.category) useBoards.getState().upsertCategory(r.category);
  } catch (e) {
    useBoards.getState().upsertCategory(prev);
    categoryFail(e);
  }
}

/** Deletes a category: its boards go to «без категории» (BOARD_UPDATE for each follows). */
export async function deleteBoardCategory(categoryId: string): Promise<boolean> {
  try {
    await boardsApi.categories.remove(categoryId);
    useBoards.getState().removeCategory(categoryId);
    return true;
  } catch (e) {
    categoryFail(e);
    return false;
  }
}

// ------------------------------------------------------------------ checklists (ADR-0058 §2)

function checklistFail(e: unknown, workspaceId: string | undefined): void {
  if (reportFeatureError(e, workspaceId)) return;
  if (e instanceof ApiError && e.reason === 'CHECKLIST_LIMIT') toast.error(t('boards.cl.limit'));
  else if (e instanceof ApiError && e.reason === 'CHECKLIST_ITEM_LIMIT') toast.error(t('boards.cl.itemLimit'));
  else if (e instanceof ApiError && e.status === 403) toast.error(t('boards.err.forbidden'));
  else toast.fail(e, t('boards.err.save'));
}

const wsOfTask = (taskId: string): string | undefined => useBoards.getState().tasks[taskId]?.workspaceId;

/** A checklist answer into the store (the checklist and the task's counters). */
function applyChecklist(taskId: string, r: { checklist?: TaskChecklist | undefined; checklistTotal: number; checklistDone: number }): void {
  useBoards.getState().upsertChecklist(taskId, r.checklist, r.checklistTotal, r.checklistDone);
}

/** The checklist that holds an item (and the task of it), from the loaded checklists. */
function findItem(taskId: string, itemId: string): { list: TaskChecklist; index: number } | null {
  for (const c of checklistsOf(useBoards.getState(), taskId)) {
    const index = c.items.findIndex((x) => x.id === itemId);
    if (index >= 0) return { list: c, index };
  }
  return null;
}

/** Puts a changed checklist locally with the counters recomputed (optimistic). */
function localChecklist(taskId: string, next: TaskChecklist): void {
  const lists = checklistsOf(useBoards.getState(), taskId).map((c) => (c.id === next.id ? next : c));
  const n = countItems(lists);
  useBoards.getState().upsertChecklist(taskId, next, n.total, n.done);
}

export async function createChecklist(taskId: string, title: string): Promise<TaskChecklist | null> {
  try {
    const r = await boardsApi.tasks.checklists.create(taskId, title);
    applyChecklist(taskId, r);
    return r.checklist ?? null;
  } catch (e) {
    checklistFail(e, wsOfTask(taskId));
    return null;
  }
}

export async function renameChecklist(taskId: string, checklistId: string, title: string): Promise<void> {
  const prev = checklistsOf(useBoards.getState(), taskId).find((c) => c.id === checklistId);
  if (!prev || !title || title === prev.title) return;
  localChecklist(taskId, { ...prev, title });
  try {
    applyChecklist(taskId, await boardsApi.tasks.checklists.update(checklistId, { title }));
  } catch (e) {
    localChecklist(taskId, prev);
    checklistFail(e, wsOfTask(taskId));
  }
}

export async function deleteChecklist(taskId: string, checklistId: string): Promise<void> {
  try {
    const r = await boardsApi.tasks.checklists.remove(checklistId);
    useBoards.getState().removeChecklist(taskId, checklistId, r.checklistTotal, r.checklistDone);
  } catch (e) {
    checklistFail(e, wsOfTask(taskId));
  }
}

export async function addChecklistItem(taskId: string, checklistId: string, text: string): Promise<boolean> {
  try {
    applyChecklist(taskId, await boardsApi.tasks.checklists.addItem(checklistId, { text }));
    return true;
  } catch (e) {
    checklistFail(e, wsOfTask(taskId));
    return false;
  }
}

/** Ticks / unticks an item: the row and the counters change at once, the answer confirms. */
export async function toggleChecklistItem(taskId: string, itemId: string, done: boolean): Promise<void> {
  const at = findItem(taskId, itemId);
  const item = at?.list.items[at.index];
  if (!at || !item || item.done === done) return;
  localChecklist(taskId, withItem(at.list, toggledItem(item, done, myUserId())));
  try {
    applyChecklist(taskId, await boardsApi.tasks.checklists.updateItem(itemId, { done }));
  } catch (e) {
    const cur = findItem(taskId, itemId);
    const now = cur?.list.items[cur.index];
    if (cur && now) localChecklist(taskId, withItem(cur.list, { ...now, done: item.done, doneBy: item.doneBy }));
    checklistFail(e, wsOfTask(taskId));
  }
}

export async function editChecklistItem(taskId: string, itemId: string, text: string): Promise<void> {
  const at = findItem(taskId, itemId);
  const item = at?.list.items[at.index];
  if (!at || !item || !text || text === item.text) return;
  localChecklist(taskId, withItem(at.list, { ...item, text }));
  try {
    applyChecklist(taskId, await boardsApi.tasks.checklists.updateItem(itemId, { text }));
  } catch (e) {
    const cur = findItem(taskId, itemId);
    const now = cur?.list.items[cur.index];
    if (cur && now) localChecklist(taskId, withItem(cur.list, { ...now, text: item.text }));
    checklistFail(e, wsOfTask(taskId));
  }
}

export async function deleteChecklistItem(taskId: string, itemId: string): Promise<void> {
  try {
    applyChecklist(taskId, await boardsApi.tasks.checklists.removeItem(itemId));
  } catch (e) {
    checklistFail(e, wsOfTask(taskId));
  }
}

/**
 * Drag & drop of an item: to `index` of checklist `toId` (another checklist of the task moves it
 * there). The position is between the new neighbours; the rows move at once.
 */
export async function moveChecklistItem(taskId: string, itemId: string, toId: string, index: number): Promise<void> {
  const lists = checklistsOf(useBoards.getState(), taskId);
  const at = findItem(taskId, itemId);
  const target = lists.find((c) => c.id === toId);
  const item = at?.list.items[at.index];
  if (!at || !item || !target) return;
  const position = itemPosition(target.items, itemId, index);
  const same = at.list.id === toId;
  if (same && target.items.filter((x) => x.id !== itemId && x.position < item.position).length === index) return;
  const moved = { ...item, position, checklistId: toId };
  const before = lists;
  if (same) localChecklist(taskId, withItem(at.list, moved));
  else {
    localChecklist(taskId, { ...at.list, items: at.list.items.filter((x) => x.id !== itemId) });
    localChecklist(taskId, { ...target, items: [...target.items, moved].sort((a, b) => a.position - b.position) });
  }
  try {
    applyChecklist(taskId, await boardsApi.tasks.checklists.updateItem(itemId, { position, ...(same ? {} : { checklistId: toId }) }));
  } catch (e) {
    for (const c of before) localChecklist(taskId, c);
    checklistFail(e, wsOfTask(taskId));
  }
}

/** «Сделать подзадачей»: the item leaves its checklist, the new subtask joins the panel's list. */
export async function convertChecklistItem(taskId: string, itemId: string): Promise<void> {
  try {
    const r = await boardsApi.tasks.checklists.convert(itemId);
    applyChecklist(taskId, r);
    const sub = r.task;
    if (sub) {
      useBoards.getState().upsertTask(sub);
      useTaskDetails.setState((st) => {
        const d = st.byTask[taskId];
        return d && !d.subtasks.includes(sub.id) ? { byTask: { ...st.byTask, [taskId]: { ...d, subtasks: [...d.subtasks, sub.id] } } } : {};
      });
      toast.success(t('boards.cl.converted', { key: sub.key }));
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 422) toast.error(t('boards.cl.convertNested'));
    else if (e instanceof ApiError && e.reason === 'BOARD_TASK_LIMIT') toast.error(taskLimitText(e));
    else checklistFail(e, wsOfTask(taskId));
  }
}

// ------------------------------------------------------------------ webhook (ADR-0058 §4)

export interface WebhookState {
  webhook: BoardWebhook | null;
  /** The signing secret, only right after a save (shown once). */
  secret: string;
}

function webhookFail(e: unknown, workspaceId: string): void {
  if (reportFeatureError(e, workspaceId)) return;
  if (e instanceof ApiError && e.status === 422) toast.error(e.field === 'secret' ? t('boards.hook.badSecret') : t('boards.hook.badUrl'));
  else if (e instanceof ApiError && e.status === 403) toast.error(t('boards.err.forbidden'));
  else if (e instanceof ApiError && e.status === 429) toast.error(t('boards.hook.tooOften'));
  else toast.fail(e, t('boards.err.save'));
}

export async function loadWebhook(boardId: string, signal?: AbortSignal): Promise<BoardWebhook | null> {
  const r = await boardsApi.webhook.get(boardId, signal);
  return r.webhook ?? null;
}

export async function saveWebhook(workspaceId: string, boardId: string, url: string, secret: string): Promise<WebhookState | null> {
  try {
    const r = await boardsApi.webhook.set(boardId, url, secret);
    return { webhook: r.webhook ?? null, secret: r.secret };
  } catch (e) {
    webhookFail(e, workspaceId);
    return null;
  }
}

export async function deleteWebhook(workspaceId: string, boardId: string): Promise<boolean> {
  try {
    await boardsApi.webhook.remove(boardId);
    return true;
  } catch (e) {
    webhookFail(e, workspaceId);
    return false;
  }
}

/** «Проверить»: the receiver's answer in a toast. */
export async function pingWebhook(workspaceId: string, boardId: string): Promise<boolean> {
  try {
    const r = await boardsApi.webhook.ping(boardId);
    if (r.ok) toast.success(t('boards.hook.pingOk', { status: r.status }));
    else toast.error(r.status ? t('boards.hook.pingStatus', { status: r.status }) : t('boards.hook.pingFail', { error: r.error || '—' }));
    return r.ok;
  } catch (e) {
    webhookFail(e, workspaceId);
    return false;
  }
}

// ------------------------------------------------------------------ task milestones (ADR-0063)

function milestoneFail(e: unknown, taskId: string): void {
  if (reportFeatureError(e, wsOfTask(taskId))) return;
  if (e instanceof ApiError && e.reason === 'TASK_MILESTONE_LIMIT') toast.error(t('boards.ms.limit'));
  else if (e instanceof ApiError && e.reason === 'TASK_MILESTONE_AUTO') toast.error(t('boards.ms.auto'));
  else if (e instanceof ApiError && e.status === 403) toast.error(t('boards.err.forbidden'));
  else toast.fail(e, t('boards.err.save'));
}

/** Puts a task's milestones locally (optimistic), the progress recomputed. */
function localMilestones(taskId: string, list: TaskMilestone[]): void {
  const cur = useBoards.getState().tasks[taskId];
  if (!cur) return;
  const p = progressOf(list);
  useBoards.getState().upsertTask({ ...cur, milestones: list, milestoneProgress: cur.milestoneProgress ? { ...cur.milestoneProgress, ...p } : createMsg(TaskMilestoneProgressSchema, p) });
}

const milestonesOf = (taskId: string): TaskMilestone[] => [...(useBoards.getState().tasks[taskId]?.milestones ?? [])];

/** «Вехи» → ✓: a new milestone at the end; true when the server took it. */
export async function createTaskMilestone(taskId: string, name: string, dueOn: string): Promise<boolean> {
  try {
    const r = await boardsApi.tasks.milestones.create(taskId, { name, dueOn });
    if (r.task) useBoards.getState().upsertTask(r.task);
    return true;
  } catch (e) {
    milestoneFail(e, taskId);
    return false;
  }
}

export interface MilestonePatch {
  name?: string;
  dueOn?: string;
  position?: number;
  completed?: boolean;
}

/** Rename / date / order / a person's toggle: the row changes at once, the answer confirms. */
export async function updateTaskMilestone(taskId: string, id: string, patch: MilestonePatch): Promise<void> {
  const before = milestonesOf(taskId);
  const m = before.find((x) => x.id === id);
  if (!m) return;
  const { completed, ...fields } = patch;
  let next: TaskMilestone = { ...m, ...fields };
  if (completed !== undefined) {
    const { completedAt: _drop, ...rest } = next;
    next = completed ? { ...next, completedAt: timestampNow(), completedBy: myUserId() } : { ...rest, completedBy: '' };
  }
  localMilestones(taskId, withMilestone(before, next));
  try {
    const r = await boardsApi.tasks.milestones.update(id, patch);
    if (r.task) useBoards.getState().upsertTask(r.task);
  } catch (e) {
    localMilestones(taskId, before);
    milestoneFail(e, taskId);
  }
}

/** Drag & drop: the milestone at `index` of the task's list (the dragged one excluded). */
export function moveTaskMilestone(taskId: string, id: string, index: number): void {
  const list = milestonesOf(taskId);
  const at = list.findIndex((x) => x.id === id);
  if (at < 0 || at === index) return; // back in its own place
  void updateTaskMilestone(taskId, id, { position: milestonePosition(list, id, index) });
}

export async function deleteTaskMilestone(taskId: string, id: string): Promise<void> {
  const before = milestonesOf(taskId);
  localMilestones(taskId, before.filter((m) => m.id !== id));
  try {
    const r = await boardsApi.tasks.milestones.remove(id);
    if (r.task) useBoards.getState().upsertTask(r.task);
  } catch (e) {
    localMilestones(taskId, before);
    milestoneFail(e, taskId);
  }
}
