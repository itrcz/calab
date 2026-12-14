import * as Popover from '../../components/radix/popover';
import { AtSign, CheckCheck, FileText, Hash, Inbox, SquareCheckBig, Volume2 } from 'lucide-react';
import { TaskPriority, WikiNoticeKind, type Message, type Task, type TaskNoticeEntry, type WikiNoticeEntry } from '@calaba/protocol';
import { memo, useCallback, useEffect, useMemo, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Avatar } from '../../components/Avatar';
import { DismissButton } from '../../components/DismissButton';
import { CountBadge, Empty, IconButton, Segmented, Spinner, Tip, cx } from '../../components/ui';
import { plural, t } from '../../i18n';
import { fmt, toDate } from '../../lib/format';
import { systemPreview } from '../../lib/recording';
import { noticeText } from '../../services/boards';
import { openTaskOrTab } from '../../services/taskTab';
import { dismissInboxItem, loadMentions, markReadUpTo, readAllInboxTasks } from '../../services/mentions';
import { markPageRead, openWikiLink } from '../../services/wiki';
import { openThread } from '../../services/threads';
import { useBoards } from '../../stores/boards';
import { useInbox } from '../../stores/inbox';
import { inboxBadgeCount, inboxRows, taskUnread, unreadInboxItems, unreadNoticeCount, unreadWikiCount, type InboxRow, type ThreadMarkers } from '../../stores/inboxUnread';
import { idAfter, isVoice, useRooms } from '../../stores/rooms';
import { useSession } from '../../stores/session';
import { useThreads } from '../../stores/threads';
import { useUi } from '../../stores/ui';
import { useMemberName, useWorkspaces } from '../../stores/workspaces';
import { useChatView } from '../chat/chatView';
import { usePreviewText } from '../chat/mentionText';
import { popoverBox } from './menu';

/**
 * Mentions inbox (docs/09 #1, ADR-0141): chat mentions (GET /api/me/mentions, all workspaces) and
 * task notices (GET /api/me/task-notices), merged with the live ones, newest first. Read items
 * stay listed; unread ones carry a dot, «Непрочитанные» lists only those (ADR-0176). The badge
 * counts unread mentions («read» is the room's read marker being at or after the mention,
 * stores/inboxUnread.ts) plus the unread task notices (their own mark, kept live).
 */
