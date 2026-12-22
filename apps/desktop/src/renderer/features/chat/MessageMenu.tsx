import { RoomType, type FileMeta, type PermissionBits } from '@calaba/protocol';
import * as ContextMenu from '../../components/radix/context-menu';
import { Bell, BellOff, CalendarPlus, CheckCheck, CheckSquare, ChevronDown, Copy, CornerUpLeft, Download, Flag, Forward, Link2, ListPlus, MessagesSquare, Pencil, Pin, PinOff, TextQuote, Trash2 } from 'lucide-react';
import { useCallback, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { TICKS_READ, useReadReceipt } from '../../stores/readReceipts';
import { ReadersList } from './ReadReceipts';
import { confirmAction } from '../../components/Confirm';
import { cx } from '../../components/ui';
import { t } from '../../i18n';
import { can, mayPin } from '../../lib/permissions';
import { firstLink, parseMarkdown } from '../../lib/markdown/parse';
import { deleteMessage, setEmbedsHidden, setPinned, toggleReaction } from '../../services/chat';
import { downloadFile } from '../../services/files';
import { openForward } from '../../services/forward';
import { platform } from '../../platform';
import { useRooms } from '../../stores/rooms';
import { createTaskFromMessage, messageMenuActions, scheduleFromMessage } from '../../services/fromMessage';
import { fromMessageLabels } from '../../lib/fromMessage';
import type { ChatMessage } from '../../stores/messages';
import { toast } from '../../stores/toasts';
import { useUi } from '../../stores/ui';
import { myBotIds } from '../../stores/bots';
import { useSession } from '../../stores/session';
import { useChatView } from './chatView';
import { useChatSelect } from './chatSelect';
import { composerKey, mayStartThread, useThreadScope } from './thread/scope';
import { followsThread, openThread, setThreadSubscription } from '../../services/threads';
import { copyMessageLink } from '../../services/messageLink';
import { QUICK_REACTIONS } from './emoji';
import { canToggleReaction } from './reactionLimit';
import { mayEditMessage } from './editable';
import { openReport } from '../people/ReportDialog';
import { copyMarkdown } from '../../lib/markdown/clipboard';
import { mentionLabel } from './mentionText';
import { useMobile } from '../../lib/mobile';
import { hasTable } from '../../lib/markdown/table';
import { MenuTextPicker } from './MenuTextPicker';
import { clearMenuText } from './menuSelection';
import { requestQuote } from './quoteRequest';
import { takeLink } from './menuLink';

/** macOS menu look (opaque popover, 28 px rows, accent highlight). */
export const menuBox = 'mat-popover anim-in z-[var(--z-modal-popover)] min-w-56 rounded-[var(--radius-card)] p-1';
export const menuItem =
  'flex h-8 cursor-default items-center gap-2 whitespace-nowrap rounded-[6px] px-2.5 text-body text-fg outline-none data-[disabled]:opacity-40 data-[highlighted]:bg-accent-strong data-[highlighted]:text-accent-fg';

/** Text selected inside this message, if any (copy copies the selection first, like Telegram). */
export function selectionWithin(key: string): string {
  const sel = window.getSelection();
  const text = sel?.toString() ?? '';
  if (!text || !sel?.anchorNode) return '';
  const el = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode.parentElement;
  return el?.closest(`[data-message-id="${CSS.escape(key)}"]`) ? text : '';
}

/**
 * The menu never grows over the composer: its bottom boundary is the composer's top edge (plus a
 * gap), so near the bottom it opens upward from the pointer (Radix shifts it inside the boundary).
 */
function menuPadding(): { top: number; right: number; bottom: number; left: number } {
  const composer = document.querySelector('[data-testid="composer"]');
  const top = composer ? composer.getBoundingClientRect().top : window.innerHeight;
  return { top: 8, right: 8, left: 8, bottom: Math.max(8, window.innerHeight - top + 8) };
}

/** «Скачать картинку»: the original, the way every attachment is saved (desktop: ~/Downloads; web: <a download>). */
function downloadImage(f: FileMeta): void {
  void platform.files.download({ fileId: f.id, name: f.name }).then(
    () => toast.success(t('chat.downloaded', { name: f.name })),
    (e: unknown) => toast.fail(e, t('err.ctx.download')),
  );
}

/**
 * Right click / long press on a bubble (docs/09 #38); also «Ещё…» of the hover bar (MessageActions.tsx).
 * `fragment`: the text selected inside this message when the menu opened, as markdown
 * (menuSelection.ts); '' = the whole message. On a phone the card shows the message's text, and a
 * fragment selected there (MenuTextPicker) takes its place (CBF-323).
 */
export function MessageMenu({
  c,
  own,
  roomId,
  workspaceId,
  perms,
  image,
  file,
  fragment = '',
}: {
  c: ChatMessage;
  own: boolean;
  roomId: string;
  workspaceId: string;
  perms: PermissionBits;
  image?: FileMeta;
  /** The file row under the right click: «Скачать» saves it, the same action as the row's button. */
  file?: FileMeta;
  fragment?: string;
}): ReactNode {
  const m = c.msg;
  const canSend = can(perms, 'SEND_MESSAGES');
  const canManage = can(perms, 'MANAGE_MESSAGES');
  // Pinning: MANAGE_MESSAGES, or either participant of a DM (docs/04).
  // A thread's reply is never pinned (ADR-0192: 422); inside a thread there is no pin at all.
  const scope = useThreadScope();
  const room = useRooms.getState().byId[roomId];
  const canPin = !scope && !m.threadRootId && mayPin(perms, room);
  const startThread = !scope && useSession.getState().threadsEnabled && mayStartThread(m, c.status === 'sent', room);
  // ADR-0192 §2: the root of a live thread — «Включить / выключить уведомления об ответах» (read once: the menu renders only open).
  const follow = !scope && !!m.thread && useSession.getState().threadsEnabled ? followsThread(m.id, m.thread.subscribed) : null;
  const canDelete = own || canManage;
  const pinned = !!m.pinnedAt;
  // A hidden link preview can be brought back by whoever may hide it (the menu renders only open).
  const canShowEmbed = m.embedsHidden && (own || canManage) && !!firstLink(parseMarkdown(m.content));

  // Phone (CBF-323): the fragment picked in the card's copy of the text. A tap on an item may clear
  // the selection before the item fires: from a press on an item the pick is kept. This component
  // outlives the card, so every opening starts with nothing picked.
  const mobile = useMobile();
  const showText = mobile && !!m.content.trim() && !hasTable(m.content);
  const [picked, setPicked] = useState('');
  const keep = useRef(false);
  const onPick = useCallback((md: string) => {
    if (md || !keep.current) setPicked(md);
  }, []);
  const onCardOpen = useCallback(() => {
    keep.current = false;
    setPicked('');
  }, []);
  const onCardPress = (e: PointerEvent<HTMLDivElement>): void => {
    keep.current = e.target instanceof Element && !!e.target.closest('[role=menuitem]');
  };
  const part = picked || fragment;
  // «Цитировать»: into the thread of this message (opened), else a reply in this composer with the quote.
  const quote = (): void => {
    clearMenuText();
    if (startThread) {
      openThread(roomId, m.id);
      requestQuote(composerKey(roomId, m.id), part);
      return;
    }
    const key = composerKey(roomId, scope);
    useUi.getState().setReply(key, m.id);
    requestQuote(key, part);
  };

  // The selected fragment (as markdown) or the whole message, as rich and plain text (CBF-324).
  const copy = (): void => {
    copyMarkdown(part || m.content, (v) => mentionLabel(workspaceId, v)).then(
      () => toast.success(t('chat.copied')),
      (e: unknown) => toast.fail(e),
    );
  };
  const remove = async (): Promise<void> => {
    if (await confirmAction(t('chat.deleteTitle'), t('chat.deleteText'), t('common.delete'))) await deleteMessage(roomId, m.id, m.threadRootId);
  };

  return (
    <ContextMenu.Portal>
      <ContextMenu.Content className={menuBox} aria-label={t('chat.menu')} collisionPadding={menuPadding()} onPointerDownCapture={showText ? onCardPress : undefined}>
        <LinkAddressItem />
        {showText ? <MenuTextPicker text={m.content} workspaceId={workspaceId} onOpen={onCardOpen} onPick={onPick} /> : null}
        {own && c.status === 'sent' && !scope && (!m.threadRootId || m.threadBroadcast) ? <ReadByItem roomId={roomId} messageId={m.id} workspaceId={workspaceId} /> : null}
        {canSend ? (
          <>
            {/* Phone card (≤ 360 px): eight 44 px targets edge to edge; the narrowest phones (card < 352 px) drop the last one. */}
            <div className="flex items-center gap-0.5 px-0.5 pb-1 pt-0.5 mobile:-mx-1.5 mobile:justify-between mobile:gap-0 mobile:px-0" role="group" aria-label={t('chat.react')}>
              {QUICK_REACTIONS.map((e, i) => {
                const mine = m.reactions.some((r) => r.emoji === e && r.me);
                // Past the per-user limit (docs/09 #27): dimmed; a pick shows the hint instead.
                const blocked = !canToggleReaction(m.reactions, e);
                return (
                  <ContextMenu.Item
                    key={e}
                    aria-label={e}
                    aria-disabled={blocked || undefined}
                    onSelect={() => {
                      if (!blocked) useChatView.getState().pushRecent(e);
                      void toggleReaction(roomId, m, e);
                    }}
                    className={cx(
                      'grid size-8 cursor-default place-items-center rounded-full text-title outline-none transition-transform mobile:size-11 duration-[var(--motion-fast)] data-[highlighted]:scale-110 data-[highlighted]:bg-hover',
                      mine && 'bg-[color-mix(in_srgb,var(--color-accent)_22%,transparent)]',
                      blocked && 'opacity-40',
                      i === QUICK_REACTIONS.length - 1 && 'mobile:max-[383px]:hidden',
                    )}
                  >
                    {e}
                  </ContextMenu.Item>
                );
              })}
            </div>
            <ContextMenu.Separator className="mx-1 my-1 h-px bg-line" />
            <ContextMenu.Item className={menuItem} onSelect={() => useUi.getState().setReply(composerKey(roomId, scope), m.id)} data-testid="message-reply">
              <CornerUpLeft className="size-4" aria-hidden /> {t('chat.reply')}
            </ContextMenu.Item>
            {startThread ? (
              <ContextMenu.Item className={menuItem} onSelect={() => openThread(roomId, m.id)} data-testid="message-thread">
                <MessagesSquare className="size-4" aria-hidden /> {t('thread.reply')}
              </ContextMenu.Item>
            ) : null}
            {/* Phone: always in its place, off until a part is picked in the card — a row that appears then would move every item under the finger. */}
            {part || showText ? (
              <ContextMenu.Item className={menuItem} disabled={!part} onSelect={quote} data-testid="message-quote">
                <TextQuote className="size-4" aria-hidden /> {t('chat.quote')}
              </ContextMenu.Item>
            ) : null}
          </>
        ) : null}
        {follow !== null ? (
          <ContextMenu.Item className={menuItem} onSelect={() => void setThreadSubscription(roomId, m.id, !follow)} data-testid="message-thread-follow">
            {follow ? <BellOff className="size-4" aria-hidden /> : <Bell className="size-4" aria-hidden />} {t(follow ? 'thread.unfollow' : 'thread.follow')}
          </ContextMenu.Item>
        ) : null}
        {m.content ? (
          <ContextMenu.Item className={menuItem} onSelect={copy}>
            <Copy className="size-4" aria-hidden /> {t('chat.copy')}
          </ContextMenu.Item>
        ) : null}
        {c.status === 'sent' && room && room.type !== RoomType.TASK && useSession.getState().threadsEnabled ? (
          // /m/<room>/<message>; a thread reply through its thread (ADR-0192 §3, services/messageLink.ts).
          // Part of the threads' interface: nothing of it shows before READY.threads_enabled (the plan).
          <ContextMenu.Item className={menuItem} onSelect={() => copyMessageLink(m)} data-testid="message-copy-link">
            <Link2 className="size-4" aria-hidden /> {t('chat.copyLink')}
          </ContextMenu.Item>
        ) : null}
        {image ? (
          <ContextMenu.Item className={menuItem} onSelect={() => downloadImage(image)} data-testid="message-download-image">
            <Download className="size-4" aria-hidden /> {t('chat.downloadImage')}
          </ContextMenu.Item>
        ) : null}
        {file ? (
          <ContextMenu.Item className={menuItem} onSelect={() => downloadFile(file)} data-testid="message-download-file">
            <Download className="size-4" aria-hidden /> {t('chat.download')}
          </ContextMenu.Item>
        ) : null}
        <ContextMenu.Item className={menuItem} onSelect={() => openForward(roomId, m.id)} data-testid="message-forward">
          <Forward className="size-4" aria-hidden /> {t('chat.forward')}
        </ContextMenu.Item>
        {c.status === 'sent' && !scope ? (
          <ContextMenu.Item className={menuItem} onSelect={() => useChatSelect.getState().start(roomId, m.id)} data-testid="message-select">
            <CheckSquare className="size-4" aria-hidden /> {t('chat.select')}
          </ContextMenu.Item>
        ) : null}
        <FromMessageItems c={c} own={own} canPost={canSend} fragment={part} />
        {canPin ? (
          <ContextMenu.Item className={menuItem} onSelect={() => void setPinned(m, !pinned)}>
            {pinned ? <PinOff className="size-4" aria-hidden /> : <Pin className="size-4" aria-hidden />}
            {pinned ? t('chat.unpin') : t('chat.pin')}
          </ContextMenu.Item>
        ) : null}
        {canShowEmbed ? (
          <ContextMenu.Item className={menuItem} onSelect={() => void setEmbedsHidden(m, false)}>
            <Link2 className="size-4" aria-hidden /> {t('chat.embedShow')}
          </ContextMenu.Item>
        ) : null}
        <EditItem c={c} own={own} place={scope ? composerKey(roomId, scope) : null} />
        {!own && m.authorId && !m.system && c.status === 'sent' ? (
          <ContextMenu.Item className={menuItem} onSelect={() => openReport(m.authorId, useRooms.getState().byId[roomId]?.workspaceId ?? '', m.id)} data-testid="message-report">
            <Flag className="size-4" aria-hidden /> {t('report.action')}
          </ContextMenu.Item>
        ) : null}
        {canDelete ? (
          <>
            <ContextMenu.Separator className="mx-1 my-1 h-px bg-line" />
            <ContextMenu.Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void remove()}>
              <Trash2 className="size-4" aria-hidden /> {t('common.delete')}
            </ContextMenu.Item>
          </>
        ) : null}
      </ContextMenu.Content>
    </ContextMenu.Portal>
  );
}

