import { RoomType, type Message, type ThreadListItem } from '@calaba/protocol';
import { useInfiniteQuery } from '@tanstack/react-query';
import { AtSign, MessagesSquare } from 'lucide-react';
import { memo, useCallback, type ReactNode } from 'react';
import { Avatar } from '../../../components/Avatar';
import { Bar } from '../../../components/Bar';
import { HeaderIcon, NavButton } from '../../../components/PhoneHeader';
import { CountBadge, Empty, Spinner, cx } from '../../../components/ui';
import { plural, t, useLocale } from '../../../i18n';
import { fmt, toDate, useTimeFormat } from '../../../lib/format';
import { useMobile } from '../../../lib/mobile';
import { systemPreview } from '../../../lib/recording';
import { fetchThreadsPage, openThread, threadsCursor, threadsListKey } from '../../../services/threads';
import { HOME } from '../../../stores/dms';
import { useRooms } from '../../../stores/rooms';
import { myUserId } from '../../../stores/session';
import { useThreads } from '../../../stores/threads';
import { useMemberName, useWorkspaces } from '../../../stores/workspaces';
import { usePreviewText } from '../mentionText';
import { roomLabel } from '../roomLabel';

/**
 * «Треды» (ADR-0192 §8, docs/08 «Треды»): the threads I follow in a workspace or in my DMs (`scope`
 * HOME), the latest reply first — in the content slot instead of the chat on the desktop, a pushed
 * screen on the phone. A row: the room, the root's start, the last reply with its author and time,
 * the number of new replies (bold while unread, «@» when I am mentioned). A click opens the room
 * and the thread's panel (the phone: the thread over this screen). Pages by «Показать ещё»; a new
 * reply addressed to me refreshes the list while it is on screen (services/dispatch).
 */
export function ThreadsList({ scope }: { scope: string }): ReactNode {
  useLocale();
  const mobile = useMobile();
  const list = useInfiniteQuery({
    queryKey: threadsListKey(scope),
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) => fetchThreadsPage(scope, pageParam, signal),
    getNextPageParam: (page) => threadsCursor(page) || undefined,
    // Fresh on every mount; afterwards kept fresh by events (services/dispatch): a hidden window only
    // marks it stale, and it is read again when the window is seen (stale = invalidated only).
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    staleTime: Infinity,
  });
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const more = useCallback(() => void list.fetchNextPage(), [list]);
  const wsName = useWorkspaces((s) => (scope === HOME ? '' : (s.byId[scope]?.ws.name ?? '')));
  return (
    <section data-toast-anchor className="mat-content relative flex min-h-0 min-w-0 flex-1 flex-col" aria-label={t('threads.title')} data-testid="threads-list">
      <Bar className="drag sticky top-0 z-[var(--z-sticky)] min-w-0 gap-2 pl-4 pr-2 mobile:gap-2.5">
        {mobile ? <NavButton /> : null}
        {mobile ? <HeaderIcon icon={MessagesSquare} /> : <MessagesSquare className="size-5 shrink-0 text-faint" aria-hidden />}
        <span className="flex min-w-0 flex-1 flex-col">
          <h1 className="min-w-0 truncate text-list font-semibold leading-5">{t('threads.title')}</h1>
          {mobile ? <span className="truncate text-caption leading-4 text-muted">{scope === HOME ? t('mobile.tabDms') : wsName}</span> : null}
        </span>
      </Bar>
      <div className="min-h-0 flex-1 overflow-y-auto bg-feed" data-testid="threads-scroll">
        {list.isPending ? (
          <div className="grid place-items-center py-10" data-testid="threads-loading">
            <Spinner />
          </div>
        ) : list.isError && items.length === 0 ? (
          <Empty>
            <button type="button" className="text-danger-text hover:underline" onClick={() => void list.refetch()} data-testid="threads-load-failed">
              {t('threads.loadFailed')} · {t('common.retry')}
            </button>
          </Empty>
        ) : items.length === 0 ? (
          <div data-testid="threads-empty">
            <Empty>
              <div className="font-semibold text-fg">{t('threads.empty')}</div>
              <div className="mx-auto mt-1 max-w-sm text-caption">{t('threads.emptyHint')}</div>
            </Empty>
          </div>
        ) : (
          <ul className="mx-auto flex w-full max-w-3xl flex-col gap-px p-2 mobile:gap-0 mobile:p-0" data-testid="threads-items">
            {items.map((it) => (it.root ? <ThreadRow key={it.root.id} item={it} phone={mobile} /> : null))}
            {list.hasNextPage ? (
              <li className="flex justify-center py-2">
                <button
                  type="button"
                  disabled={list.isFetchingNextPage}
                  onClick={more}
                  className="rounded-[var(--radius-control)] px-2 py-1 text-caption text-accent-text hover:bg-hover disabled:opacity-40"
                >
                  {t('threads.loadMore')}
                </button>
              </li>
            ) : null}
          </ul>
        )}
      </div>
    </section>
  );
}

