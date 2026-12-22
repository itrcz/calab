import { PERMISSION_BITS, type Message, type PermissionBits, type Room } from '@calaba/protocol';
import { ArrowLeft, Bell, BellOff, Maximize2, MessagesSquare, Minimize2, MoreHorizontal } from 'lucide-react';
import * as Dropdown from '../../../components/radix/dropdown-menu';
import { menuBox, menuItem } from '../../shell/menu';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { Bar } from '../../../components/Bar';
import { HeaderIcon, PhoneBack, PHONE_TITLE } from '../../../components/PhoneHeader';
import { CloseButton, IconButton, MOD, Spinner, cx } from '../../../components/ui';
import { plural, t } from '../../../i18n';
import { can } from '../../../lib/permissions';
import { hotkeyCaptureActive } from '../../../services/hotkeys';
import { closeThread, isThreadExpandHotkey, loadNewerReplies, loadOlderReplies, loadThread, markThreadRead, setThreadSubscription, toggleThreadExpanded } from '../../../services/threads';
import { useArchiveView } from '../../../stores/archiveView';
import { keyIndex, lastSentId as lastSentOf, messageById, useMessages, type ChatMessage } from '../../../stores/messages';
import { useRooms } from '../../../stores/rooms';
import { useSession } from '../../../stores/session';
import { EMPTY_THREAD_WINDOW, useThreads } from '../../../stores/threads';
import { threadDraftKey, useUi } from '../../../stores/ui';
import { BlockedComposer, useDmBlockedPeer } from '../../dm/BlockedComposer';
import { flashHighlight, isLatestJump, landJump, useChatView, type Jump } from '../chatView';
import { jumpTargetGone } from '../mentionJump';
import { MentionReturn } from '../MentionReturn';
import { toast } from '../../../stores/toasts';
import { useRoomPerms, useStagedFiles } from '../ChatPane';
import type { OutgoingFile } from '../../../services/chat';
import { Composer } from '../Composer';
import { createMetaBuilder, dayKey, type RowMeta } from '../grouping';
import { FALLBACK_META, FeedRow } from '../MessageList';
import { roomLabel } from '../roomLabel';
import { TypingDots, useTypingText } from '../TypingIndicator';
import { useFileDrop } from '../useFileDrop';
import { DeletedRoot } from './DeletedRoot';
import { ThreadScope } from './scope';

/** Virtual index of a window's base, as in the room feed (Virtuoso needs ≥ 0). */
const START_INDEX = 1_000_000_000;
const ROOT_META: RowMeta = { day: true, isNew: false, first: true, last: true };
/** An archived temporary room's history (ADR-0044): read-only, a thread too. */
const READ_ONLY: PermissionBits = PERMISSION_BITS.VIEW_ROOM;

export type ThreadPanelVariant = 'column' | 'floating' | 'page' | 'full';

/**
 * The open thread (ADR-0192 §8, docs/08 «Треды»): the right slot next to the chat — a 380 px column
 * from THREAD_COLUMN_MIN, floating over the chat below that (the search results panel's materials);
 * a pushed screen on the phone; `full` — «Развернуть» (CBF-337): the same panel in the room feed's
 * place under the room header (ChatPane / ArchivedChat render it there, AppShell leaves the right
 * slot empty). Header «Тред · #комната», «Развернуть / Свернуть» (⌘⇧F) and ✕ (full: «← назад к
 * чату» instead), the root, the divider «N ответов», the replies (the room feed's rows, grouping
 * and list), «печатает…», the composer — or nothing to write in an archived room. Rendered only
 * for the thread of the room on screen.
 */
export function ThreadPanel({ workspaceId, variant }: { workspaceId: string; variant: ThreadPanelVariant }): ReactNode {
  const roomId = useUi((s) => s.thread?.roomId ?? '');
  const rootId = useUi((s) => s.thread?.rootId ?? '');
  const live = useRooms((s) => s.byId[roomId]);
  const archived = useArchiveView((s) => (s.room?.id === roomId ? s.room : null));
  const room = live ?? archived ?? undefined;
  if (!roomId || !rootId || !room) return null;
  return <Panel key={rootId} workspaceId={workspaceId} room={room} rootId={rootId} readOnly={!!archived && !live} variant={variant} />;
}

