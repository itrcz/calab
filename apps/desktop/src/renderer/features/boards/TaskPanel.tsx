import { confirmAction } from '../../components/Confirm';
import * as ContextMenu from '../../components/radix/context-menu';
import * as Dropdown from '../../components/radix/dropdown-menu';
import { BoardFeature, MessageKind, Permission, TaskPriority, TaskRelationKind, WorkspaceRole, taskRoomPermissions, type Board, type BoardMilestone, type FileMeta, type Room, type Task, type LockedTask, BoardStatusType } from '@calaba/protocol';
import {
  Archive,
  ArchiveRestore,
  ArrowRight,
  Bell,
  BellOff,
  Check,
  ChevronRight,
  CircleSlash,
  Copy,
  CopyPlus,
  Crown,
  Ellipsis,
  FolderKanban,
  FolderInput,
  GitFork,
  Link2,
  Loader2,
  Lock,
  Paperclip,
  Plus,
  UserRound,
  X,
} from 'lucide-react';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { fmt } from '../../lib/format';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode, type RefObject } from 'react';
import { ProfileTarget } from '../../components/ProfileTarget';
import { Bar } from '../../components/Bar';
import { PhoneBack } from '../../components/PhoneHeader';
import { useShallow } from 'zustand/react/shallow';
import { Button, CloseButton, IconButton, MOD, Modal, Spinner, Tip, cx } from '../../components/ui';
import { Choice as ChoiceSwitch } from '../../components/Choice';
import { t, type MessageKey } from '../../i18n';
import type { ActivityTab } from '../../lib/boards/activity';
import { approvalsWouldReset, blockedStatusIds, decidedApprovers, gateReason } from '../../lib/boards/approvals';
import { useMobile } from '../../lib/mobile';
import { addAssignee, draftsOf, removeAssignee, replaceAssignee, setLead, setNote, toggleAssignee, MAX_NOTE } from '../../lib/boards/assignees';
import { thumbnailPath, uploadFile } from '../../lib/api/endpoints';
import { loadOlder, markRead, openRoom, revealOlder, type OutgoingFile } from '../../services/chat';
import { isLatestJump, landJump, useChatView } from '../chat/chatView';
import { descriptionScope, historyScope, jumpTargetGone, taskMarkOf } from '../chat/mentionJump';
import { MentionReturn } from '../chat/MentionReturn';
import { subscribeRooms } from '../../services/gateway';
import {
  archiveTask,
  convertTaskToProject,
  copyTaskKey,
  copyTaskLink,
  createTask,
  duplicateTask,
  ensureBoardTasks,
  loadTask,
  moveTaskToBoard,
  openTaskAnywhere,
  restoreTask,
  setAssignees,
  setRelation,
  setSubscription,
  setTaskAttachments,
  pickStatus,
  updateTask,
  useTaskDetails,
} from '../../services/boards';
import { boardsApi } from '../../services/boardsApi';
import { taskMilestonesOf, useBoards, workspaceBoards } from '../../stores/boards';
import { milestoneState } from '../../lib/boards/milestones';
import { useBoardsUi } from '../../stores/boardsUi';
import { EMPTY_ROOM_MESSAGES, useMessages, type RoomMessages } from '../../stores/messages';
import { useRooms } from '../../stores/rooms';
import { myUserId, useSession } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { memberName, useFormerInfo, useMemberName, useWorkspaces } from '../../stores/workspaces';
import { BotConsentPrompt } from '../people/BotConsentPrompt';
import { FormerChip } from '../people/MemberBits';
import { Composer, toOutgoing } from '../chat/Composer';
import { buildMetas, dayKey, type RowMeta } from '../chat/grouping';
import { orderComments, reverseMetas, type CommentOrder } from '../../lib/boards/commentOrder';
import { MessageRow, SystemRow } from '../chat/MessageBubble';
import { useChatSelect } from '../chat/chatSelect';
import { SelectionBar } from '../chat/SelectionBar';
import { useFileDrop } from '../chat/useFileDrop';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';
import { DRAG_USER, dragKind } from '../calendar/dragState';
import { featureOn, type Disabled } from '../../lib/boards/features';
import { checkboxStatus, sortSubtasks, SUBTASK_SORTS, type SubtaskSort } from '../../lib/boards/subtaskRows';
import { relationRows, removeArgs, type RelationGroup } from '../../lib/boards/relations';
import { useLinkChoices } from './MarkAsMenu';
import { ApprovalsSection } from './Approvals';
import { WatchersSection } from './Watchers';
import { GitSection, PrSection, ReleaseValues } from './GitLinks';
import { ProjectProp, openProjectFrom } from './ProjectProp';
import { AttachmentTile } from './AttachmentTile';
import { SectionHeading } from './SectionHeading';
import { DescriptionView } from './DescriptionView';
import { taskKeyRenderer } from './TaskKeyLink';
import { mentionedIds } from '../../lib/boards/externals';
import { confirmExternals, externalsOf } from '../../services/externals';
import { mentionKeys } from '../../lib/boards/taskKeys';
import { linkOrigins } from '../../services/links';
import { descriptionToDoc, docToDescription } from './descriptionDoc';
import { dropDescriptionDraft, holdDescriptionDraft, useDescriptionDraft } from './descriptionDraft';
import { RichDescription } from './RichDescription';
import { preloadWikiEditor, type UploadedImage, type WikiEditorApi } from '../wiki/editor';
import type { PmNode } from '@calaba/wiki-doc/markdown';
import { AttachmentImg } from '../../components/AttachmentImg';
import { THUMB_LARGE, thumbWidthPath } from '../../lib/thumbs';
import { openAttachment } from '../../services/files';
import { TaskDates } from './TaskDates';
import { TaskKeyJump } from './TaskKeyJump';
import { Checklists } from './Checklists';
import { MilestoneDiamond, TaskMilestones } from './TaskMilestones';
import { TaskHistory } from './TaskHistory';
import { LabelsOverflow } from './LabelsOverflow';
import { AssigneeMenu, ChoiceMenu, DateMenu, EstimateMenu, LabelMenu, MemberAvatar, MilestoneMenu, PriorityMenu, StatusMenu, estimateLabel, useToday, type Choice } from './menus';
import { StatusSpansTip } from './StatusSpansTip';
import { taskChoices } from './taskChoices';
import { doneType, editLockKey, hasBit, mayArchiveTask, mayConvertToProject, mayEditTask, mayRestoreTask, CREATE_TASKS, MANAGE_BOARD } from './model';
import { useDisabledFeatures, useEstimateScale, useFeatureOn } from './useBoardView';
import { useBoardScoped, useTaskPerms } from './useTaskPerms';
import { auxOpenProps, taskPath, useTaskAux } from '../../lib/newTab';
import { fittingFiles } from '../../services/uploadLimit';
import { PRIORITY_LABEL, PriorityIcon, StatusIcon, formatDue, isOverdue } from './visuals';

const TITLE_MAX = 200;
const DESCRIPTION_MAX = 20000;
/** Attachments of a task (the server's limit). */
const ATTACH_MAX = 20;

/** A «light» task: the server counts files, none are loaded (a board list, an event with another count). */
export function lacksFiles(task: Task | undefined): boolean {
  return !!task && task.attachmentCount > 0 && task.attachments.length === 0;
}

/**
 * CBF-160 safety net: the open card lost its files to a light copy (the count diverged) — fetch it
 * again. Only on the change to «light» while the same task stays open: the open itself is loaded
 * by the caller (no double GET / mark-read), and a server answer that stays empty is no new change (no loop).
 */
export function useRefetchLostFiles(taskId: string, lacks: boolean): void {
  const prev = useRef({ taskId, lacks });
  useEffect(() => {
    const was = prev.current;
    prev.current = { taskId, lacks };
    if (lacks && !was.lacks && was.taskId === taskId) void loadTask(taskId);
  }, [taskId, lacks]);
}

/**
 * The task on the phone (ADR-0042 §5, ADR-0073): a full-screen pushed page with «←». One scroll:
 * title (inline), description (markdown-lite with attachments), properties — status, priority,
 * assignees with the lead and «за что отвечает», labels, dates, estimate, milestone, parent —
 * subtasks, relations and the activity; the chat composer at the bottom. The desktop shows the
 * same sections in two columns (TaskView.tsx); the pieces below are shared.
 */
export function TaskPanel({ taskId }: { taskId: string }): ReactNode {
  const task = useBoards((s) => s.tasks[taskId]);
  useEffect(() => {
    void loadTask(taskId);
  }, [taskId]);
  useRefetchLostFiles(taskId, lacksFiles(task));
  const close = (): void => useBoardsUi.getState().openTask(null);
  // Ends above the phone keyboard (--kb-inset, lib/mobile.ts), so the comment box stays visible.
  const shell = 'mat-content fixed inset-x-0 top-0 bottom-[var(--kb-inset,0px)] z-[var(--z-modal)] flex min-w-0 flex-col pt-[var(--safe-top)]';
  if (!task) {
    return (
      <aside className={shell} aria-label={t('boards.task')} data-testid="task-panel">
        <div className="flex h-12 items-center justify-end px-2">
          <CloseButton onClick={close} />
        </div>
        <div className="grid flex-1 place-items-center">
          <Spinner />
        </div>
      </aside>
    );
  }
  return (
    <aside className={shell} aria-label={`${task.key} ${task.title}`} data-testid="task-panel">
      <PanelBody task={task} onClose={close} />
    </aside>
  );
}