/** One followed thread. Its unread / mentioned read the live state (a primitive selector each), the rest the page. */
const ThreadRow = memo(function ThreadRow({ item, phone }: { item: ThreadListItem; phone: boolean }): ReactNode {
  useTimeFormat();
  const root = item.root as Message;
  const last = item.lastReply;
  const rootId = root.id;
  const unread = useThreads((s) => s.state[rootId]?.unread ?? item.state?.unread ?? false);
  const mentioned = useThreads((s) => (s.state[rootId] ?? item.state)?.mentioned ?? false);
  const room = useRooms((s) => s.byId[root.roomId]);
  const dm = room?.type === RoomType.DM;
  const wsId = dm || !room ? null : room.workspaceId;
  const where = room ? roomLabel(room) : '';
  const lastAuthor = useMemberName(wsId, last?.authorId ?? '');
  const rootAuthor = useMemberName(wsId, root.authorId);
  const avatar = useWorkspaces((s) => (last ? s.users[last.authorId]?.avatarFileId : undefined));
  const rootText = usePreviewText(wsId, root.deleted ? '' : root.content);
  const lastText = usePreviewText(wsId, last?.content ?? '');
  const me = myUserId();
  const rootLine = root.deleted ? t('thread.deleted') : `${root.authorId === me ? t('dm.you') : rootAuthor}: ${systemPreview(root) || rootText || t('chat.attachment')}`;
  const lastLine = last ? `${last.authorId === me ? t('dm.you') : lastAuthor}: ${lastText || t('chat.attachment')}` : '';
  const at = last?.createdAt ? fmt.listTime(toDate(last.createdAt)) : '';
  const count = unread ? item.unreadCount : 0;
  return (
    <li>
      <button
        type="button"
        onClick={() => openThread(root.roomId, rootId, '', { inPlace: phone })}
        data-testid="threads-item"
        data-unread={unread || undefined}
        className={cx(
          'flex w-full min-w-0 items-start gap-3 rounded-[var(--radius-card)] px-3 py-2.5 text-left transition-colors duration-[var(--motion-fast)] hover:bg-row-hover',
          'mobile:rounded-none mobile:active:bg-hover',
        )}
      >
        <Avatar userId={last?.authorId ?? root.authorId} name={lastAuthor || rootAuthor} fileId={avatar || undefined} size={phone ? 44 : 36} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 mobile:border-b mobile:border-line mobile:pb-2.5">
          <span className="flex h-5 min-w-0 items-center gap-2">
            <span className={cx('min-w-0 flex-1 truncate text-list leading-5', unread ? 'font-semibold text-fg' : 'font-medium text-fg')} title={where}>
              {where}
            </span>
            {at ? <span className={cx('shrink-0 text-micro tabular-nums', unread ? 'text-fg' : 'text-faint')}>{at}</span> : null}
          </span>
          <span className="truncate text-caption leading-5 text-muted" data-testid="threads-item-root">
            {rootLine}
          </span>
          <span className="flex h-5 min-w-0 items-center gap-2">
            <span className={cx('min-w-0 flex-1 truncate text-body leading-5', unread ? 'text-fg' : 'text-muted')} data-testid="threads-item-last">
              {lastLine}
            </span>
            {unread && mentioned ? (
              <span className="grid size-[18px] shrink-0 place-items-center rounded-full bg-danger-fill text-white mobile:size-5" aria-hidden data-testid="threads-item-mention">
                <AtSign className="size-3" strokeWidth={2.5} />
              </span>
            ) : null}
            {count > 0 ? <CountBadge count={count} tone={mentioned ? 'danger' : 'accent'} aria-hidden /> : null}
          </span>
          <span className="text-caption leading-4 text-faint">{plural('thread.replies', root.thread?.replyCount ?? 0)}</span>
          {/* The badges are pictures: their meaning for a screen reader, inside the name (no aria-label over the text). */}
          {count > 0 || (unread && mentioned) ? (
            <span className="sr-only">{[count > 0 ? plural('threads.newReplies', count) : '', unread && mentioned ? t('threads.mentioned') : ''].filter(Boolean).join(', ')}</span>
          ) : null}
        </span>
      </button>
    </li>
  );
});
