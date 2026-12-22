import type { ThreadListItem, ThreadState } from '@calaba/protocol';
import { useInfiniteQuery } from '@tanstack/react-query';
import { MessagesSquare } from 'lucide-react';
import { memo, useCallback, useMemo, type ReactNode } from 'react';
import { Virtuoso } from 'react-virtuoso';
import { Bar } from '../../../components/Bar';
import { HeaderIcon, PhoneBack, PHONE_TITLE } from '../../../components/PhoneHeader';
import { CloseButton, CountBadge, Empty, IconButton, Spinner } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { fetchRoomThreadsPage, roomThreadsKey, threadsCursor } from '../../../services/threads';
import { useArchiveView } from '../../../stores/archiveView';
import { useRooms } from '../../../stores/rooms';
import { useThreads } from '../../../stores/threads';
import { useUi } from '../../../stores/ui';
import { roomLabel } from '../roomLabel';
import { ThreadRow } from './ThreadsList';
import { useThreadsOn } from './scope';

export type RoomThreadsVariant = 'column' | 'floating' | 'page';

const itemKey = (_i: number, it: ThreadListItem): string => it.root?.id ?? '';

/** Unread followed threads of a room among the known states (the header's count; a primitive). */
export function unreadInRoom(state: Readonly<Record<string, ThreadState>>, roomId: string): number {
  let n = 0;
  for (const st of Object.values(state)) if (st.roomId === roomId && st.unread && st.subscribed) n += 1;
  return n;
}

/**
 * «Все треды» of a room (CBF-337, ADR-0192 addendum): every thread of the room I can read — not only
 * those I follow — the latest reply first. The right slot next to the chat (a 380 px column from
 * THREAD_COLUMN_MIN, floating below it — the thread panel's materials), a pushed screen on the
 * phone. A row is the «Треды» row (`ThreadRow inRoom`): the root's author and start, the last reply,
 * its time, the number of replies, my unread mark. A click opens the thread over this list (closing
 * it shows the list again), in the place I chose for threads. Pages of 30 load as the end scrolls
 * into view (virtualized); a reply in the room reads the list again at most once a second while it is
 * on screen (services/dispatch).
 */
export function RoomThreadsPanel({ roomId, variant }: { roomId: string; variant: RoomThreadsVariant }): ReactNode {
  useLocale();
  const live = useRooms((s) => s.byId[roomId]);
  const archived = useArchiveView((s) => (s.room?.id === roomId ? s.room : null));
  const room = live ?? archived ?? undefined;
  const page = variant === 'page';
  const list = useInfiniteQuery({
    queryKey: roomThreadsKey(roomId),
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) => fetchRoomThreadsPage(roomId, pageParam, signal),
    getNextPageParam: (p) => threadsCursor(p) || undefined,
    // As «Треды»: fresh on every open, then kept fresh by events; a hidden window only marks it stale.
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    staleTime: Infinity,
    enabled: !!roomId,
  });
  const items = useMemo(() => list.data?.pages.flatMap((p) => p.items.filter((it) => !!it.root)) ?? [], [list.data]);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = list;
  const endReached = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const close = useCallback(() => useUi.getState().openRoomThreads(null), []);
  const context = useMemo<ListContext>(() => ({ phone: page, paging: isFetchingNextPage }), [page, isFetchingNextPage]);
  if (!room) return null;
  const title = roomLabel(room);
  return (
    <aside
      aria-label={t('roomThreads.title')}
      data-testid="room-threads"
      data-variant={variant}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented || page) return;
        e.preventDefault();
        close();
      }}
      className={
        page
          ? 'mat-content relative flex min-h-0 flex-1 flex-col'
          : variant === 'floating'
            ? 'mat-popover anim-in absolute bottom-3 right-3 top-[60px] z-[var(--z-popover)] flex w-[380px] max-w-[calc(100%-24px)] flex-col overflow-hidden rounded-[var(--radius-panel)]'
            : 'mat-sidebar relative flex w-[380px] shrink-0 flex-col border-l border-line'
      }
    >
      {page ? (
        <Bar className="mobile:gap-2.5">
          <PhoneBack />
          <HeaderIcon icon={MessagesSquare} />
          <span className="flex min-w-0 flex-1 flex-col">
            <h2 className={PHONE_TITLE}>{t('roomThreads.title')}</h2>
            <span className="truncate text-caption text-muted">{title}</span>
          </span>
        </Bar>
      ) : (
        <div className="flex h-12 shrink-0 items-center gap-1.5 border-b border-line pl-4 pr-2">
          <h2 className="shrink-0 text-headline font-semibold">{t('roomThreads.title')}</h2>
          <span className="min-w-0 flex-1 truncate text-body text-muted" data-testid="room-threads-room">
            {title}
          </span>
          <CloseButton label={t('roomThreads.close')} onClick={close} />
        </div>
      )}
      <div className="relative min-h-0 flex-1 bg-feed" data-testid="room-threads-scroll">
        {list.isPending ? (
          <div className="grid place-items-center py-10" data-testid="room-threads-loading">
            <Spinner />
          </div>
        ) : list.isError && items.length === 0 ? (
          <Empty>
            <button type="button" className="text-danger-text hover:underline" onClick={() => void list.refetch()} data-testid="room-threads-load-failed">
              {t('threads.loadFailed')} · {t('common.retry')}
            </button>
          </Empty>
        ) : items.length === 0 ? (
          <div data-testid="room-threads-empty">
            <Empty>
              <div className="font-semibold text-fg">{t('roomThreads.empty')}</div>
              <div className="mx-auto mt-1 max-w-sm text-caption">{t('roomThreads.emptyHint')}</div>
            </Empty>
          </div>
        ) : (
          <Virtuoso
            className="h-full overflow-x-hidden"
            data={items}
            context={context}
            computeItemKey={itemKey}
            itemContent={roomThreadRow}
            endReached={endReached}
            increaseViewportBy={200}
            components={COMPONENTS}
          />
        )}
      </div>
    </aside>
  );
}

