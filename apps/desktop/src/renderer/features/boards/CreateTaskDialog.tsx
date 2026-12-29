import { BoardFeature, TaskPriority, BoardStatusType, TaskRelationKind } from '@calaba/protocol';
import * as Dropdown from '../../components/radix/dropdown-menu';
import { BadgeCheck, CalendarClock, CalendarPlus, Check, CornerUpLeft, Diamond, Eye, FolderKanban, Paperclip, SquareKanban, Tag, Triangle, UserRound, X } from 'lucide-react';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { PmNode } from '@calaba/wiki-doc/markdown';
import { useShallow } from 'zustand/react/shallow';
import { Button, Modal, Toggle, cx } from '../../components/ui';
import { t } from '../../i18n';
import { clampRequired, quorumChoices, toggleApprover } from '../../lib/boards/approvals';
import { featureOn, scaleValues } from '../../lib/boards/features';
import { isUploading, readyIds, roomLeft } from '../../lib/boards/pendingFiles';
import { addAssignee, draftsOf, removeAssignee, type AssigneeDraft } from '../../lib/boards/assignees';
import { MOD } from '../../components/ui';
import { uploadFile } from '../../lib/api/endpoints';
import { createTask, openTaskAnywhere, setRelation, setWatcher, taskLink, updateTask } from '../../services/boards';
import { sendMessage } from '../../services/chat';
import { boardsApi } from '../../services/boardsApi';
import { useBoards, workspaceBoards } from '../../stores/boards';
import { menuBox, menuItem } from '../shell/menu';
import { useBoardsUi, type TaskFromMessage } from '../../stores/boardsUi';
import { memberName } from '../../stores/workspaces';
import { toast, useToasts } from '../../stores/toasts';
import type { UploadedImage, WikiEditorApi } from '../wiki/editor';
import { docImageIds, docToDescription } from './descriptionDoc';
import { RichDescription } from './RichDescription';
import { PendingFileList, usePendingFiles } from './CreateTaskAttachments';
import { ApproverMenu, AssigneeMenu, DateMenu, EstimateMenu, LabelMenu, MemberAvatar, MilestoneMenu, PriorityMenu, ProjectMenu, StatusMenu, estimateLabel, useToday } from './menus';
import { ProjectIcon } from './ProjectIcon';
import { hasBit, sortedStatuses, CREATE_TASKS } from './model';
import { Dot, PRIORITY_LABEL, PriorityIcon, StatusIcon, formatDue } from './visuals';

const NONE: string[] = [];
const DESCRIPTION_MAX = 20000;
const ATTACH_MAX = 20;

/** The doc's pictures out (another board cannot take files uploaded to this one). */
function dropImages(api: WikiEditorApi | null): void {
  const ed = api?.editor;
  if (!ed || ed.isDestroyed) return;
  const at: number[] = [];
  ed.state.doc.descendants((n, pos) => {
    if (n.type.name === 'image') at.push(pos);
  });
  if (!at.length) return;
  const tr = ed.state.tr;
  for (const pos of at.reverse()) tr.delete(pos, pos + 1);
  ed.view.dispatch(tr);
}

/**
 * «Новая задача» (ADR-0042 §5, Linear's create dialog): title, description, the properties as a
 * row of chips (status of the column it came from, priority, assignees, labels, due date,
 * estimate, milestone) and «Создать ещё» — the dialog stays for the next one. ⌘↩ creates.
 */
export function CreateTaskDialog(): ReactNode {
  const req = useBoardsUi((s) => s.createFor);
  if (!req) return null;
  return (
    <Dialog
      key={`${req.boardId}:${req.statusId ?? ''}:${req.priority ?? ''}:${req.parentId ?? ''}:${req.projectId ?? ''}:${req.fromMessage?.id ?? ''}:${req.markParentOf ?? ''}:${req.blockRelation?.otherId ?? ''}`}
      initialBoard={req.boardId}
      statusId={req.statusId}
      initialPriority={req.priority}
      parentId={req.parentId}
      initialProject={req.projectId}
      fromMessage={req.fromMessage}
      markParentOf={req.markParentOf}
      blockRelation={req.blockRelation}
    />
  );
}

/**
 * The board a task from a message goes to: the one used last time in that workspace, else the
 * open board, else the first where the viewer may create tasks ('' = none).
 */