function PanelBody({ task, onClose }: { task: Task; onClose: () => void }): ReactNode {
  const perms = useTaskPerms(task);
  const scoped = useBoardScoped(task.boardId);
  const boardName = useBoards((s) => s.boards[task.boardId]?.name ?? '');
  const detail = useTaskDetails((s) => s.byTask[task.id]);
  const room = useRooms((s) => (task.roomId ? s.byId[task.roomId] : undefined));
  const me = myUserId();
  const canEdit = mayEditTask(task, perms, me);
  // Board features (ADR-0058 §3): a disabled feature's fields and sections are hidden, data kept.
  const disabled = useDisabledFeatures(task.boardId);
  const on = (f: BoardFeature): boolean => featureOn(disabled, f);
  const scroller = useRef<HTMLDivElement>(null);
  const toEnd = useCallback(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  const scrollerEl = useCallback(() => scroller.current, []);
  const composerOnTop = useComposerOnTop();
  return (
    <>
      <PanelHeader task={task} boardName={boardName} perms={perms} scoped={scoped} onClose={onClose} />
      <ArchivedBanner task={task} />
      <div ref={scroller} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto" data-testid="task-scroll">
        <TaskMentionReturn taskId={task.id} roomId={room?.id ?? ''} scroller={scrollerEl} at="top" />
        {/* No dock under the scroller when the composer is on top: the list itself clears the phone's home indicator. */}
        <div className={cx('flex flex-col gap-5 px-5 pb-6 pt-4', composerOnTop && 'mobile:pb-[calc(1.5rem+var(--safe-bottom))]')}>
          <TitleEditor task={task} canEdit={canEdit} />
          {task.parentId ? <SubtaskOfLine task={task} /> : null}
          <TaskDates id={task.id} />
          <DescriptionEditor key={task.id} task={task} canEdit={canEdit} attachments={on(BoardFeature.ATTACHMENTS)} />
          {on(BoardFeature.ATTACHMENTS) ? <TaskFiles task={task} canEdit={canEdit} /> : null}
          {/* Git links (ADR-0060 §4): under the files; its own subscriber, nothing when none. */}
          {on(BoardFeature.GIT_LINKS) ? <PrSection taskId={task.id} canEdit={canEdit} /> : null}
          {on(BoardFeature.GIT_LINKS) ? <GitSection taskId={task.id} canEdit={canEdit} /> : null}
          <Properties task={task} canEdit={canEdit} perms={perms} scoped={scoped} disabled={disabled} />
          {/* Watchers (ADR-0076): their own collapsible section, collapsed by default. */}
          <WatchersSection task={task} canEdit={canEdit} />
          {/* Milestones inside the task (ADR-0063): top-level tasks only; their own subscriber. */}
          {on(BoardFeature.MILESTONES) && !task.parentId ? <TaskMilestones taskId={task.id} canEdit={canEdit} /> : null}
          {/* Checklists: their own subscriber (a toggle re-renders that section only, ADR-0058 §2). */}
          {on(BoardFeature.CHECKLISTS) ? <Checklists taskId={task.id} workspaceId={task.workspaceId} canEdit={canEdit} subtasks={on(BoardFeature.SUBTASKS) && !task.parentId} /> : null}
          {on(BoardFeature.SUBTASKS) ? <Subtasks task={task} ids={detail?.subtasks ?? []} canCreate={hasBit(perms, CREATE_TASKS) && !scoped} canEdit={canEdit} /> : null}
          {on(BoardFeature.RELATIONS) ? <Relations task={task} ids={detail?.related ?? []} canEdit={canEdit} /> : null}
          {room ? <Activity task={task} room={room} toEnd={toEnd} commentsOff={!on(BoardFeature.COMMENTS)} composer={composerOnTop ? <CommentBox key={room.id} task={task} room={room} perms={perms} commentsOff={!on(BoardFeature.COMMENTS)} className="" autoFocus={false} flush /> : undefined} /> : <div className="grid h-16 place-items-center"><Spinner /></div>}
        </div>
        <TaskMentionReturn taskId={task.id} roomId={room?.id ?? ''} scroller={scrollerEl} at="bottom" />
      </div>
      {room && !composerOnTop ? <CommentBox key={room.id} task={task} room={room} perms={perms} commentsOff={!on(BoardFeature.COMMENTS)} /> : null}
    </>
  );
}

function PanelHeader({ task, boardName, perms, scoped, onClose }: { task: Task; boardName: string; perms: bigint | undefined; scoped: boolean; onClose: () => void }): ReactNode {
  const subscribed = task.subscribed && !task.muted;
  const parent = useBoards((s) => (task.parentId ? s.tasks[task.parentId] : undefined));
  const searchFrom = useBoardsUi((s) => s.searchFrom);
  return (
    <Bar plain className="group/hdr gap-1 pl-2 pr-2" data-testid="task-panel-header">
      <PhoneBack />
      {/* Phone, the key field open (TaskKeyJump): the crumbs make room for it. */}
      {/* From a «Все задачи» search (#89) the path starts there; the phone has room for one crumb. */}
      <button type="button" onClick={onClose} className={cx('min-w-0 truncate rounded-[var(--radius-icon)] px-2 text-caption text-muted hover:bg-hover hover:text-fg mobile:tap-h mobile:group-has-[[data-key-editing]]/hdr:hidden', parent && 'mobile:hidden')} title={searchFrom ? t('boards.crumb.back') : undefined} data-testid={searchFrom ? 'panel-crumb-search' : 'panel-crumb-board'}>
        {searchFrom ? `${t('boards.myTasks')} › ${t('boards.crumb.search', { q: searchFrom })}` : boardName}
      </button>
      {/* A subtask on the phone: the parent is the one crumb (the board's would push «✕» off a 375 px screen). */}
      {parent ? (
        <>
          <ChevronRight className="size-3.5 shrink-0 text-faint mobile:hidden" aria-hidden />
          <button type="button" onClick={() => useBoardsUi.getState().openTask(parent.id)} {...auxOpenProps(taskPath(parent.key))} className="shrink-0 rounded-[var(--radius-icon)] px-1 text-caption tabular-nums text-muted hover:bg-hover hover:text-fg mobile:tap-h mobile:group-has-[[data-key-editing]]/hdr:hidden" data-testid="panel-crumb-parent">
            {parent.key}
          </button>
        </>
      ) : null}
      <ChevronRight className="size-3.5 shrink-0 text-faint mobile:group-has-[[data-key-editing]]/hdr:hidden" aria-hidden />
      <TaskKeyJump taskKey={task.key} workspaceId={task.workspaceId} className="shrink-0 rounded-[var(--radius-icon)] px-1 text-caption font-medium tabular-nums text-fg hover:bg-hover mobile:tap-h" />
      <span className="flex-1 mobile:group-has-[[data-key-editing]]/hdr:hidden" />
      <FilesJump task={task} />
      <IconButton label={subscribed ? t('boards.unsubscribe') : t('boards.subscribe')} active={subscribed} onClick={() => void setSubscription(task.id, subscribed)} className={cx(subscribed && 'mobile:bg-transparent mobile:text-accent-text')} data-testid="panel-subscribe">
        {/* phone: the state is the icon (filled accent bell), not a grey plate */}
        {subscribed ? <Bell className="size-4 mobile:size-5 mobile:fill-current" aria-hidden /> : <BellOff className="size-4 mobile:size-5" aria-hidden />}
      </IconButton>
      {/* Phone: no room next to «📎 N»; the link is copied from ⋯. */}
      <IconButton label={t('boards.copyLink')} onClick={() => copyTaskLink(task.key)} className="mobile:hidden">
        <Link2 className="size-4" aria-hidden />
      </IconButton>
      <TaskMoreMenu task={task} perms={perms} scoped={scoped} />
      <CloseButton size="md" onClick={onClose} shortcut="" data-testid="task-close" />
    </Bar>
  );
}

/** Boards a task can be moved to (MANAGE_BOARD there), as `id\0emoji name`. */
export function useMoveTargets(task: Pick<Task, 'workspaceId' | 'boardId'>): string[] {
  return useBoards(useShallow((s) => workspaceBoards(s.boards, task.workspaceId).filter((b) => b.id !== task.boardId && hasBit(b.permissions, MANAGE_BOARD)).map((b) => `${b.id}\u0000${b.emoji} ${b.name}`)));
}

/**
 * «Задача в архиве» (the task view and the phone panel): the task is read-only; «Восстановить»
 * returns it to the board for those the server allows (EDIT_TASKS, or the author).
 */
export const ArchivedBanner = memo(function ArchivedBanner({ task }: { task: Task }): ReactNode {
  const perms = useTaskPerms(task);
  const can = mayRestoreTask(task, perms, myUserId());
  const [busy, setBusy] = useState(false);
  if (!task.archivedAt) return null;
  const when = fmt.dateTime(new Date(timestampMs(task.archivedAt)), 'short');
  return (
    <div className="flex shrink-0 items-center gap-3 border-b border-line bg-hover px-4 py-2 text-control mobile:flex-wrap" role="status" data-testid="archived-banner">
      <Archive className="size-4 shrink-0 text-muted" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="font-medium text-fg">{t('boards.archiveBanner')}</span>
        <span className="text-muted"> · {t('boards.archivedOn', { when })}</span>
      </span>
      {can ? (
        <Button
          size="sm"
          variant="secondary"
          busy={busy}
          onClick={() => {
            setBusy(true);
            void restoreTask(task.id).finally(() => setBusy(false));
          }}
          data-testid="archived-restore"
        >
          <ArchiveRestore className="size-4" aria-hidden /> {t('boards.restore')}
        </Button>
      ) : null}
    </div>
  );
});

/** «Превратить в проект»: asks first (the task is archived, the subtasks leave it), then converts. */
async function convert(task: Task): Promise<void> {
  if (await confirmAction(t('projects.convertTitle', { title: task.title }), t('projects.convertText'), t('projects.convert'), 'primary')) await convertTaskToProject(task.id);
}

/** The task's «⋯»: copy the key / link, duplicate, move to a board, archive. */
export function TaskMoreMenu({ task, perms, scoped }: { task: Task; perms: bigint | undefined; scoped: boolean }): ReactNode {
  const boards = useMoveTargets(task);
  const me = myUserId();
  const canDuplicate = hasBit(perms, CREATE_TASKS) && !scoped;
  const canMove = boards.length > 0 && !scoped && hasBit(perms, MANAGE_BOARD);
  const canArchive = mayArchiveTask(task, perms, me);
  const canConvert = mayConvertToProject(task, perms, useFeatureOn(task.boardId, BoardFeature.PROJECTS)) && !scoped;
  // Copying the key and the link is open to every reader, an archived task too; the phone has no
  // link button in the header. An archived task is otherwise read-only: «Восстановить» (the
  // banner) is its one action.
  const live = !task.archivedAt;
  const edits = live && (canDuplicate || canMove || canConvert);
  // «Открыть проект» (ADR-0184 §B): while the task's project is on its board.
  const hasProject = useBoards((s) => !!task.projectId && !!s.boards[task.boardId]?.projects.some((p) => p.id === task.projectId));
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <IconButton tip={false} label={t('boards.more')} className="data-[state=open]:bg-active" data-testid="panel-more">
          <Ellipsis className="size-4" aria-hidden />
        </IconButton>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={cx(menuBox, 'w-60')} sideOffset={4} align="end" collisionPadding={16}>
          <Dropdown.Item className={menuItem} onSelect={() => copyTaskKey(task.key)} data-testid="panel-copy-key">
            <Copy className="size-4" aria-hidden /> {t('boards.copyKey')}
          </Dropdown.Item>
          <Dropdown.Item className={menuItem} onSelect={() => copyTaskLink(task.key)} data-testid="panel-copy-link">
            <Link2 className="size-4" aria-hidden /> {t('boards.copyLink')}
          </Dropdown.Item>
          {hasProject ? (
            <Dropdown.Item className={menuItem} onSelect={() => openProjectFrom(task.workspaceId, task.boardId, task.projectId)} data-testid="panel-open-project">
              <FolderKanban className="size-4" aria-hidden /> {t('projects.openProject')}
            </Dropdown.Item>
          ) : null}
          {edits || (live && canArchive) ? <Dropdown.Separator className={menuSeparator} /> : null}
          {live && canDuplicate ? (
            <Dropdown.Item className={menuItem} onSelect={() => void duplicateTask(task.id).then((c) => c && useBoardsUi.getState().openTask(c.id))}>
              <CopyPlus className="size-4" aria-hidden /> {t('boards.duplicate')}
            </Dropdown.Item>
          ) : null}
          {live && canMove ? (
            <Dropdown.Sub>
              <Dropdown.SubTrigger className={cx(menuItem, 'data-[state=open]:not-data-[highlighted]:bg-hover')}>
                <FolderInput className="size-4" aria-hidden /> <span className="flex-1">{t('boards.moveToBoard')}</span> <ChevronRight className="size-4" aria-hidden />
              </Dropdown.SubTrigger>
              <Dropdown.Portal>
                <Dropdown.SubContent className={cx(menuBox, 'w-56')} sideOffset={4} collisionPadding={16}>
                  {boards.map((x) => {
                    const [id = '', label = ''] = x.split('\u0000');
                    return (
                      <Dropdown.Item key={id} className={menuItem} onSelect={() => void moveTaskToBoard(task.id, id)}>
                        {label}
                      </Dropdown.Item>
                    );
                  })}
                </Dropdown.SubContent>
              </Dropdown.Portal>
            </Dropdown.Sub>
          ) : null}
          {live && canConvert ? (
            <Dropdown.Item className={menuItem} onSelect={() => void convert(task)} data-testid="panel-convert">
              <FolderKanban className="size-4" aria-hidden /> {t('projects.convert')}
            </Dropdown.Item>
          ) : null}
          {live && canArchive ? (
            <>
              {edits ? <Dropdown.Separator className={menuSeparator} /> : null}
              <Dropdown.Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void archiveTask(task.id)} data-testid="panel-archive">
                <Archive className="size-4" aria-hidden /> {t('boards.archive')}
              </Dropdown.Item>
            </>
          ) : null}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

// ------------------------------------------------------------------ title / description

/**
 * Editing the title, description or attachments resets all votes (ADR-0049 §3): when a vote is
 * already decided, `guard(go, cancel)` asks first and runs `go` only on «Изменить и сбросить».
 * Render `dialog` next to the editor.
 */
function useResetGuard(task: Task): { guard: (go: () => void, cancel?: () => void) => void; dialog: ReactNode } {
  const disabled = useDisabledFeatures(task.boardId);
  const [ask, setAsk] = useState<{ go: () => void; cancel?: () => void } | null>(null);
  const would = approvalsWouldReset(task, disabled);
  const guard = (go: () => void, cancel?: () => void): void => {
    if (would) setAsk({ go, cancel });
    else go();
  };
  const decided = decidedApprovers(task);
  const close = (ok: boolean): void => {
    const a = ask;
    setAsk(null);
    if (a) (ok ? a.go : (a.cancel ?? (() => undefined)))();
  };
  const dialog = ask ? (
    <Modal
      open
      onClose={() => close(false)}
      title={t('boards.resetTitle')}
      description={t('boards.resetText', { n: decided.length, m: task.approvers.length, names: decided.map((a) => memberName(task.workspaceId, a.userId)).join(', ') })}
      footer={
        <>
          <Button variant="secondary" onClick={() => close(false)}>
            {t('common.cancel')}
          </Button>
          <Button variant="destructive" onClick={() => close(true)} data-testid="approvals-reset-confirm">
            {t('boards.resetConfirm')}
          </Button>
        </>
      }
    >
      {null}
    </Modal>
  ) : null;
  return { guard, dialog };
}

export function TitleEditor({ task, canEdit, large = false }: { task: Task; canEdit: boolean; large?: boolean }): ReactNode {
  const { guard, dialog } = useResetGuard(task);
  const [v, setV] = useState(task.title);
  const ref = useRef<HTMLTextAreaElement>(null);
  // A title changed elsewhere (TASK_UPDATE) replaces the field (derived during render).
  const [prev, setPrev] = useState(task.title);
  if (prev !== task.title) {
    setPrev(task.title);
    setV(task.title);
  }
  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [v]);
  const save = (): void => {
    const next = v.trim();
    if (!next) setV(task.title);
    else if (next !== task.title) guard(() => void updateTask(task.id, { title: next }), () => setV(task.title));
  };
  return (
    <>
    <textarea
      ref={ref}
      value={v}
      rows={1}
      readOnly={!canEdit}
      maxLength={TITLE_MAX}
      onChange={(e) => setV(e.target.value.replace(/\n/g, ' '))}
      onBlur={save}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          (e.target as HTMLTextAreaElement).blur();
        }
        if (e.key === 'Escape') {
          setV(task.title);
          (e.target as HTMLTextAreaElement).blur();
        }
      }}
      aria-label={t('boards.taskTitle')}
      className={cx('selectable w-full resize-none overflow-hidden rounded-[var(--radius-row)] bg-transparent font-semibold text-fg outline-none focus-visible:bg-hover', large ? 'text-large leading-[34px]' : 'text-title leading-[26px]')}
      data-testid="task-title"
    />
    {dialog}
    </>
  );
}

const FILES_ID = (id: string): string => `task-files-${id}`;

/**
 * The «Файлы (N)» block of the task card (CBF-208): its own heading like «Чек-листы», every file a
 * tile (AttachmentTile) and «Прикрепить» as a separate button of the block — not a lookalike of a
 * file. Editing the files resets approvals like the description does (useResetGuard).
 */
export const TaskFiles = memo(function TaskFiles({ task, canEdit }: { task: Task; canEdit: boolean }): ReactNode {
  const { guard, dialog } = useResetGuard(task);
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const files = task.attachments;
  const attach = async (picked: FileList | null): Promise<void> => {
    if (!picked?.length) return;
    setBusy(true);
    try {
      const ids = files.map((a) => a.id);
      for (const f of [...picked].slice(0, ATTACH_MAX - ids.length)) ids.push((await uploadFile(boardsApi.uploadPath(task.boardId), f, f.name, () => undefined).promise).id);
      await setTaskAttachments(task.id, ids);
    } catch (e) {
      toast.fail(e, t('boards.err.save'));
    } finally {
      setBusy(false);
    }
  };
  // A stable «×» for the memo tiles: the latest guard and files come through a ref.
  const latest = useRef({ guard, files, id: task.id });
  useLayoutEffect(() => {
    latest.current = { guard, files, id: task.id };
  });
  const remove = useCallback((f: FileMeta): void => {
    const { guard: g, files: cur, id } = latest.current;
    g(() => void setTaskAttachments(id, cur.filter((x) => x.id !== f.id).map((x) => x.id)));
  }, []);
  if (!files.length && !canEdit) return null;
  return (
    <section id={FILES_ID(task.id)} className="flex scroll-mt-3 flex-col gap-2" aria-label={t('boards.files')} data-testid="task-files">
      <div className="flex items-center gap-2">
        <SectionHeading icon={Paperclip} title={t('boards.files')}>
          {files.length ? <span className="tabular-nums" data-testid="task-files-count">({files.length})</span> : null}
        </SectionHeading>
        <span className="flex-1" />
        {canEdit ? (
          <>
            {/* A section action like «Добавить чек-лист»: a quiet 32 px button on the phone too (its 44 px target via `before:`). */}
            <button
              type="button"
              disabled={busy || files.length >= ATTACH_MAX}
              aria-busy={busy || undefined}
              onClick={() => guard(() => file.current?.click())}
              className="relative flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--radius-row)] px-2 text-control text-muted hover:bg-hover hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent mobile:before:absolute mobile:before:-inset-y-1.5 mobile:before:inset-x-0 mobile:before:content-['']"
              data-testid="task-attach"
            >
              {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Plus className="size-3.5" aria-hidden />} {t('boards.attach')}
            </button>
            <input ref={file} type="file" multiple hidden onChange={(e) => void attach(e.target.files)} />
          </>
        ) : null}
      </div>
      {files.length ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2 mobile:grid-cols-1">
          {files.map((f) => (
            <AttachmentTile key={f.id} file={f} list={files} onRemove={canEdit ? remove : undefined} />
          ))}
        </div>
      ) : null}
      {dialog}
    </section>
  );
});