/**
 * «Копировать адрес ссылки» (CBF-319): on top of the menu opened on a link — the link's own address,
 * as written in the message. Mounted only while the menu is open; the link was noted by the press
 * (menuLink.ts), so nothing is stored per feed row.
 */
export function LinkAddressItem(): ReactNode {
  const [href] = useState(takeLink);
  if (!href) return null;
  const copy = (): void => {
    navigator.clipboard.writeText(href).then(
      () => toast.success(t('chat.linkCopied')),
      () => toast.error(t('chat.linkCopyFailed')),
    );
  };
  return (
    <>
      <ContextMenu.Item className={menuItem} onSelect={copy} data-testid="message-copy-link-address">
        <Link2 className="size-4" aria-hidden /> {t('chat.copyLinkAddress')}
      </ContextMenu.Item>
      <ContextMenu.Separator className="mx-1 my-1 h-px bg-line" />
    </>
  );
}

/**
 * «Прочитали» (ADR-0140) on top of my message's menu (right click; long press on the phone) in a
 * chat of several people once someone saw it: the row opens the list in place (the menu stays).
 */
/**
 * «Изменить»: my message or my own bot's (ADR-0162). Mounted only while the menu is open, so the
 * owned bots are read once from the store — no subscription in every feed row.
 */
function EditItem({ c, own, place }: { c: ChatMessage; own: boolean; place: string | null }): ReactNode {
  const me = useSession.getState().me?.user?.id ?? '';
  if (!mayEditMessage(c.msg, own, me, myBotIds())) return null;
  return (
    <ContextMenu.Item className={menuItem} onSelect={() => useUi.getState().setEditing(c.key, place)} data-testid="message-edit">
      <Pencil className="size-4" aria-hidden /> {t('chat.edit')}
    </ContextMenu.Item>
  );
}