export function boardForMessage(workspaceId: string): string {
  const ui = useBoardsUi.getState();
  const ok = new Set(
    workspaceBoards(useBoards.getState().boards, workspaceId)
      .filter((b) => hasBit(b.permissions, CREATE_TASKS))
      .map((b) => b.id),
  );
  for (const id of [ui.lastBoard[workspaceId], ui.boardOf[workspaceId]]) if (id && ok.has(id)) return id;
  return ok.values().next().value ?? '';
}

function Dialog({
  initialBoard,
  statusId,
  initialPriority,
  parentId,
  initialProject,
  fromMessage,
  markParentOf,
  blockRelation,
}: {
  initialBoard: string;
  statusId?: string | undefined;
  /** The list group's «+» («Срочные», a priority group): the priority to start with. */
  initialPriority?: TaskPriority | undefined;
  parentId?: string | undefined;
  /** The project screen's «+»: the project to start in (ADR-0184 §B). */
  initialProject?: string | undefined;
  fromMessage?: TaskFromMessage | undefined;
  markParentOf?: string | undefined;
  blockRelation?: { otherId: string; direction: 'blocks' | 'blocked' } | undefined;
}): ReactNode {
  const [boardId, setBoardId] = useState(initialBoard);
  const board = useBoards((s) => s.boards[boardId]);
  const close = (): void => useBoardsUi.getState().openCreate(null);
  const def = sortedStatuses(board).find((s) => s.isDefault)?.id ?? sortedStatuses(board)[0]?.id ?? '';
  // CBF-312: the message belongs to the first task only — «Создать ещё» goes on with plain tasks
  // (no second reply in the chat, no watcher, no from_message_id on a task that quotes nothing).
  const [src, setSrc] = useState(fromMessage);
  const [title, setTitle] = useState(() => fromMessage?.title ?? '');
  // The message's author as a watcher, preselected; one click takes them off.
  const [watch, setWatch] = useState(!!fromMessage?.watcherId);
  // The reply with the task's link in the source chat: on by default, the task's author may keep it out.
  const [post, setPost] = useState(!!fromMessage?.card);
  // The description is the rich editor's (uncontrolled: typing never re-renders the dialog); read on submit.
  const desc = useRef<WikiEditorApi | null>(null);
  const [descKey, setDescKey] = useState(0);
  const [inlineUploads, setInlineUploads] = useState(0);
  const [status, setStatus] = useState(statusId ?? def);
  const [priority, setPriority] = useState<TaskPriority>(initialPriority ?? TaskPriority.NONE);
  const [assignees, setAssignees] = useState<AssigneeDraft[]>([]);
  const [labels, setLabels] = useState<string[]>([]);
  const [start, setStart] = useState('');
  const [due, setDue] = useState('');
  const [estimate, setEstimate] = useState(0);
  const [milestone, setMilestone] = useState('');
  const [project, setProject] = useState(initialProject ?? '');
  // ADR-0049: optional approvers from the start and the quorum (0 = all).
  const [approvers, setApprovers] = useState<string[]>([]);
  const [required, setRequired] = useState(0);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const files = usePendingFiles(boardsApi.uploadPath(boardId));
  const filesRef = useRef(files.items);
  useLayoutEffect(() => {
    filesRef.current = files.items;
  });
  // ⌘↩ in the description creates the task (before the editor's own ⌘↩ — a line break).
  const submitKey = useCallback((e: KeyboardEvent): boolean => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return false;
    (e.target instanceof Element ? e.target.closest('form') : null)?.requestSubmit();
    return true;
  }, []);
  const onDescReady = useCallback((a: WikiEditorApi | null) => {
    desc.current = a;
  }, []);
  // A picture in the description is uploaded to the board now and attached with the task.
  const uploadPicture = useCallback(
    async (f: File): Promise<UploadedImage> => {
      const inDoc = desc.current ? docImageIds(desc.current.getJSON() as PmNode).length : 0;
      if (filesRef.current.length + inDoc >= ATTACH_MAX) throw new Error('too many attachments');
      setInlineUploads((n) => n + 1);
      try {
        const up = await uploadFile(boardsApi.uploadPath(boardId), f, f.name || 'image.png', () => undefined).promise;
        return { fileId: up.id, width: up.width, height: up.height };
      } finally {
        setInlineUploads((n) => n - 1);
      }
    },
    [boardId],
  );
  const today = useToday();
  const st = board?.statuses.find((s) => s.id === status);
  const ms = board?.milestones.find((m) => m.id === milestone);
  const pj = board?.projects.find((p) => p.id === project);
  const chosen = useMemo(() => (board?.labels ?? []).filter((l) => labels.includes(l.id)), [board?.labels, labels]);
  const boards = useBoards(
    useShallow((s) =>
      fromMessage && board
        ? workspaceBoards(s.boards, board.workspaceId)
            .filter((b) => hasBit(b.permissions, CREATE_TASKS))
            .map((b) => `${b.id}\u0000${b.emoji ? `${b.emoji} ` : ''}${b.name}`)
        : NONE,
    ),
  );
  if (!board || !hasBit(board.permissions, CREATE_TASKS)) return null;
  // Board features (ADR-0058 §3): no chips of a disabled feature, and nothing of one is sent.
  const on = (f: BoardFeature): boolean => featureOn(board.disabledFeatures, f);
  // Another board: its statuses, labels and milestones differ — those picks start over.
  const pickBoard = (id: string): void => {
    if (id === boardId) return;
    const next = useBoards.getState().boards[id];
    setBoardId(id);
    setStatus(sortedStatuses(next).find((s) => s.isDefault)?.id ?? sortedStatuses(next)[0]?.id ?? '');
    setLabels([]);
    setMilestone('');
    setProject('');
    files.clear();
    dropImages(desc.current);
    // Another estimate scale: a value outside it would be refused (422).
    if (!scaleValues(next?.estimateScale).includes(estimate)) setEstimate(0);
  };

  const uploading = isUploading(files.items) || inlineUploads > 0;
  const attachOn = on(BoardFeature.ATTACHMENTS);
  const addFiles = (list: File[]): void => {
    if (attachOn) files.add(list);
  };
  const submit = async (): Promise<void> => {
    if (!title.trim() || busy || uploading) return;
    const doc = desc.current ? (desc.current.getJSON() as PmNode) : null;
    const description = doc ? docToDescription(doc) : '';
    if (description.length > DESCRIPTION_MAX) {
      toast.error(t('boards.descriptionTooLong', { n: DESCRIPTION_MAX.toLocaleString() }));
      return;
    }
    setBusy(true);
    const made = await createTask(boardId, {
      title: title.trim(),
      description,
      statusId: status,
      priority: on(BoardFeature.PRIORITY) ? priority : TaskPriority.NONE,
      assignees: draftsOf(assignees),
      labelIds: on(BoardFeature.LABELS) ? labels : [],
      startOn: on(BoardFeature.START_DATE) ? start : '',
      dueOn: on(BoardFeature.DUE_DATE) ? due : '',
      estimate: on(BoardFeature.ESTIMATE) ? estimate : 0,
      milestoneId: on(BoardFeature.MILESTONES) ? milestone : '',
      // ADR-0175: a subtask without a pick takes its parent's project on the server.
      ...(on(BoardFeature.PROJECTS) && project ? { projectId: project } : {}),
      approverIds: on(BoardFeature.APPROVALS) ? approvers : [],
      approvalRequired: on(BoardFeature.APPROVALS) ? clampRequired(required, approvers.length) : 0,
      attachmentIds: on(BoardFeature.ATTACHMENTS) ? [...new Set([...readyIds(files.items), ...(doc ? docImageIds(doc) : [])])] : [],
      parentId: parentId ?? '',
      ...(src ? { fromMessageId: src.id, fromMessageInDescription: src.description !== undefined } : {}),
    }, {
      ...(watch && src?.watcherId ? { watcherId: src.watcherId } : {}),
      ...(src?.description ? { quoted: src.description } : {}),
    });
    setBusy(false);
    if (!made) return;
    // «Создать связанную»: the made task takes its place in the relation right away —
    // a failing link (feature off, limits) keeps the task, the toast already said it exists.
    if (markParentOf && markParentOf !== made.id) void updateTask(markParentOf, { parentId: made.id });
    if (blockRelation && blockRelation.otherId !== made.id) {
      const [a, b] = blockRelation.direction === 'blocks' ? [made.id, blockRelation.otherId] : [blockRelation.otherId, made.id];
      void setRelation(a, b, TaskRelationKind.BLOCKS, true);
    }
    if (fromMessage) {
      useBoardsUi.getState().setLastBoard(board.workspaceId, boardId);
      if (watch && src?.watcherId) void setWatcher(made.id, src.watcherId, true, true);
      // The card in the source chat: a reply with the task's link, sent as any message (SEND_MESSAGES
      // checked by the server); each reader's unfurl shows the task only to those who see it.
      const card = post ? src?.card : undefined;
      if (card) void sendMessage(card.workspaceId, card.roomId, taskLink(made.key), [], card.replyToId, undefined, card.threadRootId ? { rootId: card.threadRootId, broadcast: false } : undefined);
    }
    useToasts.getState().push('success', t('boards.created', { key: made.key }), {
      label: t('boards.open'),
      run: () => (fromMessage ? openTaskAnywhere(made) : useBoardsUi.getState().openTask(made.id)),
    });
    if (more) {
      setSrc(undefined);
      setTitle('');
      setDescKey((k) => k + 1);
      files.clear();
      titleRef.current?.focus();
    } else close();
  };

  const chip = 'inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border border-line px-2.5 text-control text-fg hover:bg-hover data-[state=open]:bg-active';
  return (
    <Modal
      open
      onClose={close}
      wide
      title={t('boards.newTaskIn', { board: `${board.emoji ? `${board.emoji} ` : ''}${board.name}` })}
      initialFocus={titleRef}
      footer={
        <>
          <label className="mr-auto flex min-w-0 items-center gap-2 text-control text-muted">
            <Toggle label={t('boards.createMore')} checked={more} onChange={setMore} />
            {t('boards.createMore')}
          </label>
          {/* Phone: the footer is one row; «×» closes, so «Отмена» gives its room to the toggle label. */}
          <Button variant="secondary" onClick={close} className="mobile:hidden">
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void submit()} busy={busy} disabled={!title.trim() || uploading} title={`${MOD}↩`} data-testid="create-task-submit">
            {t('boards.createTask')}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        onKeyDown={(e) => {
          // The description's editor submits on ⌘↩ itself (onKey) and marks the key handled.
          if (e.defaultPrevented) return;
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
        }}
        onDragOver={(e) => {
          if (attachOn && e.dataTransfer.types.includes('Files')) e.preventDefault();
        }}
        onDrop={(e) => {
          if (!attachOn || !e.dataTransfer.files.length) return;
          // Pictures dropped on the description go into its text (the editor uploads them).
          const inText = e.target instanceof Element && !!e.target.closest('.wiki-editor');
          e.preventDefault();
          addFiles([...e.dataTransfer.files].filter((f) => !(inText && f.type.startsWith('image/'))));
        }}
        data-testid="create-task"
      >
        <input
          ref={titleRef}
          value={title}
          maxLength={200}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={t('boards.taskTitlePlaceholder')}
          aria-label={t('boards.taskTitle')}
          className="selectable h-9 w-full bg-transparent text-title font-semibold text-fg outline-none placeholder:text-faint"
          data-testid="create-task-title"
        />
        <div
          onPaste={(e) => {
            // Pictures go into the text (the editor); other pasted files become attachments.
            const other = [...e.clipboardData.files].filter((f) => !f.type.startsWith('image/'));
            if (!attachOn || !other.length) return;
            e.preventDefault();
            addFiles(other);
          }}
        >
          <RichDescription
            key={descKey}
            workspaceId={board.workspaceId}
            initial={descKey === 0 ? (fromMessage?.description ?? '') : ''}
            onUploadImage={attachOn ? uploadPicture : undefined}
            onReady={onDescReady}
            onKey={submitKey}
            fallback={<div className="min-h-24 text-body text-faint">{t('boards.descriptionEditorPlaceholder')}</div>}
            className="min-h-24"
          />
        </div>
        <PendingFileList items={files.items} onRemove={files.remove} />
        <div className="flex flex-wrap gap-1.5 border-t border-line pt-3" data-testid="create-task-props">
          {boards.length > 1 ? (
            <Dropdown.Root modal={false}>
              <Dropdown.Trigger asChild>
                <button type="button" className={chip} data-testid="create-task-board">
                  <SquareKanban className="size-3.5 text-muted" aria-hidden /> {board.emoji ? `${board.emoji} ` : ''}
                  {board.name}
                </button>
              </Dropdown.Trigger>
              <Dropdown.Portal>
                <Dropdown.Content className={cx(menuBox, 'w-56')} sideOffset={4} align="start" collisionPadding={16}>
                  {boards.map((x) => {
                    const [id = '', label = ''] = x.split('\u0000');
                    return (
                      <Dropdown.Item key={id} className={menuItem} onSelect={() => pickBoard(id)}>
                        {label}
                      </Dropdown.Item>
                    );
                  })}
                </Dropdown.Content>
              </Dropdown.Portal>
            </Dropdown.Root>
          ) : null}
          <StatusMenu boardId={boardId} value={status} onPick={setStatus}>
            <button type="button" className={chip}>
              <StatusIcon type={st?.type ?? BoardStatusType.UNSPECIFIED} color={st?.color ?? 0} icon={st?.icon} /> {st?.name ?? ''}
            </button>
          </StatusMenu>
          {on(BoardFeature.PRIORITY) ? (
            <PriorityMenu value={priority} onPick={setPriority}>
              <button type="button" className={chip}>
                <PriorityIcon priority={priority} /> {t(PRIORITY_LABEL[priority] ?? 'boards.prio.none')}
              </button>
            </PriorityMenu>
          ) : null}
          <AssigneeMenu
            workspaceId={board.workspaceId}
            boardId={boardId}
            value={assignees.map((a) => a.userId)}
            onToggle={(u) => setAssignees((cur) => (cur.some((a) => a.userId === u) ? removeAssignee(cur, u) : addAssignee(cur, u)))}
            onNone={() => setAssignees([])}
          >
            <button type="button" className={chip} data-testid="create-task-assignees">
              {assignees.length ? (
                <>
                  <span className="flex -space-x-1.5">
                    {assignees.slice(0, 3).map((a) => (
                      <span key={a.userId} className="rounded-full ring-2 ring-[var(--color-popover)]">
                        <MemberAvatar workspaceId={board.workspaceId} userId={a.userId} size={18} />
                      </span>
                    ))}
                  </span>
                  {t('boards.nAssignees', { n: assignees.length })}
                </>
              ) : (
                <>
                  <UserRound className="size-3.5 text-muted" aria-hidden /> {t('boards.f.assignee')}
                </>
              )}
            </button>
          </AssigneeMenu>
          {src?.watcherId ? (
            <button
              type="button"
              className={cx(chip, !watch && 'text-muted')}
              aria-pressed={watch}
              title={t('boards.fromMessage.watcher')}
              onClick={() => setWatch((v) => !v)}
              data-testid="create-task-watcher"
            >
              <Eye className="size-3.5" aria-hidden />
              {watch ? <MemberAvatar workspaceId={board.workspaceId} userId={src.watcherId} size={18} /> : null}
              <span className={cx('truncate', !watch && 'line-through')}>{memberName(board.workspaceId, src.watcherId)}</span>
              {watch ? <X className="size-3.5 text-muted" aria-hidden /> : null}
            </button>
          ) : null}
          {src?.card ? (
            <button
              type="button"
              className={cx(chip, !post && 'text-muted')}
              aria-pressed={post}
              title={t('boards.fromMessage.cardHint')}
              onClick={() => setPost((v) => !v)}
              data-testid="create-task-post-card"
            >
              <CornerUpLeft className="size-3.5" aria-hidden />
              <span className={cx('truncate', !post && 'line-through')}>{t('boards.fromMessage.card')}</span>
              {post ? <X className="size-3.5 text-muted" aria-hidden /> : null}
            </button>
          ) : null}
          {on(BoardFeature.LABELS) ? (
            <LabelMenu boardId={boardId} value={labels} canCreate onToggle={(l) => setLabels((cur) => (cur.includes(l) ? cur.filter((x) => x !== l) : [...cur, l]))}>
              <button type="button" className={chip}>
                {chosen.length ? (
                  chosen.slice(0, 3).map((l) => (
                    <span key={l.id} className="inline-flex items-center gap-1">
                      <Dot color={l.color} /> {l.name}
                    </span>
                  ))
                ) : (
                  <>
                    <Tag className="size-3.5 text-muted" aria-hidden /> {t('boards.f.label')}
                  </>
                )}
              </button>
            </LabelMenu>
          ) : null}
          {on(BoardFeature.START_DATE) ? (
            <DateMenu
              value={start}
              onPick={(d) => {
                setStart(d);
                // The server refuses a due date before the start (422): the later pick wins.
                if (d && due && due < d) setDue('');
              }}
              title={t('boards.f.startOn')}
            >
              <button type="button" className={cx(chip, !start && 'text-muted')} data-testid="create-start">
                <CalendarPlus className="size-3.5" aria-hidden /> {start ? formatDue(start, today) : t('boards.f.startOn')}
              </button>
            </DateMenu>
          ) : null}
          {on(BoardFeature.DUE_DATE) ? (
            <DateMenu
              value={due}
              onPick={(d) => {
                setDue(d);
                if (d && start && d < start) setStart('');
              }}
              title={t('boards.f.dueOn')}
            >
              <button type="button" className={cx(chip, !due && 'text-muted')} data-testid="create-due">
                <CalendarClock className="size-3.5" aria-hidden /> {due ? formatDue(due, today) : t('boards.f.dueOn')}
              </button>
            </DateMenu>
          ) : null}
          {on(BoardFeature.ESTIMATE) ? (
            <EstimateMenu value={estimate} scale={board.estimateScale} onPick={setEstimate}>
              <button type="button" className={cx(chip, !estimate && 'text-muted')}>
                <Triangle className="size-3.5" aria-hidden /> {estimate ? estimateLabel(estimate, board.estimateScale) : t('boards.f.estimate')}
              </button>
            </EstimateMenu>
          ) : null}
          {on(BoardFeature.APPROVALS) ? (
            <ApproverMenu
              workspaceId={board.workspaceId}
              boardId={boardId}
              value={approvers}
              onToggle={(u) => {
                const next = toggleApprover(approvers, u);
                setApprovers(next);
                setRequired((r) => clampRequired(r, next.length));
              }}
            >
              <button type="button" className={cx(chip, !approvers.length && 'text-muted')} data-testid="create-task-approvers">
                {approvers.length ? (
                  <>
                    <span className="flex -space-x-1.5">
                      {approvers.slice(0, 3).map((u) => (
                        <span key={u} className="rounded-full ring-2 ring-[var(--color-popover)]">
                          <MemberAvatar workspaceId={board.workspaceId} userId={u} size={18} />
                        </span>
                      ))}
                    </span>
                    {t('boards.nApprovers', { n: approvers.length })}
                  </>
                ) : (
                  <>
                    <BadgeCheck className="size-3.5" aria-hidden /> {t('boards.approvals')}
                  </>
                )}
              </button>
            </ApproverMenu>
          ) : null}
          {on(BoardFeature.APPROVALS) && approvers.length > 1 ? (
            <Dropdown.Root modal={false}>
              <Dropdown.Trigger asChild>
                <button type="button" className={chip} data-testid="create-task-quorum">
                  {t('boards.quorum')}: {required ? t('boards.quorumN', { n: required, m: approvers.length }) : t('boards.quorumAll')}
                </button>
              </Dropdown.Trigger>
              <Dropdown.Portal>
                <Dropdown.Content className={cx(menuBox, 'w-40')} sideOffset={4} align="start" collisionPadding={16}>
                  {quorumChoices(approvers.length).map((r) => (
                    <Dropdown.Item key={r} className={menuItem} onSelect={() => setRequired(r)}>
                      {r === required ? <Check className="size-3.5" aria-hidden /> : <span className="size-3.5" />}
                      {r ? t('boards.quorumN', { n: r, m: approvers.length }) : t('boards.quorumAll')}
                    </Dropdown.Item>
                  ))}
                </Dropdown.Content>
              </Dropdown.Portal>
            </Dropdown.Root>
          ) : null}
          {attachOn && roomLeft(files.items) > 0 ? (
            <>
              <button type="button" className={cx(chip, 'text-muted')} onClick={() => fileInput.current?.click()} data-testid="create-task-attach">
                <Paperclip className="size-3.5" aria-hidden /> {t('boards.attach')}
              </button>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  addFiles([...(e.target.files ?? [])]);
                  e.target.value = '';
                }}
              />
            </>
          ) : null}
          {board.projects.length && on(BoardFeature.PROJECTS) ? (
            <ProjectMenu boardId={boardId} value={project} onPick={setProject}>
              <button type="button" className={cx(chip, !pj && 'text-muted')} data-testid="create-task-project">
                {pj ? <ProjectIcon status={pj.status} /> : <FolderKanban className="size-3.5" aria-hidden />} {pj ? pj.name : t('boards.f.project')}
              </button>
            </ProjectMenu>
          ) : null}
          {board.milestones.length && on(BoardFeature.MILESTONES) ? (
            <MilestoneMenu boardId={boardId} value={milestone} onPick={setMilestone}>
              <button type="button" className={cx(chip, !ms && 'text-muted')}>
                <Diamond className="size-3.5" aria-hidden /> {ms ? ms.name : t('boards.f.milestone')}
              </button>
            </MilestoneMenu>
          ) : null}
        </div>
      </form>
    </Modal>
  );
}