/**
 * «📎 3» in the task card header (CBF-208): the files are visible without scrolling the
 * description, a click scrolls to the «Файлы» block. Nothing when there are none or the board's
 * attachments are off.
 */
export const FilesJump = memo(function FilesJump({ task }: { task: Task }): ReactNode {
  const disabled = useDisabledFeatures(task.boardId);
  const n = Math.max(task.attachmentCount, task.attachments.length);
  if (!n || !featureOn(disabled, BoardFeature.ATTACHMENTS)) return null;
  return (
    <button
      type="button"
      onClick={() => document.getElementById(FILES_ID(task.id))?.scrollIntoView({ block: 'start' })}
      aria-label={t('boards.filesJump', { n })}
      title={t('boards.files')}
      className="flex h-8 shrink-0 items-center gap-1 rounded-[var(--radius-icon)] px-2 text-caption tabular-nums text-muted hover:bg-hover hover:text-fg mobile:tap-h"
      data-testid="task-files-jump"
    >
      <Paperclip className="size-3.5" aria-hidden /> {n}
    </button>
  );
});

/** A picture of the description (CBF-59): the task's attachment shown in place; a click opens the Lightbox. */
const DescriptionImage = memo(function DescriptionImage({ id, name, list }: { id: string; name: string; list: readonly FileMeta[] }): ReactNode {
  const f = list.find((x) => x.id === id);
  if (!f) return <span className="block text-caption text-faint">{name || t('boards.imageGone')}</span>;
  return (
    // Not a <button>: the description is itself a button («edit»); the chip below the text is the keyboard path.
    <div
      onClick={(e) => { e.stopPropagation(); openAttachment(f, list); }}
      className="max-w-full cursor-zoom-in"
      data-testid="task-description-img"
    >
      <AttachmentImg f={f} thumb={thumbWidthPath(thumbnailPath(f.id), THUMB_LARGE)} alt={name} loading="lazy" className="wiki-image-img" />
    </div>
  );
});

/** Changed since editing started, or null when the editor is not there yet (nothing typed). */
function draftOf(api: WikiEditorApi | null, base: string): string | null {
  if (!api || api.editor.isDestroyed) return null;
  const next = docToDescription(api.getJSON() as PmNode);
  return next === base ? null : next;
}

/** A hidden window or the system file picker took the focus: not a blur that ends editing. */
const windowBlur = (): boolean => !document.hasFocus();

/**
 * The description (docs/08 «Доски»): the markdown-lite read view; a click turns it into the rich
 * editor in place (RichDescription, owner 23.10) — saved on blur, ⌘↩ or «Готово», Esc cancels
 * (asks first when something changed). The editor is uncontrolled: typing never re-renders this.
 */
/**
 * A jump to the reader's mention in the description (a MENTIONED notice without a comment,
 * CBF-322): the first mention of the user is centred and its block (paragraph, list item,
 * heading, quote) lit with the reveal's tint and ring for the highlight's 1.8 s; no such mention
 * any more (or the description is being edited): a toast, nothing lit. The block is lit through
 * its class (the view's rows are plain DOM of DescriptionView, not re-rendered for it).
 */
function useDescriptionJump(taskId: string, view: RefObject<HTMLElement | null>): void {
  const scope = descriptionScope(taskId);
  const jump = useChatView((s) => (s.jump?.roomId === scope ? s.jump : null));
  const block = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!jump) return;
    useChatView.getState().clearJump();
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!isLatestJump(jump.seq)) return;
        const chip = view.current?.querySelector<HTMLElement>(`[data-mention-user="${CSS.escape(jump.messageId)}"]`);
        if (!chip) {
          toast.info(t('boards.mentionGone'));
          return;
        }
        block.current = chip.closest<HTMLElement>('p, li, h1, h2, h3, h4, h5, h6, blockquote') ?? chip;
        chip.scrollIntoView({ block: 'center' });
        landJump(jump);
      }),
    );
  }, [jump, view]);
  // The highlight's key is the mentioned user (the jump's target); only the view that landed has a block.
  const lit = useChatView((s) => s.highlight !== null && s.highlight === myUserId());
  useEffect(() => {
    block.current?.classList.toggle('row-highlight', lit);
  }, [lit]);
}

export function DescriptionEditor({ task, canEdit, attachments }: { task: Task; canEdit: boolean; attachments: boolean }): ReactNode {
  const { guard, dialog } = useResetGuard(task);
  const viewRef = useRef<HTMLDivElement>(null);
  useDescriptionJump(task.id, viewRef);
  const [open, setEditing] = useState(false);
  // A draft that outlived its editor (the task was closed during the question below): go on with it.
  const held = useDescriptionDraft(task.id);
  const editing = open || (canEdit && held !== undefined);
  const disabled = useDisabledFeatures(task.boardId);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [discard, setDiscard] = useState(false);
  const api = useRef<WikiEditorApi | null>(null);
  /** The description as the editor writes it back untouched (a save without edits is no save). */
  const base = useRef('');
  /** Pictures uploading: a blur meanwhile keeps the editor (the picture lands in it). */
  const uploads = useRef(0);
  /** A save waits for the reset prompt: no second one from the blur it causes. */
  const asking = useRef(false);
  const live = useRef(task);
  useLayoutEffect(() => {
    live.current = task;
  });

  const start = (): void => {
    if (!canEdit || editing) return;
    base.current = docToDescription(descriptionToDoc(task.description));
    setEditing(true);
  };
  const close = (): void => {
    asking.current = false;
    api.current = null;
    dropDescriptionDraft(task.id);
    setDiscard(false);
    setEditing(false);
  };
  const save = (): void => {
    if (asking.current) return;
    const next = draftOf(api.current, base.current);
    if (next === null || next === task.description) {
      close();
      return;
    }
    if (next.length > DESCRIPTION_MAX) {
      toast.error(t('boards.descriptionTooLong', { n: DESCRIPTION_MAX.toLocaleString() }));
      return;
    }
    asking.current = true;
    // Cancelling a prompt keeps the editor open with the draft.
    const stay = (): void => {
      asking.current = false;
      if (mounted.current) {
        api.current?.focus();
        return;
      }
      // The task was closed or switched meanwhile: back to it, with the draft in the editor.
      holdDescriptionDraft(task.id, next);
      openTaskAnywhere(task);
    };
    const go = (): void => {
      // The reset prompt is this component's: gone with it, so it is asked again from the editor.
      if (!mounted.current && approvalsWouldReset(live.current, disabled)) {
        stay();
        return;
      }
      guard(() => {
        close();
        void updateTask(task.id, { description: next });
      }, stay);
    };
    // A new @mention of someone who is not an employee opens the task to them: ask first (ADR-0199).
    const was = new Set(mentionedIds(task.description));
    const ext = externalsOf(task.workspaceId, mentionedIds(next).filter((id) => !was.has(id)));
    if (!ext.length) go();
    // The editor takes the focus back once the dialog is gone (Radix returns it on unmount).
    else void confirmExternals(task.workspaceId, task.boardId, ext, [task.id]).then((ok) => (ok ? go() : window.setTimeout(stay, 30)));
  };
  const cancel = (): void => {
    if (draftOf(api.current, base.current) === null) {
      close();
      return;
    }
    asking.current = true; // the prompt takes the focus: that blur is no save
    setDiscard(true);
  };
  const keep = (): void => {
    asking.current = false;
    setDiscard(false);
    api.current?.focus();
  };
  const onKey = (e: KeyboardEvent): boolean => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save();
    else if (e.key === 'Escape') cancel();
    else return false;
    // The board's own keys (Esc closes the task) never see these.
    e.stopPropagation();
    return true;
  };
  const keyRef = useRef(onKey);
  useLayoutEffect(() => {
    keyRef.current = onKey;
  });
  const stableKey = useCallback((e: KeyboardEvent) => keyRef.current(e), []);
  const heldRef = useRef(held);
  useLayoutEffect(() => {
    heldRef.current = held;
  });
  const onReady = useCallback((a: WikiEditorApi | null) => {
    api.current = a;
    if (a && heldRef.current !== undefined) base.current = docToDescription(descriptionToDoc(live.current.description));
    a?.focus('end');
  }, []);
  // CBF-59: a picture pasted / dropped / picked in the editor becomes an attachment of the task at once; the text refers to it.
  const upload = useCallback(
    async (f: File): Promise<UploadedImage> => {
      const cur = live.current;
      if (cur.attachments.length >= ATTACH_MAX) throw new Error('too many attachments');
      uploads.current++;
      try {
        const up = await uploadFile(boardsApi.uploadPath(cur.boardId), f, f.name || 'image.png', () => undefined).promise;
        await setTaskAttachments(cur.id, [...live.current.attachments.map((a) => a.id), up.id]);
        return { fileId: up.id, width: up.width, height: up.height };
      } finally {
        uploads.current--;
      }
    },
    [],
  );
  const image = useCallback((id: string, name: string) => <DescriptionImage id={id} name={name} list={task.attachments} />, [task.attachments]);
  const keys = useMemo(() => taskKeyRenderer(task.id, task.workspaceId, false), [task.id, task.workspaceId]);
  const view = (
    <div
      ref={viewRef}
      role={canEdit && !editing ? 'button' : undefined}
      tabIndex={canEdit && !editing ? 0 : undefined}
      onClick={start}
      onPointerEnter={canEdit ? preloadWikiEditor : undefined}
      onFocus={canEdit ? preloadWikiEditor : undefined}
      onKeyDown={(e) => e.key === 'Enter' && start()}
      className={cx('selectable min-h-8 rounded-[var(--radius-row)] text-body', canEdit && 'cursor-text hover:bg-[color-mix(in_srgb,var(--color-fill)_40%,transparent)]', !task.description && 'text-faint')}
      data-testid="task-description"
    >
      {task.description ? <DescriptionView workspaceId={task.workspaceId} description={task.description} image={image} taskKeys={keys} /> : canEdit ? t('boards.descriptionPlaceholder') : t('boards.noDescription')}
    </div>
  );
  return (
    <section className="flex flex-col gap-2" aria-label={t('boards.description')}>
      {editing ? (
        <div
          className="flex flex-col gap-1"
          onBlur={(e) => {
            const to = e.relatedTarget instanceof Element ? e.relatedTarget : null;
            // Focus inside the editor, into its own popovers (the link field), out of the window, or a blur before the editor is there: still editing.
            if ((to && (e.currentTarget.contains(to) || to.closest('.mat-popover'))) || windowBlur() || uploads.current || !api.current) return;
            save();
          }}
          data-testid="task-description-editor"
        >
          <RichDescription workspaceId={task.workspaceId} initial={held ?? task.description} onUploadImage={attachments ? upload : undefined} onReady={onReady} onKey={stableKey} fallback={view} className="min-h-8 rounded-[var(--radius-row)]" />
          <div className="flex justify-end">
            <Button variant="ghost" size="sm" onMouseDown={(e) => e.preventDefault()} onClick={save} title={`${MOD}↩`} data-testid="task-description-save">
              {t('boards.descriptionDone')}
            </Button>
          </div>
        </div>
      ) : (
        view
      )}
      {discard ? (
        <Modal
          open
          onClose={keep}
          title={t('boards.descriptionDiscard')}
          footer={
            <>
              <Button variant="secondary" onClick={keep}>
                {t('boards.descriptionKeep')}
              </Button>
              <Button variant="destructive" onClick={close} data-testid="task-description-discard">
                {t('boards.descriptionDiscardConfirm')}
              </Button>
            </>
          }
        >
          {null}
        </Modal>
      ) : null}
      {dialog}
    </section>
  );
}

// ------------------------------------------------------------------ properties

export function Prop({ label, children, testId }: { label: string; children: ReactNode; testId?: string }): ReactNode {
  return (
    <div className="flex min-h-8 items-start gap-3 mobile:flex-col mobile:gap-0.5 mobile:py-1" data-testid={testId}>
      <span data-prop-label className="w-[104px] shrink-0 pt-1.5 text-caption text-muted mobile:w-auto mobile:pt-0">{label}</span>
      {/* Phone: the column's items start, so the value is stretched to the row; without it a long value (a parent's title) widens the screen sideways. */}
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 mobile:w-full">{children}</div>
    </div>
  );
}

/** The task's author (Task.created_by: a user or a bot), read-only, the first property. */
const AuthorProp = memo(function AuthorProp({ task }: { task: Task }): ReactNode {
  const name = useMemberName(task.workspaceId, task.createdBy);
  // CBF-41: a bot-made card shows the bot's «act on your behalf» request to the people it concerns.
  const botAuthor = useWorkspaces((s) => !!s.users[task.createdBy]?.isBot && s.byId[task.workspaceId]?.role !== WorkspaceRole.GUEST);
  const me = useSession((s) => s.me?.user?.id ?? '');
  const concerned = botAuthor && me !== '' && (task.subscribed || task.assignees.some((a) => a.userId === me));
  return (
    <>
      <Prop label={t('boards.f.author')} testId="prop-author">
        <ProfileTarget userId={task.createdBy} name={name} workspaceId={task.workspaceId} tabbable className="inline-flex h-7 min-w-0 max-w-full items-center gap-2 rounded-[var(--radius-control)] px-1 text-left">
          <MemberAvatar workspaceId={task.workspaceId} userId={task.createdBy} size={20} />
          <span className="min-w-0 truncate text-control font-medium">{name}</span>
        </ProfileTarget>
      </Prop>
      {concerned ? <BotConsentPrompt workspaceId={task.workspaceId} botUserId={task.createdBy} /> : null}
    </>
  );
});