/** What the rows and the footer read (Virtuoso `context`: their renderers stay stable). */
interface ListContext {
  phone: boolean;
  /** The next page is on its way. */
  paging: boolean;
}

function roomThreadRow(_i: number, it: ThreadListItem, x: ListContext): ReactNode {
  // The «Треды» list's insets (`p-2 gap-px`; edge to edge on the phone).
  return (
    <div className="px-2 pb-px mobile:p-0">
      <ThreadRow item={it} phone={x.phone} inRoom />
    </div>
  );
}

function ListHeader(): ReactNode {
  return <div className="h-2 mobile:h-0" />;
}

/** The end of the list: a spinner while the next page loads. */
function ListFooter({ context: x }: { context: ListContext }): ReactNode {
  return <div className="grid h-10 place-items-center">{x.paging ? <Spinner /> : null}</div>;
}

const COMPONENTS = { Header: ListHeader, Footer: ListFooter };

/**
 * «Все треды» in the room header (CBF-337): the room's threads list in the right slot; with a
 * count of the followed threads of this room with new replies (from the known states — no request).
 * A leaf with primitive selectors: a reply elsewhere never re-renders the header. Nothing without
 * READY.threads_enabled.
 */
export const RoomThreadsButton = memo(function RoomThreadsButton({ roomId }: { roomId: string }): ReactNode {
  const on = useThreadsOn();
  if (!on) return null;
  return <ThreadsButton roomId={roomId} />;
});

function ThreadsButton({ roomId }: { roomId: string }): ReactNode {
  useLocale();
  const open = useUi((s) => s.roomThreads === roomId);
  const n = useThreads((s) => unreadInRoom(s.state, roomId));
  const label = n > 0 ? `${t('roomThreads.open')}. ${t('roomThreads.followedUnread', { n })}` : t('roomThreads.open');
  return (
    <IconButton label={label} active={open} onClick={() => useUi.getState().openRoomThreads(open ? null : roomId)} className="relative" data-testid="room-threads-button">
      <MessagesSquare className="size-[18px]" aria-hidden />
      {n > 0 ? <CountBadge count={n} tone="accent" ring="var(--color-bg)" className="absolute -right-0.5 -top-0.5" aria-hidden data-testid="room-threads-count" /> : null}
    </IconButton>
  );
}