/**
 * The files staged in an open thread's composer (CBF-337): «Развернуть / Свернуть» moves the panel
 * between the right slot and the feed's place — a remount — and the new panel starts from these, as
 * the draft text from drafts. Written on every change (the new panel renders before the old one's
 * cleanup runs), dropped once the thread is no longer open: only the open thread's files stay here.
 */
const stagedByThread = new Map<string, OutgoingFile[]>();

function useKeepStaged(rootId: string, files: OutgoingFile[]): void {
  useEffect(() => {
    if (files.length > 0) stagedByThread.set(rootId, files);
    else stagedByThread.delete(rootId);
  }, [rootId, files]);
  useEffect(
    () => () => {
      if (useUi.getState().thread?.rootId !== rootId) stagedByThread.delete(rootId);
    },
    [rootId],
  );
}

/** Test seam: the files kept for a thread's next panel. */
export const keptStagedFiles = (rootId: string): readonly OutgoingFile[] | undefined => stagedByThread.get(rootId);

function Panel({ workspaceId, room, rootId, readOnly, variant }: { workspaceId: string; room: Room; rootId: string; readOnly: boolean; variant: ThreadPanelVariant }): ReactNode {
  const roomPerms = useRoomPerms(workspaceId, room);
  const perms = readOnly ? READ_ONLY : roomPerms;
  const canAttach = can(perms, 'ATTACH_FILES');
  const { files, setFiles, addFiles } = useStagedFiles(workspaceId, canAttach, () => stagedByThread.get(rootId) ?? []);
  useKeepStaged(rootId, files);
  const [dragging, dropHandlers] = useFileDrop(canAttach, addFiles);
  const blockedPeer = useDmBlockedPeer(room.id);
  const page = variant === 'page';
  const full = variant === 'full';
  const title = roomLabel(room);
  // ⌘⇧F (CBF-337): «Развернуть / Свернуть» while a thread is open on the desktop.
  useEffect(() => {
    if (page) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (!isThreadExpandHotkey(e) || e.defaultPrevented || useUi.getState().dialog || hotkeyCaptureActive()) return;
      e.preventDefault();
      toggleThreadExpanded();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [page]);
  return (
    <aside
      aria-label={t('thread.title')}
      data-testid="thread-panel"
      data-variant={variant}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented || page) return;
        // Esc in the composer first drops its reply / edit (it prevents the default then).
        e.preventDefault();
        closeThread();
      }}
      {...dropHandlers}
      className={
        page
          ? 'mat-content relative flex min-h-0 flex-1 flex-col'
          : full
            ? 'relative flex min-h-0 min-w-0 flex-1 flex-col'
            : variant === 'floating'
            ? cx(
                'mat-popover anim-in absolute bottom-3 right-3 z-[var(--z-popover)] flex w-[380px] max-w-[calc(100%-24px)] flex-col overflow-hidden rounded-[var(--radius-panel)]',
                // An archived room: below its «Комната в архиве» banner too (docs/09 S3 minor), not over it.
                readOnly ? 'top-[96px]' : 'top-[60px]',
              )
            : 'mat-sidebar relative flex w-[380px] shrink-0 flex-col border-l border-line'
      }
    >
      {page ? (
        <Bar className="mobile:gap-2.5">
          <PhoneBack />
          <HeaderIcon icon={MessagesSquare} />
          <span className="flex min-w-0 flex-1 flex-col">
            <h2 className={PHONE_TITLE}>{t('thread.title')}</h2>
            <span className="truncate text-caption text-muted">{title}</span>
          </span>
          {readOnly ? null : <ThreadMenu roomId={room.id} rootId={rootId} />}
        </Bar>
      ) : (
        <div className={cx('flex h-12 shrink-0 items-center gap-1.5 border-b border-line pr-2', full ? 'pl-2' : 'pl-4')}>
          {full ? (
            // The way back to the room (CBF-337): the feed returns in this place; Esc does the same.
            <IconButton label={t('thread.backToChat')} shortcut="Esc" onClick={closeThread} data-testid="thread-back">
              <ArrowLeft className="size-[18px]" aria-hidden />
            </IconButton>
          ) : null}
          <h2 className="shrink-0 text-headline font-semibold">{t('thread.title')}</h2>
          <span className="min-w-0 flex-1 truncate text-body text-muted" data-testid="thread-room">
            {title}
          </span>
          <IconButton label={t(full ? 'thread.collapse' : 'thread.expand')} shortcut={`${MOD}⇧F`} onClick={toggleThreadExpanded} data-testid="thread-expand">
            {full ? <Minimize2 className="size-4" aria-hidden /> : <Maximize2 className="size-4" aria-hidden />}
          </IconButton>
          {readOnly ? null : <ThreadMenu roomId={room.id} rootId={rootId} />}
          {full ? null : <CloseButton label={t('thread.close')} onClick={closeThread} />}
        </div>
      )}
      <ThreadScope.Provider value={rootId}>
        <ThreadFeed workspaceId={workspaceId} room={room} rootId={rootId} perms={perms} />
      </ThreadScope.Provider>
      <ThreadTyping workspaceId={workspaceId} roomId={room.id} rootId={rootId} />
      {readOnly ? null : (
        <div data-testid="thread-composer" className="shrink-0 bg-feed mobile:pb-[var(--composer-safe,0px)]">
          <ThreadScope.Provider value={rootId}>
            {blockedPeer ? (
              <BlockedComposer peerId={blockedPeer} />
            ) : (
              <Composer workspaceId={workspaceId} room={room} perms={perms} files={files} setFiles={setFiles} addFiles={addFiles} thread={{ rootId }} autoFocus={!page} />
            )}
          </ThreadScope.Provider>
        </div>
      )}
      {dragging ? (
        <div className="mat-popover pointer-events-none absolute inset-3 z-[var(--z-popover)] grid place-items-center rounded-[var(--radius-panel)] border-2 border-dashed border-accent">
          <div className="text-headline font-semibold">{t('chat.dropHere')}</div>
        </div>
      ) : null}
    </aside>
  );
}