export const valueBtn = 'inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-[var(--radius-row)] px-2 text-control text-fg hover:bg-hover disabled:hover:bg-transparent data-[state=open]:bg-active';

export function Properties({ task, canEdit, perms, scoped, disabled, bare = false }: { task: Task; canEdit: boolean; perms: bigint | undefined; scoped: boolean; disabled: Disabled; bare?: boolean }): ReactNode {
  const statuses = useBoards((s) => s.boards[task.boardId]?.statuses);
  const status = statuses?.find((x) => x.id === task.statusId);
  // ADR-0049: statuses «further» are disabled while the task waits for approval.
  const gate = useBoards((s) => s.boards[task.boardId]?.approvalGate);
  const blocked = useMemo(() => blockedStatusIds(task, statuses ?? [], gate), [task, statuses, gate]);
  // Why they are disabled: «1/3» or «rejected» instead of the bare «approval needed».
  const reason = gateReason(task);
  const gateKey = !reason ? '' : reason.kind === 'rejected' ? 'r' : `${reason.n}/${reason.m}`;
  const blockedNote = useMemo(() => (gateKey === '' ? undefined : gateKey === 'r' ? t('boards.gate.hintRejected') : `${t('boards.gate.hint')} ${gateKey}`), [gateKey]);
  // ADR-0108: a board manager may still pick them (marked), after a confirmation.
  const manage = !scoped && hasBit(perms, MANAGE_BOARD);
  const labels = useBoards((s) => s.boards[task.boardId]?.labels);
  const milestone = useBoards((s) => s.boards[task.boardId]?.milestones.find((m) => m.id === task.milestoneId));
  // ADR-0175: the row shows while the board has projects (or the task still has one).
  const hasProjects = useBoards((s) => (s.boards[task.boardId]?.projects.length ?? 0) > 0);
  const parent = useBoards((s) => (task.parentId ? s.tasks[task.parentId] : undefined));
  const today = useToday();
  const scale = useEstimateScale(task.boardId);
  const on = (f: BoardFeature): boolean => featureOn(disabled, f);
  const done = doneType(status?.type);
  const labelIds = task.labelIds;
  const mine = useMemo(() => (labels ?? []).filter((l) => labelIds.includes(l.id)), [labels, labelIds]);
  const menu = useBoardsUi((s) => (s.menu?.taskId === task.id ? s.menu.kind : null));
  const req = (k: string): { open?: boolean; onOpenChange?: (v: boolean) => void } => (menu === k ? { open: true, onOpenChange: (v) => !v && useBoardsUi.getState().closeMenu() } : {});
  // The status menu is store-driven on a click too (CBF-252): the «время в статусе» tip steps
  // aside for it, and the click and the S hotkey share one path.
  const statusReq = { open: menu === 'status', onOpenChange: (v: boolean) => (v ? useBoardsUi.getState().openMenu(task.id, 'status') : useBoardsUi.getState().closeMenu()) };
  return (
    <section className={cx('flex flex-col gap-0.5', !bare && 'rounded-[var(--radius-card)] border border-line p-2')} aria-label={t('boards.properties')} data-testid="task-properties">
      {task.createdBy ? <AuthorProp task={task} /> : null}
      <Prop label={t('boards.f.status')}>
        <StatusSpansTip taskId={task.id}>
          <StatusMenu boardId={task.boardId} value={task.statusId} blocked={blocked} blockedNote={blockedNote} overridable={manage} onPick={(s) => void pickStatus(task.id, s, manage)} {...statusReq}>
            <button type="button" disabled={!canEdit} className={valueBtn} data-testid="prop-status">
              <StatusIcon type={status?.type ?? BoardStatusType.UNSPECIFIED} color={status?.color ?? 0} icon={status?.icon} /> <span className="truncate">{status?.name ?? ''}</span>
            </button>
          </StatusMenu>
        </StatusSpansTip>
      </Prop>
      {on(BoardFeature.PRIORITY) ? (
        <Prop label={t('boards.f.priority')}>
          <PriorityMenu value={task.priority} onPick={(p) => p !== task.priority && void updateTask(task.id, { priority: p })} {...req('priority')}>
            <button type="button" disabled={!canEdit} className={valueBtn} data-testid="prop-priority">
              <PriorityIcon priority={task.priority} /> {t(PRIORITY_LABEL[task.priority] ?? 'boards.prio.none')}
            </button>
          </PriorityMenu>
        </Prop>
      ) : null}
      <Assignees task={task} canEdit={canEdit} cardOnly={scoped && !hasBit(perms, CREATE_TASKS)} req={req('assignee')} stacked={bare} />
      {on(BoardFeature.LABELS) ? (
        <Prop label={t('boards.f.label')}>
          <LabelsOverflow
            labels={mine}
            size="md"
            dragLabels
            className="w-full"
            trailing={
              <LabelMenu
                boardId={task.boardId}
                value={task.labelIds}
                canCreate={hasBit(perms, CREATE_TASKS) && !scoped}
                onToggle={(l) => void updateTask(task.id, { labelIds: task.labelIds.includes(l) ? task.labelIds.filter((x) => x !== l) : [...task.labelIds, l] })}
                {...req('label')}
              >
                <button
                  type="button"
                  disabled={!canEdit}
                  aria-label={t('boards.addLabel')}
                  className="inline-flex h-6 min-w-0 shrink-0 items-center gap-1.5 rounded-full border border-line px-2 text-caption text-muted hover:border-[var(--color-fill-hover)] hover:bg-hover hover:text-fg disabled:opacity-40 disabled:hover:border-line disabled:hover:bg-transparent mobile:h-8"
                  data-testid="prop-labels"
                >
                  <Plus className="size-3.5" aria-hidden /> {mine.length ? null : t('boards.addLabel')}
                </button>
              </LabelMenu>
            }
          />
        </Prop>
      ) : null}
      {on(BoardFeature.START_DATE) ? (
        <Prop label={t('boards.f.startOn')}>
          <DateMenu value={task.startOn} onPick={(d) => void updateTask(task.id, { startOn: d })} title={t('boards.f.startOn')}>
            <button type="button" disabled={!canEdit} className={cx(valueBtn, !task.startOn && 'text-muted')} data-testid="prop-start">
              {task.startOn ? formatDue(task.startOn, today) : t('boards.setDate')}
            </button>
          </DateMenu>
        </Prop>
      ) : null}
      {on(BoardFeature.DUE_DATE) ? (
        <Prop label={t('boards.f.dueOn')}>
          <DateMenu value={task.dueOn} onPick={(d) => void updateTask(task.id, { dueOn: d })} title={t('boards.f.dueOn')} {...req('due')}>
            <button type="button" disabled={!canEdit} className={cx(valueBtn, !task.dueOn && 'text-muted', isOverdue(task.dueOn, today, done) && 'text-danger-text')} data-testid="prop-due">
              {task.dueOn ? formatDue(task.dueOn, today) : t('boards.setDate')}
            </button>
          </DateMenu>
        </Prop>
      ) : null}
      {on(BoardFeature.ESTIMATE) ? (
        <Prop label={t('boards.f.estimate')}>
          <EstimateMenu value={task.estimate} scale={scale} onPick={(n) => void updateTask(task.id, { estimate: n })} {...req('estimate')}>
            <button type="button" disabled={!canEdit} className={cx(valueBtn, !task.estimate && 'text-muted')} data-testid="prop-estimate">
              {task.estimate ? estimateLabel(task.estimate, scale) : t('boards.noEstimate')}
            </button>
          </EstimateMenu>
        </Prop>
      ) : null}
      {on(BoardFeature.MILESTONES) ? (
        <Prop label={t('boards.f.milestone')}>
          {/* CBF-306: hovering the value shows the milestone whole — the name (the row truncates
              it) with its date and state; the picker's own popover trigger stays under the span. */}
          {milestone && menu !== 'milestone' ? (
            <Tip label={<MilestoneCard milestone={milestone} />} side="left" block>
              <span className="inline-flex min-w-0 max-w-full">
                <MilestoneRowValue task={task} canEdit={canEdit} milestone={milestone} req={req('milestone')} />
              </span>
            </Tip>
          ) : (
            <MilestoneRowValue task={task} canEdit={canEdit} milestone={milestone} req={req('milestone')} />
          )}
        </Prop>
      ) : null}
      {on(BoardFeature.MILESTONES) && task.parentId ? <ParentMilestone task={task} canEdit={canEdit} /> : null}
      {on(BoardFeature.PROJECTS) && (hasProjects || task.projectId) ? (
        <Prop label={t('boards.f.project')}>
          <ProjectProp task={task} canEdit={canEdit} />
        </Prop>
      ) : null}
      {on(BoardFeature.SUBTASKS) ? (
        <Prop label={t('boards.f.parent')}>
          <ParentValue task={task} parent={parent} canEdit={canEdit} />
        </Prop>
      ) : null}
      {on(BoardFeature.GIT_LINKS) && task.releases.length ? (
        <Prop label={t('boards.f.release')}>
          <ReleaseValues releases={task.releases} className={valueBtn} />
        </Prop>
      ) : null}
      {/* Approvals last (docs/08): the state band closes the block. */}
      {on(BoardFeature.APPROVALS) ? <ApprovalsSection task={task} canEdit={canEdit} perms={perms} /> : null}
    </section>
  );
}

/** The «Веха» value: the picker on the milestone's name (split out for the hover card wrapper). */
function MilestoneRowValue({ task, canEdit, milestone, req }: { task: Task; canEdit: boolean; milestone: { id: string; name: string } | undefined; req: { open?: boolean; onOpenChange?: (v: boolean) => void } }): ReactNode {
  return (
    <MilestoneMenu boardId={task.boardId} value={task.milestoneId} onPick={(m) => void updateTask(task.id, { milestoneId: m })} {...req}>
      <button type="button" disabled={!canEdit} className={cx(valueBtn, !milestone && 'text-muted')} data-testid="prop-milestone">
        {milestone ? milestone.name : t('boards.noMilestone')}
      </button>
    </MilestoneMenu>
  );
}

/**
 * The hover card of the task's milestone (CBF-306): the diamond of its state, the whole name, the
 * target date and the state word — the row itself truncates the name and carries no date.
 */
function MilestoneCard({ milestone }: { milestone: BoardMilestone }): ReactNode {
  const today = useToday();
  const state = milestoneState(milestone, today);
  return (
    <div className="flex w-56 max-w-full flex-col gap-1 px-1 py-0.5 text-caption" data-testid="milestone-card">
      <span className="flex min-w-0 items-center gap-1.5 text-control font-medium text-fg">
        <MilestoneDiamond state={state} />
        <span className="min-w-0 break-words">{milestone.name}</span>
      </span>
      {milestone.dueOn ? (
        <span className={cx('flex items-center gap-1.5 text-muted', state === 'overdue' && 'text-danger-text')}>
          <span className="text-faint">{t('boards.ms.targetDate')}</span> {formatDue(milestone.dueOn, today)}
        </span>
      ) : null}
      {state !== 'open' ? <span className="text-muted">{t(state === 'done' ? 'boards.ms.done' : 'boards.ms.overdue')}</span> : null}
    </div>
  );
}

/**
 * A subtask's «Веха родителя» (ADR-0063 §5): one of the parent's milestones. Shown while the
 * parent has milestones or the subtask still links one; the parent's milestones are read by id.
 */
function ParentMilestone({ task, canEdit }: { task: Task; canEdit: boolean }): ReactNode {
  const list = useBoards(useShallow((s) => taskMilestonesOf(s, task.parentId).map((m) => `${m.id}\u0000${m.name}\u0000${m.dueOn}\u0000${m.completedAt ? 1 : 0}`)));
  const today = useToday();
  const rows = list.map((x) => {
    const [id = '', name = '', dueOn = '', done = ''] = x.split('\u0000');
    return { id, name, dueOn, done: done === '1' };
  });
  const cur = rows.find((m) => m.id === task.taskMilestoneId);
  if (!rows.length && !task.taskMilestoneId) return null;
  const groups = [
    { id: 'none', label: '', items: [{ id: '', search: [t('boards.noMilestone')], label: t('boards.noMilestone'), checked: !task.taskMilestoneId }] },
    {
      id: 'm',
      label: '',
      items: rows.map(
        (m): Choice => ({
          id: m.id,
          search: [m.name],
          label: m.name,
          icon: <MilestoneDiamond state={milestoneState({ completedAt: m.done, dueOn: m.dueOn }, today)} />,
          checked: m.id === task.taskMilestoneId,
          note: m.dueOn ? formatDue(m.dueOn, today) : '',
        }),
      ),
    },
  ];
  return (
    <Prop label={t('boards.ms.field')} testId="prop-task-milestone">
      <ChoiceMenu groups={groups} onPick={(c) => c.id !== task.taskMilestoneId && void updateTask(task.id, { taskMilestoneId: c.id })} placeholder={t('boards.ms.pick')} label={t('boards.ms.field')} testId="task-milestone-menu">
        <button type="button" disabled={!canEdit} className={cx(valueBtn, !cur && 'text-muted')} data-testid="prop-task-milestone-value">
          {cur ? (
            <>
              <MilestoneDiamond state={milestoneState({ completedAt: cur.done, dueOn: cur.dueOn }, today)} /> <span className="truncate">{cur.name}</span>
            </>
          ) : (
            t('boards.noMilestone')
          )}
        </button>
      </ChoiceMenu>
    </Prop>
  );
}

/** Tasks of the board as picker choices (parent, relations). */
function useTaskChoices(boardId: string, exclude: string, open: boolean): Choice[] {
  const tasks = useBoards((s) => (open ? s.tasks : null));
  // A task opened by a link / notification / search: its board may not be loaded, so the list would be empty.
  useEffect(() => {
    if (open) void ensureBoardTasks(boardId);
  }, [open, boardId]);
  // Any live task of the board except the task itself and its descendants (a cycle); the server refuses the same.
  return useMemo(() => taskChoices(tasks, boardId, exclude, true), [tasks, boardId, exclude]);
}