function ReadByItem({ roomId, messageId, workspaceId }: { roomId: string; messageId: string; workspaceId: string }): ReactNode {
  const read = useReadReceipt(roomId, messageId) === TICKS_READ;
  const group = useRooms((s) => {
    const type = s.byId[roomId]?.type;
    return type !== RoomType.DM && type !== RoomType.NOTES;
  });
  const [open, setOpen] = useState(false);
  if (!read || !group) return null;
  return (
    <>
      <ContextMenu.Item
        className={menuItem}
        aria-expanded={open}
        data-testid="message-read-by"
        onSelect={(e) => {
          e.preventDefault();
          setOpen((v) => !v);
        }}
      >
        <CheckCheck className="size-4" aria-hidden />
        <span className="flex-1">{t('chat.readBy')}</span>
        <ChevronDown className={cx('size-4 transition-transform duration-[var(--motion-fast)]', open && 'rotate-180')} aria-hidden />
      </ContextMenu.Item>
      {open ? <ReadersList roomId={roomId} messageId={messageId} workspaceId={workspaceId} title={false} /> : null}
      <ContextMenu.Separator className="mx-1 my-1 h-px bg-line" />
    </>
  );
}

/**
 * «Создать задачу» (ADR-0042 §5) and «Назначить встречу» (CBF-312, ADR-0195): the standard forms,
 * prefilled from the message (services/fromMessage.ts). Mounted only while the menu is open: the
 * rules read the stores once here, never in a feed row. `canPost`: the task's card may be posted
 * back into this chat (SEND_MESSAGES; the server checks it again).
 */
function FromMessageItems({ c, own, canPost, fragment }: { c: ChatMessage; own: boolean; canPost: boolean; fragment: string }): ReactNode {
  const m = c.msg;
  const show = messageMenuActions(m, c.status === 'sent', own);
  if (!show.task && !show.meeting) return null;
  // Stage 2: text selected inside the message → the same two forms with only that text.
  const part = fragment || undefined;
  const labels = fromMessageLabels(!!part);
  return (
    <>
      {show.task ? (
        <ContextMenu.Item className={menuItem} onSelect={() => createTaskFromMessage(m, canPost, part)} data-testid="message-create-task" data-fragment={part ? '' : undefined}>
          <ListPlus className="size-4" aria-hidden /> {t(labels.task)}
        </ContextMenu.Item>
      ) : null}
      {show.meeting ? (
        <ContextMenu.Item className={menuItem} onSelect={() => void scheduleFromMessage(m, part)} data-testid="message-schedule" data-fragment={part ? '' : undefined}>
          <CalendarPlus className="size-4" aria-hidden /> {t(labels.meeting)}
        </ContextMenu.Item>
      ) : null}
    </>
  );
}