export function InboxButton(): ReactNode {
  const ready = useSession((s) => s.ready);
  // History mentions (from before this session) belong in the badge from the start.
  useEffect(() => {
    if (ready && !useInbox.getState().loaded) void loadMentions();
  }, [ready]);
  // The badge count is the button's visible text, so the label carries it
  // (axe label-content-name-mismatch); it changes on inbox events only.
  const total = useInboxTotal();
  return (
    <Popover.Root
      onOpenChange={(open) => {
        if (open) void loadMentions();
      }}
    >
      <Tip label={t('shell.inbox')}>
        <Popover.Trigger asChild>
          <button
            type="button"
            aria-label={total > 0 ? `${t('shell.inbox')}: ${total}` : t('shell.inbox')}
            data-bar-ctl
            className="relative grid size-(--control-h-bar) place-items-center rounded-full text-muted transition-colors duration-[var(--motion-fast)] hover:bg-hover hover:text-fg data-[state=open]:bg-active data-[state=open]:text-fg"
          >
            <Inbox className="size-[18px]" aria-hidden />
            {total > 0 ? <CountBadge count={total} data-testid="inbox-badge" className="absolute -right-1 -top-1" /> : null}
          </button>
        </Popover.Trigger>
      </Tip>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={6} collisionPadding={16} data-inbox-popover aria-label={t('shell.inbox')} className={cx(popoverBox, 'w-[380px] p-0')}>
          <InboxList />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * The thread read markers of the inbox's mentions in replies outside the feed (ADR-0192): re-renders
 * only when one of those markers moves, not on every thread state change.
 */
function useInboxThreadMarkers(items: readonly Message[]): ThreadMarkers {
  const roots = useMemo(() => [...new Set(items.filter((m) => m.threadRootId && !m.threadBroadcast).map((m) => m.threadRootId))], [items]);
  const marks = useThreads(useShallow((s) => roots.map((r) => s.state[r]?.lastReadReplyId ?? '')));
  return useMemo(() => Object.fromEntries(roots.map((r, i) => [r, { lastReadReplyId: marks[i] ?? '' }])), [roots, marks]);
}

/** The badge count: chat mentions plus unread task and wiki notices (they count like mentions, bug #146). */
function useInboxTotal(): number {
  const items = useInbox((s) => s.items);
  const loaded = useInbox((s) => s.loaded);
  const hasMore = useInbox((s) => s.hasMore);
  const notices = useInbox((s) => s.notices);
  const wiki = useInbox((s) => s.wiki);
  const threads = useInboxThreadMarkers(items);
  const chats = useRooms((s) => inboxBadgeCount({ items, loaded, hasMore }, s.readState, s.mentions, s.byId, threads));
  const tasks = useBoards((s) => unreadNoticeCount(notices, s.unread));
  return chats + tasks + unreadWikiCount(wiki);
}

function InboxList(): ReactNode {
  const all = useInbox((s) => s.items);
  const notices = useInbox((s) => s.notices);
  const wikiAll = useInbox((s) => s.wiki);
  const loaded = useInbox((s) => s.loaded);
  const loading = useInbox((s) => s.loading);
  const more = useInbox((s) => s.hasMore || s.noticesHasMore || s.wikiHasMore);
  // Mentions of rooms (and workspaces) this client still knows, task and wiki notices of known
  // workspaces: access may have changed (the server rechecks on every load).
  const mentions = useRooms(
    useShallow((s) =>
      all.filter((m) => {
        const room = s.byId[m.roomId];
        return !!room && !!useWorkspaces.getState().byId[room.workspaceId];
      }),
    ),
  );
  const tasks = useWorkspaces(useShallow((s) => notices.filter((e) => !!s.byId[e.workspaceId])));
  const pages = useWorkspaces(useShallow((s) => wikiAll.filter((e) => !!s.byId[e.workspaceId])));
  const threads = useInboxThreadMarkers(mentions);
  const unread = useRooms(useShallow((s) => unreadInboxItems(mentions, s.readState, undefined, threads)));
  const unreadTasks = useBoards((s) => unreadNoticeCount(tasks, s.unread));
  const unreadOnly = useInbox((s) => s.unreadOnly);
  const allRows = useMemo(() => inboxRows(mentions, tasks, pages), [mentions, tasks, pages]);
  // «Непрочитанные»: a task's row is unread by its notices' marks or the boards' unread set (taskUnread).
  const boardsUnread = useBoards((s) => s.unread);
  const rows = useMemo(() => (unreadOnly ? allRows.filter((r) => rowUnread(r, unread, boardsUnread)) : allRows), [allRows, unreadOnly, unread, boardsUnread]);
  // ✓✓ reads every unread task of mine, closed ones and those not loaded here too, in every
  // workspace (ADR-0176); chat mentions stay as they are (their rooms are read by opening them).
  const readTasks = useCallback((): void => void readAllInboxTasks(), []);
  const setUnreadOnly = useCallback((v: Filter) => useInbox.getState().setUnreadOnly(v === 'unread'), []);
  return (
    <div className="flex max-h-[min(520px,70vh)] flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line pl-3 pr-1.5">
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body font-semibold">
          <AtSign className="size-4 shrink-0 text-muted" aria-hidden />
          <span className="truncate">{t('shell.inbox')}</span>
        </span>
        <Segmented<Filter>
          value={unreadOnly ? 'unread' : 'all'}
          options={[
            { value: 'all', label: t('shell.inboxFilterAll') },
            { value: 'unread', label: t('shell.inboxFilterUnread') },
          ]}
          onChange={setUnreadOnly}
          label={t('shell.inbox')}
          testId="inbox-filter"
        />
        {unreadTasks ? (
          <IconButton label={t('shell.inboxReadTasks')} size="sm" data-inbox-read-all onClick={readTasks}>
            <CheckCheck className="size-4" strokeWidth={1.75} aria-hidden />
          </IconButton>
        ) : null}
      </div>
      {rows.length === 0 ? (
        !loaded && loading ? (
          <div className="grid place-items-center py-8">
            <Spinner />
          </div>
        ) : unreadOnly && allRows.length > 0 ? (
          <Empty>
            <div className="font-semibold text-fg">{t('shell.inboxAllRead')}</div>
            <div className="mt-1 text-caption">{t('shell.inboxAllReadHint')}</div>
          </Empty>
        ) : (
          <Empty>
            <div className="font-semibold text-fg">{t('shell.inboxEmpty')}</div>
            <div className="mt-1 text-caption">{t('shell.inboxHint')}</div>
          </Empty>
        )
      ) : (
        <ul className="min-h-0 flex-1 overflow-y-auto p-1">
          {rows.map((r) => (r.m ? <InboxItem key={r.id} m={r.m} /> : r.group?.length ? <NoticeItem key={r.id} group={r.group} /> : r.pages?.length ? <WikiItem key={r.id} group={r.pages} /> : null))}
          {more ? (
            <li className="flex justify-center py-1">
              <button
                type="button"
                disabled={loading}
                onClick={() => void loadMentions(true)}
                className="rounded-[var(--radius-control)] px-2 py-1 text-caption text-accent-text hover:bg-hover disabled:opacity-40"
              >
                {t('chat.inboxLoadMore')}
              </button>
            </li>
          ) : null}
        </ul>
      )}
    </div>
  );
}

type Filter = 'all' | 'unread';

/** A row of «Непрочитанные»: an unread mention (in `unread`), a task shown as unread, or a wiki page with an unread notice. */
function rowUnread(r: InboxRow, unread: readonly Message[], boardsUnread: Readonly<Record<string, string>>): boolean {
  if (r.m) return unread.includes(r.m);
  if (r.pages) return (r.pages[0] ? r.pages.some((e) => e.unread) : false);
  const e = r.group?.[0];
  return !!e && taskUnread(r.group ?? [], e.taskId, boardsUnread);
}

/** «Не прочитано»: an accent dot before the time (the row's own primitive selector decides). */
function UnreadDot(): ReactNode {
  return <span role="img" aria-label={t('shell.inboxUnread')} className="size-2 shrink-0 self-center rounded-full bg-accent" />;
}

/** The card's own button: room on the right for the ✕ (44 px on the phone). */
const ROW_BTN = 'flex w-full items-start gap-2.5 rounded-[var(--radius-row)] py-2 pl-2 pr-9 text-left hover:bg-hover mobile:pr-12';

const InboxItem = memo(function InboxItem({ m }: { m: Message }): ReactNode {
  const room = useRooms((s) => s.byId[m.roomId]);
  // A mention in a reply outside the feed (ADR-0192): read by its thread's marker too.
  const roomUnread = useRooms((s) => idAfter(m.id, s.readState[m.roomId]));
  const inThread = !!m.threadRootId && !m.threadBroadcast;
  const threadUnread = useThreads((s) => !inThread || idAfter(m.id, s.state[m.threadRootId]?.lastReadReplyId));
  const unread = roomUnread && threadUnread;
  const wsId = room?.workspaceId ?? null;
  const wsName = useWorkspaces((s) => (wsId ? s.byId[wsId]?.ws.name : undefined));
  const author = useMemberName(wsId, m.authorId);
  const avatar = useWorkspaces((s) => s.users[m.authorId]?.avatarFileId);
  // Re-renders on nickname changes of mentioned people only.
  const preview = usePreviewText(wsId, m.content);
  const text = systemPreview(m) || preview || t('chat.attachment');
  const openRoom = useUi((s) => s.openRoom);
  const dismiss = useCallback(() => void dismissInboxItem({ m }), [m]);
  if (!room) return null;
  const Icon = isVoice(room) ? Volume2 : Hash;
  const d = toDate(m.createdAt);
  return (
    <li className="relative">
      <Popover.Close asChild>
        <button
          type="button"
          onClick={() => {
            // A reply outside the feed (ADR-0192): its room and the thread on it (the thread's
            // panel reads it; the room's marker never stops on such a reply).
            if (inThread) {
              openThread(m.roomId, m.threadRootId, m.id);
              return;
            }
            // Opening the message reads it: the marker moves to it.
            markReadUpTo(m.roomId, m.id);
            openRoom(room.workspaceId, room.id);
            useChatView.getState().requestJump(room.id, m.id);
          }}
          className={ROW_BTN}
        >
          <Avatar userId={m.authorId} name={author} fileId={avatar || undefined} size={28} />
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-1.5">
              <span className="min-w-0 truncate text-body font-semibold" title={author}>
                {author}
              </span>
              <span className="ml-auto flex shrink-0 items-center gap-1.5 text-micro text-muted">
                {unread ? <UnreadDot /> : null}
                {fmt.dayLabel(d)}, {fmt.time(d)}
              </span>
            </span>
            <span className="flex min-w-0 items-center gap-1 text-caption text-muted">
              <Icon className="size-3 shrink-0" aria-hidden />
              <span className="truncate" title={`${room.name} · ${wsName ?? ''}`}>
                {room.name} · {wsName}
              </span>
            </span>
            <span className="mt-0.5 line-clamp-2 break-words text-body text-fg">{text}</span>
          </span>
        </button>
      </Popover.Close>
      <DismissButton onClick={dismiss} />
    </li>
  );
});

/** No task in the store yet: what noticeText needs of it (REJECTED's comment and PRIORITY's value are then generic). */
const NO_TASK: Pick<Task, 'approvers' | 'priority'> = { approvers: [], priority: TaskPriority.NONE };

/**
 * A task's row (ADR-0141, ADR-0176): its newest notice — who, the task (key · title · board — the
 * source) and what happened — and «ещё N» for the older ones. Unread while one of its notices is
 * or the task is in «Непрочитанное»; a new notice lifts the row to the top.
 */
const NoticeItem = memo(function NoticeItem({ group }: { group: readonly TaskNoticeEntry[] }): ReactNode {
  const e = group[0] as TaskNoticeEntry;
  const n = e.notice;
  const actorId = n?.actorId ?? '';
  const unread = useBoards((s) => taskUnread(group, e.taskId, s.unread));
  const more = group.length - 1;
  const task = useBoards((s) => s.tasks[e.taskId]);
  const actor = useMemberName(e.workspaceId, actorId);
  const avatar = useWorkspaces((s) => (actorId ? s.users[actorId]?.avatarFileId : undefined));
  const wsName = useWorkspaces((s) => s.byId[e.workspaceId]?.ws.name);
  const text = n ? noticeText(task ?? { ...NO_TASK, workspaceId: e.workspaceId }, n) : '';
  const source = `${e.taskKey} · ${e.taskTitle}`;
  const d = toDate(e.createdAt);
  const dismiss = useCallback(() => void dismissInboxItem({ group }), [group]);
  return (
    <li className="relative">
      <Popover.Close asChild>
        <button
          type="button"
          onClick={(ev) => {
            // Ctrl/⌘-click: a background tab; the preventDefault keeps the popover open (Popover.Close honours it).
            if (openTaskOrTab({ id: e.taskId, workspaceId: e.workspaceId, boardId: e.boardId }, ev)) ev.preventDefault();
          }}
          className={ROW_BTN}
        >
          {actorId ? (
            <Avatar userId={actorId} name={actor} fileId={avatar || undefined} size={28} />
          ) : (
            <span className="grid size-7 shrink-0 place-items-center rounded-full bg-hover text-muted">
              <SquareCheckBig className="size-4" aria-hidden />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-1.5">
              <span className="min-w-0 truncate text-body font-semibold" title={actorId ? actor : t('shell.inboxTasks')}>
                {actorId ? actor : t('shell.inboxTasks')}
              </span>
              <span className="ml-auto flex shrink-0 items-center gap-1.5 text-micro text-muted">
                {unread ? <UnreadDot /> : null}
                {fmt.dayLabel(d)}, {fmt.time(d)}
              </span>
            </span>
            <span className="flex min-w-0 items-center gap-1 text-caption text-muted">
              <SquareCheckBig className="size-3 shrink-0" aria-hidden />
              <span className="min-w-0 truncate" title={`${source} · ${e.boardName ? `${e.boardName} · ` : ''}${wsName ?? ''}`}>
                {source}
              </span>
              {e.boardName ? <span className="max-w-[40%] shrink-0 truncate">· {e.boardName}</span> : null}
            </span>
            <span className="mt-0.5 line-clamp-2 break-words text-body text-fg">{text}</span>
            {more > 0 ? <span className="mt-0.5 block text-caption text-muted">{plural('shell.inboxMore', more)}</span> : null}
          </span>
        </button>
      </Popover.Close>
      <DismissButton onClick={dismiss} />
    </li>
  );
});


/**
 * A wiki page's row (CBF-303): its newest notice — who, the page (its title — the source) and
 * what happened — and «ещё N» for the older ones. Unread while one of its notices is; a new notice
 * lifts the row to the top. The click opens the page (a deleted one shows «Страница недоступна»).
 */
const WikiItem = memo(function WikiItem({ group }: { group: readonly WikiNoticeEntry[] }): ReactNode {
  const e = group[0] as WikiNoticeEntry;
  const actorId = e.actorId ?? '';
  const unread = group.some((x) => x.unread);
  const more = group.length - 1;
  const actor = useMemberName(e.workspaceId, actorId);
  const avatar = useWorkspaces((s) => (actorId ? s.users[actorId]?.avatarFileId : undefined));
  const wsName = useWorkspaces((s) => s.byId[e.workspaceId]?.ws.name);
  const title = e.pageTitle || t('wiki.untitled');
  const text = wikiNoticeText(e, actor);
  const d = toDate(e.createdAt);
  const dismiss = useCallback(() => void dismissInboxItem({ pages: group }), [group]);
  return (
    <li className="relative">
      <Popover.Close asChild>
        <button
          type="button"
          onClick={() => {
            if (e.kind !== WikiNoticeKind.DELETED) markPageRead(e.pageId);
            openWikiLink(e.pageId);
          }}
          className={ROW_BTN}
        >
          {actorId ? (
            <Avatar userId={actorId} name={actor} fileId={avatar || undefined} size={28} />
          ) : (
            <span className="grid size-7 shrink-0 place-items-center rounded-full bg-hover text-muted">
              <FileText className="size-4" aria-hidden />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-1.5">
              <span className="min-w-0 truncate text-body font-semibold" title={actorId ? actor : t('wiki.section')}>
                {actorId ? actor : t('wiki.section')}
              </span>
              <span className="ml-auto flex shrink-0 items-center gap-1.5 text-micro text-muted">
                {unread ? <UnreadDot /> : null}
                {fmt.dayLabel(d)}, {fmt.time(d)}
              </span>
            </span>
            <span className="flex min-w-0 items-center gap-1 text-caption text-muted">
              <FileText className="size-3 shrink-0" aria-hidden />
              <span className="min-w-0 truncate" title={`${title} · ${wsName ?? ''}`}>
                {title}
              </span>
              {wsName ? <span className="max-w-[40%] shrink-0 truncate">· {wsName}</span> : null}
            </span>
            <span className="mt-0.5 line-clamp-2 break-words text-body text-fg">{text}</span>
            {more > 0 ? <span className="mt-0.5 block text-caption text-muted">{plural('shell.inboxMore', more)}</span> : null}
          </span>
        </button>
      </Popover.Close>
      <DismissButton onClick={dismiss} />
    </li>
  );
});

/** The row's body: what happened, with who when the notice has an actor. */
function wikiNoticeText(e: WikiNoticeEntry, actor: string): string {
  const name = e.pageTitle || t('wiki.untitled');
  switch (e.kind) {
    case WikiNoticeKind.DELETED:
      return t('notice.wiki.deleted', { name });
    case WikiNoticeKind.SUBSCRIBED:
      return t('notice.wiki.subscribed', { name });
    default:
      return e.actorId ? t('notice.wiki.edited') : t('notice.wiki.changed', { name });
  }
}