function ParentMenu({ task, open, onOpenChange, children }: { task: Task; open: boolean; onOpenChange: (v: boolean) => void; children: ReactNode }): ReactNode {
  const choices = useTaskChoices(task.boardId, task.id, open);
  const groups = useMemo(() => [{ id: 'n', label: '', items: [{ id: '', search: [t('boards.noParent')], label: t('boards.noParent'), checked: !task.parentId }] }, { id: 't', label: '', items: choices.map((c) => ({ ...c, checked: c.id === task.parentId })) }], [choices, task.parentId]);
  return (
    <ChoiceMenu open={open} onOpenChange={onOpenChange} groups={groups} width={320} onPick={(c) => c.id !== task.parentId && void updateTask(task.id, { parentId: c.id })} placeholder={t('boards.menu.task')} label={t('boards.f.parent')}>
      {children}
    </ChoiceMenu>
  );
}

/**
 * The «Родитель» value (CBF-306): the pill opens the picker; the arrow beside it opens the parent
 * task — the same quiet glyph the project's row has (CBF-297) instead of the accent «Открыть»
 * line that took a row of its own. Hovering the pill shows the parent's card; a right click (a
 * long press on the phone) — «Открыть», «Копировать ссылку», «Убрать родителя». Without a parent
 * only the picker remains. While the picker is open there is no card (it would hang over the menu
 * and take the first Esc — the ProjectProp pattern).
 */
function ParentValue({ task, parent, canEdit }: { task: Task; parent: Task | undefined; canEdit: boolean }): ReactNode {
  const mobile = useMobile();
  const [picking, setPicking] = useState(false);
  const pick = (id: string): void => {
    if (id !== task.parentId) void updateTask(task.id, { parentId: id });
  };
  if (!parent) {
    return (
      <ParentMenu task={task} open={picking} onOpenChange={setPicking}>
        <button type="button" disabled={!canEdit} className={cx(valueBtn, 'text-muted')} data-testid="prop-parent">
          {t('boards.noParent')}
        </button>
      </ParentMenu>
    );
  }
  const open = (): void => useBoardsUi.getState().openTask(parent.id);
  const pill = (
    <ParentMenu task={task} open={picking} onOpenChange={setPicking}>
      <button type="button" disabled={!canEdit} aria-label={`${t('boards.f.parent')}: ${parent.key}`} className={valueBtn} data-testid="prop-parent">
        <span className="shrink-0 whitespace-nowrap tabular-nums text-muted">{parent.key}</span> <span className="min-w-0 truncate">{parent.title}</span>
      </button>
    </ParentMenu>
  );
  // The span is the Tip's trigger: the picker inside keeps its own popover trigger.
  const plate = <span className="inline-flex min-w-0 max-w-full">{pill}</span>;
  return (
    <div className="flex min-w-0 max-w-full items-center gap-0.5">
      <ContextMenu.Root modal={false}>
        <ContextMenu.Trigger asChild>
          <span className="inline-flex min-w-0 max-w-full" data-testid="prop-parent-target">
            {picking || mobile ? (
              plate
            ) : (
              <Tip label={<ParentCard task={parent} />} side="left" block>
                {plate}
              </Tip>
            )}
          </span>
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Content className={cx(menuBox, 'min-w-52')} data-testid="parent-context">
            <ContextMenu.Item className={menuItem} onSelect={open} data-testid="parent-context-open">
              <ArrowRight className="size-4" aria-hidden /> {t('boards.open')}
            </ContextMenu.Item>
            <ContextMenu.Item className={menuItem} onSelect={() => copyTaskLink(parent.key)} data-testid="parent-context-copy">
              <Link2 className="size-4" aria-hidden /> {t('boards.copyLink')}
            </ContextMenu.Item>
            {canEdit ? (
              <ContextMenu.Item className={menuItem} onSelect={() => pick('')} data-testid="parent-context-remove">
                <CircleSlash className="size-4" aria-hidden /> {t('boards.removeParent')}
              </ContextMenu.Item>
            ) : null}
          </ContextMenu.Content>
        </ContextMenu.Portal>
      </ContextMenu.Root>
      <IconButton size="sm" label={t('boards.open')} onClick={open} {...auxOpenProps(taskPath(parent.key))} className="shrink-0 text-muted" data-testid="prop-parent-open">
        <ArrowRight className="size-3.5" aria-hidden />
      </IconButton>
    </div>
  );
}

/**
 * The hover card of the task's parent (CBF-306): the status glyph with the key, the title (two
 * lines), the status and the subtask progress — what the «Подзадача от …» line and a board card
 * already carry — so the parent's point matches the project's (CBF-297).
 */
export function ParentCard({ task }: { task: Task }): ReactNode {
  const status = useBoards((s) => s.boards[task.boardId]?.statuses.find((st) => st.id === task.statusId));
  const today = useToday();
  const total = task.subtaskCount;
  const done = Math.min(task.subtaskDone, total);
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className="flex w-64 max-w-full flex-col gap-1.5 px-1 py-0.5 text-caption" data-testid="parent-card">
      <span className="flex min-w-0 items-center gap-1.5 text-control font-medium text-fg">
        <StatusIcon type={status?.type ?? BoardStatusType.UNSPECIFIED} color={status?.color ?? 0} icon={status?.icon} />
        <span className="shrink-0 tabular-nums">{task.key}</span>
      </span>
      <span className="line-clamp-2 break-words text-fg">{task.title}</span>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1">
        <dt className="text-faint">{t('boards.f.status')}</dt>
        <dd className="truncate text-fg">{status?.name ?? '—'}</dd>
        {total > 0 ? (
          <>
            <dt className="text-faint">{t('projects.progress')}</dt>
            <dd className="flex min-w-0 items-center gap-2">
              <span role="progressbar" aria-label={t('projects.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="relative h-1 w-12 shrink-0 overflow-hidden rounded-full bg-[var(--color-fill)]">
                <span className="absolute inset-y-0 left-0 rounded-full bg-accent-strong" style={{ width: `${percent}%` }} />
              </span>
              <span className="whitespace-nowrap tabular-nums text-fg" data-testid="parent-card-progress">
                {t('projects.progressValue', { percent, done, total })}
              </span>
            </dd>
          </>
        ) : null}
        {task.dueOn ? (
          <>
            <dt className="text-faint">{t('boards.f.dueOn')}</dt>
            <dd className={cx('truncate', isOverdue(task.dueOn, today, doneType(status?.type)) && 'text-danger-text')}>{formatDue(task.dueOn, today)}</dd>
          </>
        ) : null}
      </dl>
    </div>
  );
}

// ------------------------------------------------------------------ assignees

function Assignees({ task, canEdit, cardOnly, req, stacked = false }: { task: Task; canEdit: boolean; cardOnly: boolean; req: { open?: boolean; onOpenChange?: (v: boolean) => void }; stacked?: boolean }): ReactNode {
  const [over, setOver] = useState(false);
  const drafts = useMemo(() => draftsOf(task.assignees), [task.assignees]);
  const onDragOver = (e: DragEvent): void => {
    if (canEdit && dragKind(e.dataTransfer) === 'user') {
      e.preventDefault();
      setOver(true);
    }
  };
  const onDrop = (e: DragEvent): void => {
    setOver(false);
    const userId = e.dataTransfer.getData(DRAG_USER);
    if (!userId) return;
    e.preventDefault();
    void setAssignees(task.id, addAssignee(drafts, userId));
  };
  return (
    <div className={cx('flex min-h-8 items-start gap-3 rounded-[var(--radius-row)] mobile:flex-col mobile:gap-0.5 mobile:py-1', over && 'ring-2 ring-accent')} onDragOver={onDragOver} onDragLeave={() => setOver(false)} onDrop={onDrop} data-testid="prop-assignees">
      <span data-prop-label className="w-[104px] shrink-0 pt-1.5 text-caption text-muted mobile:w-auto mobile:pt-0">{t('boards.assignees')}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 mobile:w-full mobile:gap-1.5">
        {task.assignees.map((a) => (
          <AssigneeRow key={a.userId} task={task} userId={a.userId} lead={a.isLead} note={a.note} canEdit={canEdit} stacked={stacked} />
        ))}
        <AssigneeMenu
          workspaceId={task.workspaceId}
          boardId={task.boardId}
          value={task.assignees.map((a) => a.userId)}
          onToggle={(u) => void setAssignees(task.id, drafts.some((d) => d.userId === u) ? removeAssignee(drafts, u) : addAssignee(drafts, u))}
          onNone={() => void setAssignees(task.id, [])}
          {...req}
        >
          <button type="button" disabled={!canEdit} {...(canEdit ? {} : { title: t(editLockKey(!!task.archivedAt, cardOnly)) })} className={cx(valueBtn, 'self-start text-muted')} data-testid="assignee-add">
            <Plus className="size-3.5" aria-hidden /> {t('boards.addAssignee')}
          </button>
        </AssigneeMenu>
      </div>
    </div>
  );
}

/**
 * `stacked` (the full-screen task's properties column, 300 px): the name and the row's actions on
 * one line — the crown and «✕» in flow at its end (CBF-306: the absolutely placed plates over the
 * name's wrap layered over each other and the note's plate), «за что отвечает» as a quiet line
 * under it (click — the field itself, the phone's rest state): a long note truncates instead of
 * stretching into a text wall. Not stacked — the phone's grid (the «✕», the crown, the note row).
 */
const AssigneeRow = memo(function AssigneeRow({ task, userId, lead, note, canEdit, stacked = false }: { task: Task; userId: string; lead: boolean; note: string; canEdit: boolean; stacked?: boolean }): ReactNode {
  const name = useMemberName(task.workspaceId, userId);
  const former = !!useFormerInfo(task.workspaceId, userId);
  const [v, setV] = useState(note);
  const [prev, setPrev] = useState(note);
  if (prev !== note) {
    setPrev(note);
    setV(note);
  }
  const drafts = draftsOf(task.assignees);
  const saveNote = (): void => {
    if (v.trim() !== note) void setAssignees(task.id, setNote(drafts, userId, v));
  };
  const profile = (
    <ProfileTarget userId={userId} name={name} workspaceId={task.workspaceId} tabbable className={cx('inline-flex min-w-0 items-center gap-2 rounded-[var(--radius-control)] text-left mobile:max-w-full', stacked ? 'flex-1' : 'max-w-full')}>
      <MemberAvatar workspaceId={task.workspaceId} userId={userId} size={20} />
      <span className="min-w-0 truncate text-control font-medium mobile:text-[15px] mobile:font-semibold">{name}</span>
      <FormerChip workspaceId={task.workspaceId} userId={userId} />
    </ProfileTarget>
  );
  const reassign =
    former && canEdit ? (
      // ADR-0097 §4: a task of someone who left is not reassigned automatically — the usual picker, one tap.
      <AssigneeMenu
        workspaceId={task.workspaceId}
        boardId={task.boardId}
        value={task.assignees.map((a) => a.userId)}
        onToggle={(u) => void setAssignees(task.id, replaceAssignee(drafts, userId, u))}
        onNone={() => void setAssignees(task.id, removeAssignee(drafts, userId))}
      >
        <button type="button" className="inline-flex h-6 shrink-0 items-center rounded-full border border-line px-2 text-caption text-accent-text hover:bg-hover" data-testid="assignee-reassign">
          {t('former.reassign')}
        </button>
      </AssigneeMenu>
    ) : null;
  // Stacked (the 300 px column, at its 240 px minimum): the line's actions are 20 px, so the name
  // keeps what the absolute plates used to give it; the phone's grid keeps the 24 px cells.
  const act = stacked ? 'size-5' : 'size-6';
  const crown = (
    <Tip label={lead ? t('boards.lead') : t('boards.makeLead')}>
      <button
        type="button"
        disabled={!canEdit || lead}
        aria-pressed={lead}
        aria-label={lead ? t('boards.lead') : t('boards.makeLead')}
        onClick={() => void setAssignees(task.id, setLead(drafts, userId))}
        className={cx('grid shrink-0 place-items-center rounded-full', act, 'mobile:col-start-3 mobile:row-start-1 mobile:justify-self-end', lead ? 'text-[var(--color-role-owner)]' : 'text-faint opacity-0 hover:text-fg group-hover/as:opacity-100 focus-visible:opacity-100')}
        data-testid="assignee-lead"
      >
        <Crown className={stacked ? 'size-3' : 'size-3.5'} aria-hidden />
      </button>
    </Tip>
  );
  const remove = canEdit ? (
    <button
      type="button"
      aria-label={t('boards.removeAssignee', { name })}
      onClick={() => void setAssignees(task.id, removeAssignee(drafts, userId))}
      className={cx('grid shrink-0 place-items-center rounded-full text-muted opacity-0 hover:bg-hover', act, 'mobile:col-start-2 mobile:row-start-1 hover:text-fg group-hover/as:opacity-100 focus-visible:opacity-100')}
      data-testid="assignee-remove"
    >
      <X className={stacked ? 'size-3' : 'size-3.5'} aria-hidden />
    </button>
  ) : null;
  // The field keeps its 16 px (iOS zooms into smaller ones); at rest a 13 px secondary text of
  // the same value is drawn over it (the phone always, the stacked column too — CBF-306), so the
  // note reads as one quiet line; focusing shows the real field.
  const noteField = (
    <div className={cx('contents mobile:relative mobile:order-last mobile:col-span-3 mobile:ml-7 mobile:block', stacked && 'relative ml-6 block w-auto')}>
      <input
        value={v}
        readOnly={!canEdit}
        maxLength={MAX_NOTE}
        onChange={(e) => setV(e.target.value)}
        onBlur={saveNote}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') {
            setV(note);
            (e.target as HTMLInputElement).blur();
          }
        }}
        placeholder={canEdit ? t('boards.notePlaceholder') : ''}
        aria-label={t('boards.noteOf', { name })}
        className={cx(
          'selectable peer h-7 rounded-[var(--radius-row)] bg-transparent px-1.5 text-caption text-muted outline-none placeholder:text-faint focus:bg-elev focus:text-fg mobile:h-8 mobile:w-full mobile:min-w-0 mobile:px-0 mobile:text-transparent mobile:caret-[var(--color-label-secondary)] mobile:placeholder:text-transparent mobile:focus:text-fg',
          stacked ? 'w-full min-w-0 text-transparent caret-[var(--color-label-secondary)] placeholder:text-transparent' : 'min-w-[140px] flex-1',
        )}
        data-testid="assignee-note"
      />
      <span
        aria-hidden
        className={cx(
          'pointer-events-none absolute inset-0 items-center truncate text-[13px] leading-8 text-muted peer-focus:hidden',
          stacked ? 'flex' : 'hidden',
          'mobile:flex mobile:peer-focus:hidden',
        )}
      >
        {v || (canEdit ? <span className="text-faint">{t('boards.notePlaceholder')}</span> : null)}
      </span>
    </div>
  );
  if (stacked) {
    return (
      <div className="group/as flex min-h-8 flex-col gap-0.5 rounded-[var(--radius-row)] px-1 py-0.5 hover:bg-[color-mix(in_srgb,var(--color-fill)_40%,transparent)]" data-testid="assignee-row" data-user={userId}>
        <div className="flex min-w-0 items-center gap-0.5">
          {profile}
          {reassign}
          {crown}
          {remove}
        </div>
        {noteField}
      </div>
    );
  }
  return (
    <div className="group/as flex min-h-8 flex-wrap items-center gap-x-2 rounded-[var(--radius-row)] px-1 hover:bg-[color-mix(in_srgb,var(--color-fill)_40%,transparent)] mobile:grid mobile:grid-cols-[minmax(0,1fr)_auto_auto] mobile:gap-x-1 mobile:px-0" data-testid="assignee-row" data-user={userId}>
      {profile}
      {reassign}
      {crown}
      {noteField}
      {remove}
    </div>
  );
});