/**
 * «…» of the thread's header (ADR-0192 §2): «Включить / выключить уведомления об ответах». Whether I
 * follow: the known state, else the root's REST summary. Only a live thread (the menu is not shown
 * before the first reply: nothing to follow yet).
 */
function ThreadMenu({ roomId, rootId }: { roomId: string; rootId: string }): ReactNode {
  const inPanel = useThreads((s) => !!s.byRoot[rootId]?.root?.thread);
  const inFeed = useMessages((s) => !!messageById(s, roomId, rootId)?.thread);
  const summarySubscribed = useThreads((s) => s.byRoot[rootId]?.root?.thread?.subscribed);
  const follows = useThreads((s) => s.state[rootId]?.subscribed ?? summarySubscribed ?? false);
  if (!inPanel && !inFeed) return null;
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <IconButton label={t('thread.menu')} data-testid="thread-menu">
          <MoreHorizontal className="size-[18px]" aria-hidden />
        </IconButton>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content align="end" sideOffset={4} collisionPadding={16} className={menuBox}>
          <Dropdown.Item className={menuItem} onSelect={() => void setThreadSubscription(roomId, rootId, !follows)} data-testid="thread-follow">
            {follows ? <BellOff className="size-4" aria-hidden /> : <Bell className="size-4" aria-hidden />}
            {t(follows ? 'thread.unfollow' : 'thread.follow')}
          </Dropdown.Item>
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** What the rows, header and footer read (Virtuoso `context`: their renderers stay stable). */
interface ThreadContext {
  workspaceId: string;
  roomId: string;
  rootId: string;
  root: Message | null;
  replies: number;
  perms: PermissionBits;
  me: string;
  metas: readonly RowMeta[];
  firstIndex: number;
  highlight: string | null;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  loading: boolean;
  loaded: boolean;
  failed: boolean;
  /** The reply the thread was opened on ('' = none). */
  jumpTo: string;
}

const itemKey = (_i: number, c: ChatMessage): string => c.key;

function threadRow(index: number, c: ChatMessage, x: ThreadContext): ReactNode {
  return (
    <FeedRow
      c={c}
      meta={x.metas[index - x.firstIndex] ?? FALLBACK_META}
      own={c.msg.authorId === x.me}
      workspaceId={x.workspaceId}
      roomId={x.roomId}
      perms={x.perms}
      highlighted={x.highlight === c.key}
    />
  );
}

/** The root (or its placeholder) and the divider «N ответов» above the replies. */
function ThreadHeader({ context: x }: { context: ThreadContext }): ReactNode {
  return (
    <div data-testid="thread-root">
      {x.root ? <RootRow root={x.root} workspaceId={x.workspaceId} roomId={x.roomId} perms={x.perms} me={x.me} highlighted={x.highlight === x.root.id} /> : null}
      {x.hasMoreBefore ? (
        <div className="grid h-12 place-items-center">{x.loading ? <Spinner /> : null}</div>
      ) : x.replies > 0 ? (
        <div className="flex items-center gap-3 px-4 py-2" role="separator" data-testid="thread-divider">
          <span className="shrink-0 text-caption font-medium text-muted">{plural('thread.replies', x.replies)}</span>
          <span className="h-px flex-1 bg-line" aria-hidden />
        </div>
      ) : null}
    </div>
  );
}

const RootRow = memo(function RootRow({ root, workspaceId, roomId, perms, me, highlighted }: { root: Message; workspaceId: string; roomId: string; perms: PermissionBits; me: string; highlighted: boolean }): ReactNode {
  const c = useMemo<ChatMessage>(() => ({ key: root.id, msg: root, status: 'sent' }), [root]);
  if (root.deleted) return <DeletedRoot m={root} workspaceId={workspaceId} day strip={false} highlighted={highlighted} />;
  return <FeedRow c={c} meta={ROOT_META} own={root.authorId === me} workspaceId={workspaceId} roomId={roomId} perms={perms} highlighted={highlighted} />;
});

function LoadFailed({ context: x }: { context: ThreadContext }): ReactNode {
  return (
    <div className="grid place-items-center px-6 py-8">
      <button type="button" className="text-danger-text hover:underline" onClick={() => void loadThread(x.roomId, x.rootId, x.jumpTo)} data-testid="thread-load-failed">
        {t('thread.loadFailed')} · {t('common.retry')}
      </button>
    </div>
  );
}

function ThreadFooter({ context: x }: { context: ThreadContext }): ReactNode {
  // A reply sent before the thread loaded is a row already: no empty state to carry the error.
  if (x.failed && x.metas.length > 0) return <LoadFailed context={x} />;
  return x.hasMoreAfter ? (
    <div className="grid h-12 place-items-center">
      <Spinner />
    </div>
  ) : (
    <div className="h-3" />
  );
}

/**
 * No replies to show. Before the first load: a root without a summary has none — said at once, the
 * load only confirms it; otherwise the replies are on their way.
 */
function ThreadEmpty({ context: x }: { context: ThreadContext }): ReactNode {
  if (x.failed) return <LoadFailed context={x} />;
  if (!x.loaded && (!x.root || x.root.thread || x.jumpTo)) {
    return (
      <div className="grid place-items-center py-8">
        <Spinner />
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center gap-1 px-6 py-8 text-center" data-testid="thread-empty">
      <span className="text-body font-medium text-fg">{t('thread.empty')}</span>
      <span className="text-caption text-muted">{t('thread.emptyHint')}</span>
    </div>
  );
}

const COMPONENTS = { Header: ThreadHeader, Footer: ThreadFooter, EmptyPlaceholder: ThreadEmpty };

/** «Анна печатает…» under the replies: only while the panel is open (ADR-0192 §8). */
function ThreadTyping({ workspaceId, roomId, rootId }: { workspaceId: string; roomId: string; rootId: string }): ReactNode {
  const text = useTypingText(workspaceId, threadDraftKey(roomId, rootId));
  if (!text) return null;
  return (
    <div className="flex h-5 shrink-0 items-center gap-1 bg-feed px-4 text-caption text-muted" data-testid="thread-typing">
      <span className="truncate">{text}</span>
      <TypingDots />
    </div>
  );
}

/** The replies: the room feed's rows and list, the thread's window (stores/threads.ts). */
function ThreadFeed({ workspaceId, room, rootId, perms }: { workspaceId: string; room: Room; rootId: string; perms: PermissionBits }): ReactNode {
  const roomId = room.id;
  const w = useThreads((s) => s.byRoot[rootId] ?? EMPTY_THREAD_WINDOW);
  // Until the thread loads, the root the feed already has shows at once.
  const feedRoot = useMessages((s) => messageById(s, roomId, rootId));
  const root = w.root ?? feedRoot ?? null;
  const me = useSession((s) => s.me?.user?.id ?? '');
  const highlight = useChatView((s) => s.highlight);
  const jump = useChatView((s) => s.jump);
  const jumpTo = useUi((s) => s.thread?.jumpTo ?? '');
  const items = w.items;
  const virtuoso = useRef<VirtuosoHandle>(null);
  const [atBottom, setAtBottom] = useState(true);
  // The first page has taken its place on screen (below): until then nothing is read, followed or paged.
  const [landed, setLanded] = useState(w.loaded);
  const [metaBuilder] = useState(createMetaBuilder);
  const built = useMemo(() => metaBuilder(items, '', me), [metaBuilder, items, me]);
  // The first reply of the root's day needs no second day pill under the divider.
  const firstReplySameDay = !w.hasMoreBefore && !!root && !!items[0] && dayKey(items[0]) === dayKey({ key: root.id, status: 'sent', msg: root });
  const metas = useMemo(() => (firstReplySameDay && built[0]?.day ? [{ ...built[0], day: false }, ...built.slice(1)] : built), [built, firstReplySameDay]);
  const firstIndex = START_INDEX + w.base;
  const lastSent = useMemo(() => lastSentOf(items), [items]);
  const replies = root?.thread?.replyCount ?? items.filter((c) => c.status === 'sent').length;

  // Read: the newest reply on screen while the window is focused (services/threads.ts checks both).
  useEffect(() => {
    if (!landed || !atBottom || !lastSent || w.hasMoreAfter) return;
    const mark = (): void => markThreadRead(roomId, rootId, lastSent);
    mark();
    window.addEventListener('focus', mark);
    return () => window.removeEventListener('focus', mark);
  }, [landed, atBottom, lastSent, w.hasMoreAfter, roomId, rootId]);

  // A reply to show: opened on it (a link, a broadcast reply's «Ответ в треде») or a quote's jump.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // The scroll element, for «К упоминанию» (CBF-322).
  const scroller = useRef<HTMLElement | null>(null);
  const scrollerRef = useCallback((r: HTMLElement | Window | null) => {
    scroller.current = r instanceof HTMLElement ? r : null;
  }, []);
  const scrollerEl = useCallback(() => scroller.current, []);
  // `jump`: a jump request (CBF-322) — only the last one lands, and a reply that is not there
  // (deleted) says so and highlights nothing.
  const scrollTo = useCallback(
    (target: string, jump?: Jump) => {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!alive.current || (jump && !isLatestJump(jump.seq))) return;
          const cur = useThreads.getState().byRoot[rootId];
          const i = target === rootId ? -1 : cur ? (keyIndex(cur.items).get(target) ?? -2) : -2;
          if (i === -2 || (i >= 0 && jumpTargetGone(cur?.items, target))) {
            // Closed by its own «Тред недоступен» (loadThread): no second toast.
            if (jump && useUi.getState().thread?.rootId === rootId) toast.info(t('chat.messageGone'));
            return;
          }
          if (i === -1) virtuoso.current?.scrollToIndex({ index: 0, align: 'start' });
          else virtuoso.current?.scrollToIndex({ index: i, align: 'center', behavior: 'auto' });
          if (jump) landJump(jump);
          else flashHighlight(target);
        }),
      );
    },
    [rootId],
  );
  const shown = useRef('');
  useEffect(() => {
    if (!jumpTo || !w.loaded || shown.current === jumpTo) return;
    shown.current = jumpTo;
    // A jump request for the same reply (a mentions-list click) shows it itself.
    const pending = useChatView.getState().jump;
    if (pending && pending.roomId === threadDraftKey(roomId, rootId) && pending.messageId === jumpTo) return;
    scrollTo(jumpTo);
  }, [jumpTo, w.loaded, scrollTo, roomId, rootId]);
  useEffect(() => {
    // Wait for the panel's own first load (openThread loads around the reply): no second request.
    if (!jump || jump.roomId !== threadDraftKey(roomId, rootId) || !w.loaded) return;
    useChatView.getState().clearJump();
    const target = jump.messageId;
    if (target !== rootId && !keyIndex(useThreads.getState().byRoot[rootId]?.items ?? []).has(target)) {
      void loadThread(roomId, rootId, target).then(() => scrollTo(target, jump));
      return;
    }
    scrollTo(target, jump);
  }, [jump, roomId, rootId, scrollTo, w.loaded]);

  const startReached = useCallback(() => {
    if (landed && w.hasMoreBefore && !w.loading) void loadOlderReplies(rootId);
  }, [landed, rootId, w.hasMoreBefore, w.loading]);
  const endReached = useCallback(() => {
    if (w.hasMoreAfter) void loadNewerReplies(rootId);
  }, [rootId, w.hasMoreAfter]);
  // The first page came under a root already on screen (the list is the same one before and after the
  // load: a menu open on the root stays). It opens at its newest reply, unless the reader has moved
  // or a menu is open: then it stays where it is until the reader touches or scrolls it.
  useEffect(() => {
    if (!w.loaded || landed) return;
    const el = scroller.current;
    const cur = useThreads.getState().byRoot[rootId]?.items ?? [];
    const onTarget = !!jumpTo && keyIndex(cur).has(jumpTo);
    if (el && cur.length > 0 && !onTarget && (el.scrollTop > 0 || el.querySelector('[data-state=open]'))) {
      const land = (): void => setLanded(true);
      el.addEventListener('pointerdown', land, { once: true });
      el.addEventListener('wheel', land, { once: true, passive: true });
      return () => {
        el.removeEventListener('pointerdown', land);
        el.removeEventListener('wheel', land);
      };
    }
    setLanded(true);
    if (cur.length === 0 || onTarget) return undefined;
    // The list was mounted empty under the root (its spinner): the page's rows are not rendered or
    // measured in this commit yet, and a scroll now lands on unknown sizes — the panel stayed at the
    // root (CBF-337 visual run). Again once they are on screen, as scrollTo above does for a jump.
    // Not cancelled by this effect's cleanup: `landed` flips right here and re-runs it.
    const end = (): void => {
      if (alive.current) virtuoso.current?.scrollToIndex({ index: 'LAST', align: 'end' });
    };
    end();
    requestAnimationFrame(() => requestAnimationFrame(end));
    return undefined;
  }, [w.loaded, landed, jumpTo, rootId]);
  // A new reply follows the bottom only when the reader is there (and always for my own send).
  const followOutput = useCallback((bottom: boolean) => (bottom ? 'auto' : false), []);

  const context = useMemo<ThreadContext>(
    () => ({ workspaceId, roomId, rootId, root, replies, perms, me, metas, firstIndex, highlight, hasMoreBefore: w.hasMoreBefore && w.loaded, hasMoreAfter: w.hasMoreAfter, loading: w.loading, loaded: w.loaded, failed: !w.loaded && !!w.error, jumpTo }),
    [workspaceId, roomId, rootId, root, replies, perms, me, metas, firstIndex, highlight, w.hasMoreBefore, w.loaded, w.hasMoreAfter, w.loading, w.error, jumpTo],
  );

  return (
    <div className="relative min-h-0 flex-1 bg-feed">
      <Virtuoso
        ref={virtuoso}
        className={cx('h-full overflow-x-hidden')}
        data={items}
        context={context}
        firstItemIndex={firstIndex}
        initialTopMostItemIndex={items.length > 0 ? { index: 'LAST', align: 'end' } : 0}
        startReached={startReached}
        endReached={endReached}
        // The first page is not a new reply. Only a literal `false` stops Virtuoso's own scroll to the end
        // when the list grows: a function counts as «on» there, whatever it returns.
        followOutput={landed ? followOutput : false}
        atBottomStateChange={setAtBottom}
        atBottomThreshold={48}
        skipAnimationFrameInResizeObserver
        computeItemKey={itemKey}
        components={COMPONENTS}
        itemContent={threadRow}
        scrollerRef={scrollerRef}
      />
      <MentionReturn scope={threadDraftKey(roomId, rootId)} root={scrollerEl} up="absolute inset-x-0 top-3 px-4" down="absolute inset-x-0 bottom-4 px-4" />
    </div>
  );
}