// ------------------------------------------------------------------ subtasks / relations

/**
 * A subtask's parent line under the title: «Подзадача от ◐ KEY Заголовок
 * 17/18» — the parent's status glyph, key, title and subtask progress; a click opens the parent.
 * Rendered by the full-screen task view and this side panel (the phone) alike.
 */
export const SubtaskOfLine = memo(function SubtaskOfLine({ task }: { task: Task }): ReactNode {
  const parent = useBoards((s) => (task.parentId ? s.tasks[task.parentId] : undefined));
  const status = useBoards((s) => (parent ? s.boards[parent.boardId]?.statuses.find((st) => st.id === parent.statusId) : undefined));
  const aux = useTaskAux(parent?.key);
  if (!parent) return null;
  return (
    <button
      type="button"
      onClick={() => useBoardsUi.getState().openTask(parent.id)}
      {...aux}
      className="-mx-1 flex max-w-full min-w-0 items-center gap-1.5 self-start rounded-[var(--radius-row)] px-1 py-0.5 text-control text-muted hover:bg-hover hover:text-fg"
      data-testid="subtask-of"
    >
      <span className="shrink-0">{t('boards.subtaskOf')}</span>
      <StatusIcon type={status?.type ?? BoardStatusType.UNSPECIFIED} color={status?.color ?? 0} icon={status?.icon} />
      <span className="shrink-0 text-caption font-medium tabular-nums">{parent.key}</span>
      <span className="min-w-0 flex-1 truncate">{parent.title}</span>
      {parent.subtaskCount ? (
        <span className="shrink-0 text-caption tabular-nums" aria-label={t('boards.sub.progress', { done: parent.subtaskDone, total: parent.subtaskCount })} data-testid="subtask-of-progress">
          {parent.subtaskDone}/{parent.subtaskCount}
        </span>
      ) : null}
    </button>
  );
});

/** `quiet`: a derived row («Упоминания», ADR-0194) — lower and muted, so it does not compete with the manual links. */
function TaskLine({ id, quiet = false }: { id: string; quiet?: boolean }): ReactNode {
  const x = useBoards((s) => s.tasks[id]);
  const status = useBoards((s) => (x ? s.boards[x.boardId]?.statuses.find((st) => st.id === x.statusId) : undefined));
  const aux = useTaskAux(x?.key);
  if (!x) return null;
  return (
    <button type="button" onClick={() => useBoardsUi.getState().openTask(id)} {...aux} className={cx('flex w-full min-w-0 items-center gap-2 rounded-[var(--radius-row)] px-2 text-left text-control hover:bg-hover', quiet ? 'h-7 text-muted hover:text-fg' : 'h-8')} data-testid="task-line">
      <StatusIcon type={status?.type ?? BoardStatusType.UNSPECIFIED} color={status?.color ?? 0} icon={status?.icon} />
      <span className="shrink-0 text-caption tabular-nums text-muted">{x.key}</span>
      <span className={cx('min-w-0 flex-1 truncate', doneType(status?.type) && 'text-muted line-through')}>{x.title}</span>
      {x.assignees[0] ? <MemberAvatar workspaceId={x.workspaceId} userId={x.assignees[0].userId} size={18} /> : null}
    </button>
  );
}

/** The «Подзадачи» progress ring: a quiet 16px arc, drawn once — no animation. */
const ProgressRing = memo(function ProgressRing({ done, total }: { done: number; total: number }): ReactNode {
  const frac = total > 0 ? Math.min(1, done / total) : 0;
  const r = 6;
  const c = 2 * Math.PI * r;
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 shrink-0" aria-hidden>
      <circle cx="8" cy="8" r={r} fill="none" strokeWidth="2" style={{ stroke: 'var(--color-line)' }} />
      <circle cx="8" cy="8" r={r} fill="none" strokeWidth="2" strokeLinecap="round" style={{ stroke: 'var(--color-accent)' }} strokeDasharray={c} strokeDashoffset={c * (1 - frac)} transform="rotate(-90 8 8)" />
    </svg>
  );
});

/**
 * A subtask's row in the section: the hover checkbox completes it (the status
 * glyph hides under it), the status / priority / assignee change right in the row, the rest of the
 * row opens the task. A leaf: one subtask re-render per its own update.
 */
const SubtaskRow = memo(function SubtaskRow({ id, canEdit, showDone, depth = 0, sort }: { id: string; canEdit: boolean; showDone: boolean; depth?: number; sort: SubtaskSort }): ReactNode {
  const x = useBoards((s) => s.tasks[id]);
  const status = useBoards((s) => (x ? s.boards[x.boardId]?.statuses.find((st) => st.id === x.statusId) : undefined));
  const kids = useTaskDetails((s) => s.byTask[id]?.subtasks ?? null);
  const [openKids, setOpenKids] = useState(false);
  const aux = useTaskAux(x?.key);
  useEffect(() => {
    // Unfolding fetches the row's own detail once; `loadTask` fills subtasks of the child.
    if (openKids && !kids && x?.subtaskCount) void loadTask(id);
  }, [openKids, kids, id, x?.subtaskCount]);
  // Before any early return: the hook count must not depend on the task or the done filter.
  const kidRows = useMemo(() => {
    if (!x || !openKids || !kids?.length) return null;
    const rows = kids.map((k) => useBoards.getState().tasks[k]);
    const boards: Record<string, Board | undefined> = {};
    for (const r of rows) if (r && !(r.boardId in boards)) boards[r.boardId] = useBoards.getState().boards[r.boardId];
    return sortSubtasks(rows, boards, sort).map((k) => <SubtaskRow key={k} id={k} canEdit={canEdit} showDone={showDone} depth={depth + 1} sort={sort} />);
    // `kids` and the tasks it names are read through getState() at render time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [x, openKids, kids, sort, canEdit, showDone, depth]);
  if (!x) return null;
  const done = doneType(status?.type);
  if (!showDone && done) return null;
  // Where the checkbox moves the row (undefined → the board has no done status to go to).
  const to = checkboxStatus(useBoards.getState().boards[x.boardId]?.statuses ?? [], done);
  const open = (): void => useBoardsUi.getState().openTask(id);
  return (
    <>
    <div className="group/sub flex h-8 items-center gap-2 rounded-[var(--radius-row)] pr-1 hover:bg-hover" style={{ paddingLeft: 8 + depth * 14 }} data-testid="subtask-row">
      {x.subtaskCount ? (
        <button
          type="button"
          aria-expanded={openKids}
          aria-label={t('boards.subtasks')}
          onClick={() => setOpenKids(!openKids)}
          className="grid size-4 shrink-0 place-items-center text-faint hover:text-fg"
          data-testid="subtask-kids-toggle"
        >
          <ChevronRight className={cx('size-3.5 transition-transform duration-[var(--motion-fast)]', openKids && 'rotate-90')} aria-hidden />
        </button>
      ) : (
        <span className="w-4 shrink-0" aria-hidden />
      )}
      <span className="relative grid size-4 shrink-0 place-items-center">
        {(!done || !to) && (canEdit || !done) ? (
          <StatusMenu boardId={x.boardId} value={x.statusId} onPick={(s) => void pickStatus(id, s, false)}>
            <button
              type="button"
              disabled={!canEdit}
              aria-label={t('boards.f.status')}
              className={cx('grid size-4 place-items-center rounded-full transition-opacity duration-[var(--motion-fast)] disabled:cursor-default', done && to && 'pointer-events-none opacity-0')}
              data-testid="subtask-status"
            >
              <StatusIcon type={status?.type ?? BoardStatusType.UNSPECIFIED} color={status?.color ?? 0} icon={status?.icon} />
            </button>
          </StatusMenu>
        ) : null}
        {to && (canEdit || done) ? (
          <button
            type="button"
            disabled={!canEdit}
            aria-label={t(done ? 'boards.subtaskReopen' : 'boards.subtaskComplete')}
            onClick={() => to !== x.statusId && void pickStatus(id, to, false)}
            className={cx(
              'absolute inset-0 grid place-items-center rounded-full border transition-opacity duration-[var(--motion-fast)] disabled:cursor-default',
              done ? 'border-accent bg-accent text-on-accent' : 'border-line text-transparent opacity-0 hover:border-accent group-hover/sub:opacity-100',
            )}
            data-testid="subtask-check"
          >
            <Check className="size-3" aria-hidden />
          </button>
        ) : null}
      </span>
      <button type="button" onClick={open} {...aux} className="flex min-w-0 flex-1 items-center gap-2 text-left" data-testid="subtask-open">
        <span className="shrink-0 text-caption tabular-nums text-muted">{x.key}</span>
        <span className={cx('min-w-0 flex-1 truncate text-control', done && 'text-muted line-through')}>{x.title}</span>
      </button>
      {x.priority !== TaskPriority.NONE ? (
        <PriorityMenu value={x.priority} onPick={(p) => p !== x.priority && void updateTask(id, { priority: p })}>
          <button type="button" disabled={!canEdit} aria-label={t('boards.f.priority')} className="grid size-5 shrink-0 place-items-center rounded-full disabled:cursor-default" data-testid="subtask-priority">
            <PriorityIcon priority={x.priority} />
          </button>
        </PriorityMenu>
      ) : null}
      <AssigneeMenu
        workspaceId={x.workspaceId}
        boardId={x.boardId}
        value={x.assignees.map((a) => a.userId)}
        onToggle={(u) => void setAssignees(id, toggleAssignee(draftsOf(x.assignees), u))}
        onNone={() => void setAssignees(id, [])}
        align="end"
      >
        <button
          type="button"
          disabled={!canEdit}
          aria-label={t('boards.f.assignee')}
          className={cx('grid size-5 shrink-0 place-items-center rounded-full text-faint disabled:cursor-default', !x.assignees.length && 'opacity-0 transition-opacity duration-[var(--motion-fast)] group-hover/sub:opacity-100')}
          data-testid="subtask-assignee"
        >
          {x.assignees.length === 0 ? <UserRound className="size-3.5" aria-hidden /> : x.assignees[0] ? <MemberAvatar workspaceId={x.workspaceId} userId={x.assignees[0].userId} size={16} /> : null}
        </button>
      </AssigneeMenu>
      {x.subtaskCount ? (
        <span className="flex shrink-0 items-center gap-1 pl-0.5" aria-label={t('boards.sub.progress', { done: x.subtaskDone, total: x.subtaskCount })} data-testid="subtask-kids-progress">
          <ProgressRing done={x.subtaskDone} total={x.subtaskCount} />
          <span className="text-caption tabular-nums text-faint">{x.subtaskDone}/{x.subtaskCount}</span>
        </span>
      ) : null}
    </div>
    {kidRows}
    </>
  );
});

const SUBTASK_SORT_LABEL: Readonly<Record<SubtaskSort, MessageKey>> = {
  manual: 'boards.subtaskSort.manual',
  status: 'boards.f.status',
  priority: 'boards.f.priority',
  title: 'boards.subtaskSort.title',
};

/**
 * The task's «Подзадачи» section: collapses (remembered), the
 * progress ring and counter, its own «+» and menu (ordering, done visibility). Rows are sorted
 * outside the store: two shallow slices — the tasks themselves and their boards.
 */
export function Subtasks({ task, ids, canCreate, canEdit }: { task: Task; ids: string[]; canCreate: boolean; canEdit: boolean }): ReactNode {
  const [adding, setAdding] = useState(false);
  const [v, setV] = useState('');
  const collapsed = useBoardsUi((s) => s.subtasksCollapsed);
  const sort = useBoardsUi((s) => s.subtasksSort);
  const showDone = useBoardsUi((s) => s.subtasksShowDone);
  const rows = useBoards(useShallow((s) => ids.map((id) => s.tasks[id])));
  const boardIds = useMemo(() => [...new Set(rows.flatMap((t) => (t ? [t.boardId] : [])))], [rows]);
  const boards = useBoards(useShallow((s) => boardIds.map((id) => s.boards[id])));
  const boardMap = useMemo(() => Object.fromEntries(boards.flatMap((b) => (b ? [[b.id, b] as const] : []))), [boards]);
  const sorted = useMemo(() => sortSubtasks(rows, boardMap, sort), [rows, boardMap, sort]);
  const add = async (): Promise<void> => {
    const title = v.trim();
    if (!title) {
      setAdding(false);
      return;
    }
    setV('');
    const made = await createTask(task.boardId, { title, parentId: task.id });
    if (made) useTaskDetails.setState((s) => {
      const d = s.byTask[task.id];
      return d ? { byTask: { ...s.byTask, [task.id]: { ...d, subtasks: [...d.subtasks, made.id] } } } : {};
    });
  };
  if (task.parentId && ids.length === 0) return null;
  const canAdd = canCreate;
  return (
    <section className="flex flex-col gap-0.5" aria-label={t('boards.subtasks')} data-testid="task-subtasks">
      <div className="-ml-1 flex items-center gap-1 pb-0.5">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => useBoardsUi.getState().toggleSubtasksCollapsed()}
          className="flex h-8 min-w-0 items-center gap-1.5 self-start rounded-[var(--radius-row)] px-1 text-caption font-semibold text-muted hover:bg-hover hover:text-fg"
          data-testid="subtasks-toggle"
        >
          <ChevronRight className={cx('size-3.5 shrink-0 transition-transform duration-[var(--motion-fast)]', !collapsed && 'rotate-90')} aria-hidden />
          <GitFork className="size-3.5 shrink-0" aria-hidden />
          {t('boards.subtasks')}
          {task.subtaskCount ? (
            <span className="flex shrink-0 items-center gap-1 font-normal" aria-label={t('boards.sub.progress', { done: task.subtaskDone, total: task.subtaskCount })} data-testid="subtasks-progress">
              <ProgressRing done={task.subtaskDone} total={task.subtaskCount} />
              <span className="tabular-nums">{task.subtaskDone}/{task.subtaskCount}</span>
            </span>
          ) : null}
        </button>
        <span className="min-w-0 flex-1" />
        {canAdd ? (
          <IconButton size="sm" label={t('boards.addSubtask')} onClick={() => setAdding(true)} data-testid="subtasks-add">
            <Plus className="size-3.5" aria-hidden />
          </IconButton>
        ) : null}
        <Dropdown.Root modal={false}>
          <Dropdown.Trigger asChild>
            <IconButton size="sm" label={t('boards.subtasks')} data-testid="subtasks-menu">
              <Ellipsis className="size-3.5" aria-hidden />
            </IconButton>
          </Dropdown.Trigger>
          <Dropdown.Portal>
            <Dropdown.Content className={cx(menuBox, 'w-56')} sideOffset={4} align="end" onCloseAutoFocus={(e) => e.preventDefault()}>
              <Dropdown.Sub>
                <Dropdown.SubTrigger className={cx(menuItem, 'group data-[state=open]:not-data-[highlighted]:bg-hover')}>
                  {t('boards.subtaskSort')}
                  <ChevronRight className="ml-auto size-4" aria-hidden />
                </Dropdown.SubTrigger>
                <Dropdown.Portal>
                  <Dropdown.SubContent className={cx(menuBox, 'w-44')} sideOffset={4} collisionPadding={16}>
                    {SUBTASK_SORTS.map((s) => (
                      <Dropdown.Item key={s} className={cx(menuItem, 'relative pl-7')} onSelect={() => useBoardsUi.getState().setSubtasksSort(s)} data-testid={`subtasks-sort-${s}`}>
                        <span className={cx('absolute left-2.5 top-1/2 size-1.5 -translate-y-1/2 rounded-full bg-fg transition-opacity', sort !== s && 'opacity-0')} aria-hidden />
                        {t(SUBTASK_SORT_LABEL[s])}
                      </Dropdown.Item>
                    ))}
                  </Dropdown.SubContent>
                </Dropdown.Portal>
              </Dropdown.Sub>
              <Dropdown.CheckboxItem className={cx(menuItem, 'relative pl-7')} checked={showDone} onCheckedChange={(v2) => useBoardsUi.getState().setSubtasksShowDone(v2)} data-testid="subtasks-show-done">
                <span className="absolute left-1.5 grid size-4 place-items-center">{<Check className="size-3" aria-hidden />}</span>
                {t('boards.subtasksShowDone')}
              </Dropdown.CheckboxItem>
            </Dropdown.Content>
          </Dropdown.Portal>
        </Dropdown.Root>
      </div>
      {collapsed ? null : (
        <>
          {sorted.map((id) => (
            <SubtaskRow key={id} id={id} canEdit={canEdit} showDone={showDone} sort={sort} />
          ))}
          {adding ? (
            <input
              autoFocus
              value={v}
              maxLength={TITLE_MAX}
              onChange={(e) => setV(e.target.value)}
              onBlur={() => void add()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') void add();
                if (e.key === 'Escape') {
                  setV('');
                  setAdding(false);
                }
              }}
              placeholder={t('boards.subtaskPlaceholder')}
              className="selectable h-8 rounded-[var(--radius-row)] border border-accent bg-elev px-2 text-control outline-none"
              data-testid="subtask-input"
            />
          ) : canAdd ? (
            <button type="button" onClick={() => setAdding(true)} className="flex h-8 items-center gap-1.5 self-start rounded-[var(--radius-row)] px-2 text-control text-muted hover:bg-hover hover:text-fg" data-testid="subtask-add">
              <Plus className="size-3.5" aria-hidden /> {t('boards.addSubtask')}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}

const NO_LOCKED: Readonly<Record<string, LockedTask>> = {};
/** `${taskId}:${otherId}` whose stub was already asked for (Relations). */
const askedStubs = new Set<string>();

const REL_GROUPS: ReadonlyArray<{ key: RelationGroup; label: 'boards.rel.blocks' | 'boards.rel.blocked' | 'boards.rel.relates' | 'boards.rel.duplicates' }> = [
  { key: 'blocks', label: 'boards.rel.blocks' },
  { key: 'blocked', label: 'boards.rel.blocked' },
  { key: 'relates', label: 'boards.rel.relates' },
  { key: 'duplicates', label: 'boards.rel.duplicates' },
];

/**
 * A related task I cannot open (CBF-248, ADR-0182): the key, title and status icon its board
 * shares, or «Задача без доступа» when it shares nothing. Muted, a lock, «Нет доступа» on hover;
 * not a button or a link — no open, no preview, no middle-click (lib/newTab.ts).
 */
const LockedLine = memo(function LockedLine({ stub }: { stub: LockedTask | undefined }): ReactNode {
  return (
    <Tip label={t('boards.rel.noAccess')}>
      <div tabIndex={0} aria-disabled className="flex h-8 w-full min-w-0 cursor-default items-center gap-2 rounded-[var(--radius-row)] px-2 text-control text-muted outline-none focus-visible:ring-2 focus-visible:ring-accent" data-testid="task-line-locked">
        {stub ? (
          <>
            <span className="opacity-60">
              <StatusIcon type={stub.statusType} color={stub.statusColor} icon={stub.statusIcon} />
            </span>
            <span className="shrink-0 text-caption tabular-nums text-faint">{stub.key}</span>
            <span className={cx('min-w-0 flex-1 truncate', doneType(stub.statusType) && 'line-through')}>{stub.title}</span>
          </>
        ) : (
          <span className="min-w-0 flex-1 truncate italic">{t('boards.rel.lockedTask')}</span>
        )}
        <Lock className="size-3.5 shrink-0 text-faint" aria-hidden />
        <span className="sr-only">{t('boards.rel.noAccess')}</span>
      </div>
    </Tip>
  );
});

/**
 * Keeps «Упоминания» current (ADR-0194): the server derives them when a text is saved, so when the
 * keys of the description or of the loaded comments change (mine or someone's, live) the full
 * task is asked again — once, shortly after. A leaf: the room's updates re-render nothing else.
 */
const MentionRefresh = memo(function MentionRefresh({ taskId, description }: { taskId: string; description: string }): ReactNode {
  const roomId = useTaskDetails((s) => s.byTask[taskId]?.roomId ?? '');
  const loaded = useTaskDetails((s) => !!s.byTask[taskId]?.loaded);
  const items = useMessages((s) => (roomId ? s.rooms[roomId]?.items : undefined));
  const ready = useMessages((s) => {
    const r: RoomMessages | undefined = roomId ? s.rooms[roomId] : undefined;
    return r ? r.loaded && !r.loading : false;
  });
  const print = useMemo(() => {
    const origins = linkOrigins();
    const keys = new Set(mentionKeys(description, origins));
    for (const c of items ?? []) if (c.status === 'sent') for (const k of mentionKeys(c.msg.content, origins)) keys.add(k);
    return [...keys].sort().join(',');
  }, [description, items]);
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!loaded || !ready) return undefined;
    if (seen.current === null || seen.current === print) {
      seen.current = print;
      return undefined;
    }
    seen.current = print;
    const id = window.setTimeout(() => void loadTask(taskId), 800);
    return () => window.clearTimeout(id);
  }, [print, loaded, ready, taskId]);
  return null;
});

export function Relations({ task, canEdit }: { task: Task; ids: string[]; canEdit: boolean }): ReactNode {
  const [kind, setKind] = useState<TaskRelationKind | null>(null);
  const { choices, loading, onInput } = useLinkChoices(task, kind !== null);
  const locked = useTaskDetails((s) => s.byTask[task.id]?.locked ?? NO_LOCKED);
  const loaded = useTaskDetails((s) => !!s.byTask[task.id]?.loaded);
  // Which other sides are in the store, as a joined string: a primitive selector (CLAUDE.md).
  const knownKey = useBoards((s) => task.relations.map((r) => (r.taskId === task.id ? r.relatedId : r.taskId)).filter((id) => !!s.tasks[id]).join(','));
  const groups = useMemo(() => relationRows(task, new Set(knownKey ? knownKey.split(',') : []), locked, loaded), [task, knownKey, locked, loaded]);
  // A relation that came live (gateway) to a task I cannot open has no stub yet: the full answer
  // brings it — asked once per side, so a board that hides titles does not loop.
  const resolved = useTaskDetails((s) => s.byTask[task.id]?.resolved ?? '');
  const bare = useMemo(() => {
    const done = new Set(resolved.split(','));
    return REL_GROUPS.flatMap((g) => groups[g.key].filter((r) => r.view === 'locked' && !r.stub && !done.has(r.other)).map((r) => r.other)).join(',');
  }, [groups, resolved]);
  useEffect(() => {
    if (!bare) return;
    const fresh = bare.split(',').filter((o) => !askedStubs.has(`${task.id}:${o}`));
    if (!fresh.length) return;
    for (const o of fresh) askedStubs.add(`${task.id}:${o}`);
    void loadTask(task.id);
  }, [bare, task.id]);
  // «Упоминания» (CBF-311, ADR-0194): derived from the texts, read-only here; a manual relation
  // of the same pair (one just added) wins, like on the server.
  const mentionsKey = useTaskDetails((s) => s.byTask[task.id]?.mentions ?? '');
  const mentioned = useMemo(() => {
    if (!mentionsKey) return [];
    const manual = new Set(task.relations.map((r) => (r.taskId === task.id ? r.relatedId : r.taskId)));
    return mentionsKey.split(',').filter((id) => !manual.has(id));
  }, [mentionsKey, task.relations, task.id]);
  const any = task.relations.length > 0 || mentioned.length > 0;
  return (
    <section className="flex flex-col gap-0.5" aria-label={t('boards.relations')} data-testid="task-relations">
      <MentionRefresh taskId={task.id} description={task.description} />
      {any ? <h3 className="pb-1 text-caption font-semibold text-muted">{t('boards.relations')}</h3> : null}
      {REL_GROUPS.map((g) =>
        groups[g.key].length ? (
          <div key={g.key} className="flex flex-col">
            <span className="px-2 text-micro font-semibold uppercase tracking-[0.04em] text-faint">{t(g.label)}</span>
            {groups[g.key].map((r) => (
              <div key={r.other} className="group/rel flex items-center">
                <div className="min-w-0 flex-1">{r.view === 'open' ? <TaskLine id={r.other} /> : <LockedLine stub={r.stub} />}</div>
                {canEdit ? (
                  <button
                    type="button"
                    aria-label={t('boards.removeRelation')}
                    onClick={() => {
                      const [a, b] = removeArgs(task, g.key, r);
                      void setRelation(a, b, r.kind, false);
                    }}
                    className="grid size-6 place-items-center rounded-full text-muted opacity-0 hover:bg-hover hover:text-fg focus-visible:opacity-100 group-hover/rel:opacity-100"
                    data-testid="relation-remove"
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        ) : null,
      )}
      {mentioned.length ? (
        <div className="flex flex-col" data-testid="task-mentions">
          <span className="px-2 text-micro font-semibold uppercase tracking-[0.04em] text-faint">{t('boards.rel.mentions')}</span>
          {mentioned.map((id) => (
            <TaskLine key={id} id={id} quiet />
          ))}
        </div>
      ) : null}
      {canEdit ? (
        <Dropdown.Root modal={false}>
          <Dropdown.Trigger asChild>
            <button type="button" className="flex h-8 items-center gap-1.5 self-start rounded-[var(--radius-row)] px-2 text-control text-muted hover:bg-hover hover:text-fg data-[state=open]:bg-active" data-testid="relation-add">
              <Link2 className="size-3.5" aria-hidden /> {t('boards.addRelation')}
            </button>
          </Dropdown.Trigger>
          <Dropdown.Portal>
            <Dropdown.Content className={cx(menuBox, 'w-52')} sideOffset={4} align="start" onCloseAutoFocus={(e) => e.preventDefault()}>
              {[TaskRelationKind.BLOCKS, TaskRelationKind.RELATES, TaskRelationKind.DUPLICATES].map((k) => (
                <Dropdown.Item key={k} className={menuItem} onSelect={() => window.setTimeout(() => setKind(k), 0)}>
                  {t(k === TaskRelationKind.BLOCKS ? 'boards.rel.blocks' : k === TaskRelationKind.RELATES ? 'boards.rel.relates' : 'boards.rel.duplicates')}
                </Dropdown.Item>
              ))}
            </Dropdown.Content>
          </Dropdown.Portal>
        </Dropdown.Root>
      ) : null}
      {kind !== null ? (
        <ChoiceMenu
          open
          onOpenChange={(v) => {
            if (v) return;
            setKind(null);
            onInput('');
          }}
          groups={[{ id: 't', label: '', items: choices }]}
          width={720} wrap onPick={(c) => void setRelation(task.id, c.id, kind, true)} onInput={onInput} placeholder={t('boards.menu.task')} label={t('boards.addRelation')} loading={loading} emptyText={t('boards.noTasksToLink')}>
          <span className="block h-0" />
        </ChoiceMenu>
      ) : null}
    </section>
  );
}

// ------------------------------------------------------------------ comments | history

/**
 * The lower section (ADR-0091 §1): «Комментарии» (the task room as a chat: oldest first, grouped,
 * the composer below) and «История» (the journal timeline, newest first). The tab is remembered;
 * sending a comment or jumping to one (a search hit) switches to «Комментарии».
 */
/**
 * Newest comments first (CBF-234): the composer sits at the top of the comments, right above the
 * newest one (CBF-325), instead of the dock at the bottom. The history tab keeps the dock.
 * A primitive selector: only a flip of the order or the tab re-renders the caller.
 */
export const useComposerOnTop = (): boolean => useBoardsUi((s) => s.commentOrder === 'newest' && s.activityTab === 'comments');

/** `composer`: the CommentBox shown above the feed when the comments are newest first (see useComposerOnTop). */
export function Activity({ task, room, toEnd, commentsOff, aside, composer }: { task: Task; room: Room; toEnd: () => void; commentsOff: boolean; aside?: ReactNode; composer?: ReactNode }): ReactNode {
  const me = useSession((s) => s.me?.user?.id ?? '');
  useEffect(() => {
    void openRoom(room.id);
    subscribeRooms([room.id]);
  }, [room.id]);
  // Read: the newest comment is in the panel (it is open) and the window has the focus.
  const lastSent = useMessages((s) => {
    const last = s.rooms[room.id]?.items.at(-1);
    return last?.status === 'sent' ? last.msg.id : '';
  });
  useEffect(() => {
    if (!lastSent) return;
    const mark = (): void => {
      if (document.hasFocus()) markRead(room.id, lastSent);
    };
    mark();
    window.addEventListener('focus', mark);
    return () => window.removeEventListener('focus', mark);
  }, [lastSent, room.id]);
  const section = useRef<HTMLElement>(null);
  // A new comment of mine: «Комментарии» and the panel scrolled to it.
  const mine = useMessages((s) => {
    const last = s.rooms[room.id]?.items.at(-1);
    return last && last.msg.authorId === me && last.status !== 'sent' ? last.key : '';
  });
  useEffect(() => {
    if (!mine) return;
    if (useBoardsUi.getState().activityTab !== 'comments') useBoardsUi.getState().setActivityTab('comments');
    // Oldest first the new comment is at the end of the panel; newest first, at the top of the feed (CBF-234).
    requestAnimationFrame(() => {
      if (useBoardsUi.getState().commentOrder !== 'newest') {
        toEnd();
        return;
      }
      section.current?.querySelector<HTMLElement>('[data-testid="activity-feed"] [data-message-id]')?.scrollIntoView({ block: 'nearest' });
    });
  }, [mine, toEnd]);
  const tab = useBoardsUi((s) => s.activityTab);
  const order = useBoardsUi((s) => s.commentOrder);
  const orders = useMemo((): Array<{ value: CommentOrder; label: string }> => [
    { value: 'oldest', label: t('boards.hist.orderOldest') },
    { value: 'newest', label: t('boards.hist.orderNewest') },
  ], []);
  // Seen (ADR-0140): the newest comment is actually on screen (at least half of it, or 120 px of
  // a tall one) with the window focused — the others' ✓✓ and «Прочитали». Opening the panel
  // alone only marks read (above), as before.
  useEffect(() => {
    if (!lastSent || tab !== 'comments') return;
    // Rows carry the item key (an own message keeps its local key after the send).
    const key = useMessages.getState().rooms[room.id]?.items.at(-1)?.key ?? lastSent;
    const el = section.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(key)}"]`);
    if (!el) return;
    let visible = false;
    const mark = (): void => {
      if (visible && document.hasFocus()) markRead(room.id, lastSent, true);
    };
    const io = new IntersectionObserver(
      ([e]) => {
        visible = !!e?.isIntersecting && (e.intersectionRatio >= 0.5 || e.intersectionRect.height >= 120);
        mark();
      },
      { threshold: [0, 0.25, 0.5, 1] },
    );
    io.observe(el);
    window.addEventListener('focus', mark);
    return () => {
      io.disconnect();
      window.removeEventListener('focus', mark);
    };
  }, [lastSent, room.id, tab]);
  // A jump to a comment (a search hit, ADR-0062 §4): page up to it, scroll it into view, flash it.
  const jump = useChatView((s) => (s.jump?.roomId === room.id ? s.jump : null));
  useEffect(() => {
    if (!jump) return;
    useChatView.getState().clearJump();
    const target = jump.messageId;
    if (useBoardsUi.getState().activityTab !== 'comments') useBoardsUi.getState().setActivityTab('comments');
    void revealOlder(room.id, target).then((ok) => {
      // CBF-322: only the last jump lands (another notice clicked meanwhile wins).
      if (!isLatestJump(jump.seq)) return;
      if (!ok || jumpTargetGone(useMessages.getState().rooms[room.id]?.items, target)) {
        toast.info(t('chat.messageGone'));
        return;
      }
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!isLatestJump(jump.seq)) return;
          const el = section.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(target)}"]`);
          if (!el) return;
          el.scrollIntoView({ block: 'center' });
          landJump(jump);
        }),
      );
    });
  }, [jump, room.id]);
  // A jump to a history entry (a status / assignee notice, CBF-322): «История», which takes it.
  const historyJump = useChatView((s) => s.jump?.roomId === historyScope(task.id));
  useEffect(() => {
    if (historyJump && useBoardsUi.getState().activityTab !== 'history') useBoardsUi.getState().setActivityTab('history');
  }, [historyJump]);
  const tabs = useMemo((): Array<{ value: ActivityTab; label: string }> => [
    { value: 'comments', label: t('boards.hist.comments') },
    { value: 'history', label: t('boards.hist.history') },
  ], []);
  return (
    <section ref={section} className="-mx-5 flex flex-col border-t border-line pt-3" aria-label={t('boards.activity')} data-testid="task-activity" data-tab={tab}>
      {aside ? (
        <div className="flex min-h-8 items-center gap-2 px-5 pb-2">
          <h2 className="flex-1 text-control font-semibold text-fg">{t('boards.activity')}</h2>
          {aside}
        </div>
      ) : null}
      <div className="flex items-center gap-2 px-5 pb-2">
        <ChoiceSwitch value={tab} options={tabs} onChange={useBoardsUi.getState().setActivityTab} label={t('boards.hist.label')} phone="segmented" testId="activity-tabs" />
        {tab === 'comments' ? (
          <span className="ml-auto">
            <ChoiceSwitch value={order} options={orders} onChange={useBoardsUi.getState().setCommentOrder} label={t('boards.hist.orderLabel')} phone="picker" compact testId="comment-order" />
          </span>
        ) : null}
      </div>
      {tab === 'comments' && composer ? <div className="px-5 empty:hidden" data-testid="task-composer-top">{composer}</div> : null}
      {tab === 'comments' ? (
        <TaskComments task={task} roomId={room.id} commentsOff={commentsOff} />
      ) : (
        <TaskHistory key={task.id} taskId={task.id} workspaceId={task.workspaceId} boardId={task.boardId} />
      )}
    </section>
  );
}

/**
 * «К упоминанию» in a task (CBF-322), where its arrow points: back to a comment, a history entry
 * (stage 2: on «История», newest first) or the mention in the description. Two instances per task
 * scroll element, not inside the comments section: `at="top"` its first child (↑, sticky at the top
 * of the visible part), `at="bottom"` its last child (↓, sticky at the foot) — wherever the reader
 * scrolled, the description included. 0 px tall: the pill hangs from / rises from it. Only the
 * feed the mark belongs to is watched; a mark of the other tab's feed is dropped (its pill unmounts).
 */
export function TaskMentionReturn({ taskId, roomId, scroller, at }: { taskId: string; roomId: string; scroller: () => HTMLElement | null; at: 'top' | 'bottom' }): ReactNode {
  const mark = useChatView((s) => taskMarkOf(s.mentionMark?.scope, taskId, roomId));
  const tab = useBoardsUi((s) => s.activityTab);
  const newestComments = useBoardsUi((s) => s.commentOrder === 'newest');
  if (!mark || (mark === 'comments' && tab !== 'comments') || (mark === 'history' && tab !== 'history')) return null;
  const scope = mark === 'comments' ? roomId : mark === 'history' ? historyScope(taskId) : descriptionScope(taskId);
  const newestFirst = mark === 'history' || (mark === 'comments' && newestComments);
  const attr = mark === 'history' ? 'data-activity-id' : mark === 'description' ? 'data-mention-user' : undefined;
  const ordered = mark !== 'description';
  // Newest first, the phone has no dock under the scroll: the pill clears the home indicator.
  if (at === 'top') return <MentionReturn scope={scope} root={scroller} newestFirst={newestFirst} attr={attr} ordered={ordered} up="sticky top-3 h-0 items-start px-5" />;
  return <MentionReturn scope={scope} root={scroller} newestFirst={newestFirst} attr={attr} ordered={ordered} down={cx('sticky bottom-3 h-0 items-end px-5', newestComments && tab === 'comments' && 'mobile:bottom-[calc(0.75rem+var(--safe-bottom,0px))]')} />;
}

/** «Комментарии»: the task room's messages with the chat's own rows (reactions, replies, edits). */
function TaskComments({ task, roomId, commentsOff }: { task: Task; roomId: string; commentsOff: boolean }): ReactNode {
  const state = useMessages((s) => s.rooms[roomId] ?? EMPTY_ROOM_MESSAGES);
  const me = useSession((s) => s.me?.user?.id ?? '');
  const perms = useTaskPerms(task);
  const roomPerms = useMemo(() => taskRoomPermissions(perms, !!task.archivedAt, commentsOff), [perms, task.archivedAt, commentsOff]);
  const [cache] = useState(() => new Map<string, RowMeta>());
  const order = useBoardsUi((s) => s.commentOrder);
  const [flipCache] = useState(() => new Map<string, RowMeta>());
  // Grouping and date pills are built chronologically, then flipped for the newest-first view.
  const metas = useMemo(() => {
    const m = buildMetas(state.items, '', me, cache);
    if (order !== 'newest') return m;
    const items = state.items;
    return reverseMetas(m, (i) => { const c = items[i]; return c ? dayKey(c) : ''; }, (i) => items[i]?.key ?? '', flipCache);
  }, [state.items, me, cache, order, flipCache]);
  const items = useMemo(() => orderComments(state.items, order), [state.items, order]);
  const highlight = useChatView((s) => s.highlight);
  const taskKeys = useMemo(() => taskKeyRenderer(task.id, task.workspaceId, true), [task.id, task.workspaceId]);
  // Older comments load at the far end of the list: above oldest-first, below newest-first.
  const older = state.hasMoreBefore ? (
    <button type="button" onClick={() => void loadOlder(roomId)} className={cx('mx-5 h-7 self-start rounded-full px-2.5 text-caption text-accent-text hover:bg-hover', order === 'newest' ? 'mt-2' : 'mb-2')} data-testid="activity-older">
      {state.loading ? <Spinner className="size-3.5" /> : t('boards.olderComments')}
    </button>
  ) : null;
  return (
    <>
      {order === 'newest' ? null : older}
      <div className="flex flex-col px-1" data-testid="activity-feed" data-order={order}>
        {items.map((c, i) => {
          const meta = metas[i];
          if (!meta) return null;
          return c.msg.kind === MessageKind.SYSTEM ? (
            <SystemRow key={c.key} c={c} meta={meta} workspaceId={task.workspaceId} perms={roomPerms} highlighted={highlight === c.key} />
          ) : (
            <MessageRow key={c.key} c={c} meta={meta} own={c.msg.authorId === me} workspaceId={task.workspaceId} roomId={roomId} perms={roomPerms} highlighted={highlight === c.key} noPreview taskKeys={taskKeys} />
          );
        })}
        {state.items.length === 0 && !state.loading ? (
          <p className="px-5 py-3 text-caption text-muted" data-testid="activity-empty">
            {t('boards.hist.noComments')}
          </p>
        ) : null}
      </div>
      {order === 'newest' ? older : null}
    </>
  );
}

/** The chat composer of the task room (attachments, stickers, voice, replies, mentions). */
export function CommentBox({ task, room, perms, commentsOff, className, autoFocus, flush }: { task: Task; room: Room; perms: bigint | undefined; commentsOff: boolean; className?: string; autoFocus?: boolean; flush?: boolean }): ReactNode {
  // COMMENTS off (ADR-0058 §3): the room is read-only like an archived task's — no composer.
  const roomPerms = useMemo(() => taskRoomPermissions(perms ?? 0n, !!task.archivedAt, commentsOff), [perms, task.archivedAt, commentsOff]);
  const [files, setFiles] = useState<OutgoingFile[]>([]);
  const canAttach = (roomPerms & BigInt(Permission.ATTACH_FILES)) !== 0n;
  const addFiles = useCallback(
    (list: File[]) => {
      if (!canAttach) return;
      const fit = fittingFiles(task.workspaceId, list);
      if (fit.length > 0) setFiles((cur) => [...cur, ...fit.map(toOutgoing)].slice(0, 20));
    },
    [canAttach, task.workspaceId],
  );
  const [dragging, drop] = useFileDrop(canAttach, addFiles);
  // Selection mode of the comments (CBF-199, «Выбрать» or ⌘-click): its bar replaces the composer
  // as in a chat room — the only way out besides Esc; leaving the task clears it.
  const selecting = useChatSelect((s) => s.roomId === room.id);
  useEffect(
    () => () => {
      if (useChatSelect.getState().roomId === room.id) useChatSelect.getState().clear();
    },
    [room.id],
  );
  const canSend = (roomPerms & BigInt(Permission.SEND_MESSAGES)) !== 0n;
  if (!canSend && !selecting) return null;
  return (
    <div className={cx('relative shrink-0', className ?? 'border-t border-line bg-feed mobile:pb-[var(--safe-bottom)]')} data-testid="task-composer" {...drop}>
      {selecting ? <SelectionBar roomId={room.id} /> : null}
      {/* Hidden, not unmounted, during the selection: the draft and the attachments stay. */}
      {canSend ? (
        <div className={selecting ? 'hidden' : undefined}>
          <Composer workspaceId={task.workspaceId} room={room} perms={roomPerms} files={files} setFiles={setFiles} addFiles={addFiles} {...(autoFocus === false ? { autoFocus } : {})} {...(flush ? { flush } : {})} />
        </div>
      ) : null}
      {dragging ? <div className="pointer-events-none absolute inset-1 rounded-[var(--radius-card)] border-2 border-dashed border-accent" aria-hidden /> : null}
    </div>
  );
}
