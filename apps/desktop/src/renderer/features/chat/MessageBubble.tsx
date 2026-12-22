import { type FileMeta, type Message, type PermissionBits } from '@calaba/protocol';
import * as ContextMenu from '../../components/radix/context-menu';
import { AlertCircle, Check, Clock3, Download, FileText, MessagesSquare, RotateCw } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type MouseEvent as ReactMouseEvent, type PointerEvent, type ReactNode, type SyntheticEvent } from 'react';
import { Avatar } from '../../components/Avatar';
import { Tip, cx } from '../../components/ui';
import { t, useLocale } from '../../i18n';
import { thumbnailPath } from '../../lib/api/endpoints';
import { THUMB_LARGE, thumbWidthPath, wantsLargeThumb } from '../../lib/thumbs';
import { fmt, toDate, useTimeFormat } from '../../lib/format';
import { Markdown } from '../../lib/markdown/Markdown';
import type { TaskKeyRenderer } from '../../lib/boards/taskKeys';
import { hasTable } from '../../lib/markdown/table';
import { RichBody } from './RichBody';
import { firstLink, isEmojiOnly, parseMarkdown } from '../../lib/markdown/parse';
import { filePreview } from '../../lib/filePreview';
import { officeOpens } from '../disk/office/bridge';
import { isImageAttachment } from '../../lib/imageAttachment';
import { chatGallery, type LightboxImage } from '../../lib/lightbox';
import { AttachmentImg } from '../../components/AttachmentImg';
import { downloadFile, openAttachment } from '../../services/files';
import { can } from '../../lib/permissions';
import { dropFailed, retrySend, setEmbedsHidden, toggleReaction } from '../../services/chat';
import { messageById, useMessages, type ChatMessage, type PendingUpload } from '../../stores/messages';
import { Ticks } from './ReadReceipts';
import { useSession } from '../../stores/session';
import { useDms } from '../../stores/dms';
import { keepsCardWithoutPreview } from '../../lib/ownBoardLink';
import { linkOrigins } from '../../services/links';
import { useUi } from '../../stores/ui';
import { memberName, useFormerInfo, useResolveUnknown, useWorkspaces } from '../../stores/workspaces';
import { roleColorCss, rolesOfMember } from '../../lib/roles';
import { useChatView } from './chatView';
import { selState, useChatSelect } from './chatSelect';
import { composerKey, useThreadScope, useThreadsOn } from './thread/scope';
import { ThreadStrip } from './thread/ThreadStrip';
import { openThread } from '../../services/threads';
import { threadMessageById, useThreads } from '../../stores/threads';
import { ReactionTip } from './ReactionTip';
import { userColorIndex, type RowMeta } from './grouping';
import { LinkPreview } from './LinkPreview';
import { CanvasLinkCard, firstCanvas } from '../canvas/CanvasLinkCard';
import { WikiLinkCard, firstWikiPage } from '../wiki/WikiLinkCard';
import { DiskLinkChip, firstDiskItem } from '../disk/DiskLinkChip';
import { MessageActions, hasMessageActions } from './MessageActions';
import { createHoverIntent, placeActionBar } from './hoverIntent';
import { previewPartsOf, useMentionLabel } from './mentionText';
import { PreviewRuns } from './PreviewRuns';
import { MessageMenu } from './MessageMenu';
import { clearMenuText, MD_ROOT_ATTR, menuFragment, notePress } from './menuSelection';
import { noteLink } from './menuLink';
import { MemberContextMenu } from '../people/MemberContextMenu';
import { openProfile } from '../people/actions';
import { ProfileTarget } from '../../components/ProfileTarget';
import { automationCardOf, autorecordSkippedCardOf, birthdayCardOf, recordingCardOf, roomIconCardOf, systemPreview } from '../../lib/recording';
import { AutomationCardView } from '../boards/AutomationCard';
import { RecordingCardView } from './RecordingCard';
import { BirthdayCardView } from './BirthdayCard';
import { AchievementCardView } from './AchievementCard';
import { RoomIconLine } from './RoomIconLine';
import { ContactSharedLine } from './ContactSharedLine';
import { AutorecordSkippedLine } from './AutorecordSkippedLine';
import { contactSharedCardOf } from '../../lib/contactRequest';
import { achievementCardOf } from '../../lib/achievements';
import { CallLogRow } from '../call/CallBits';
import { callCardOf } from '../../lib/callModel';
import { ForwardLine, forwardSentMs } from './ForwardLine';
import { mediaKind } from '../../lib/chatMedia';
import { AudioAttachment, VIDEO_WIDTH, VideoAttachment } from './MediaPlayer';
import { VoiceAttachment } from './VoiceBubble';
import { isVoice } from '../../lib/voiceNote';
import { useMobile } from '../../lib/mobile';
import { ReplySwipeIcon, useReplySwipe } from './replySwipe';
import { StickerImage } from './stickers/StickerImage';
import { StickerPackDialog } from './stickers/StickerPackDialog';
import { BotBadge, FormerChip, ViaBot } from '../people/MemberBits';
import { MemberBadge } from '../people/MemberBadge';
import { highlightCommand } from '../../lib/botCommands';
import { InlineKeyboardView } from './InlineKeyboard';
import { dragOutAttrs, dragOutHandlers } from './imageDragOut';

/** Widest image inside a bubble (docs/09 #36). */
const IMAGE_MAX = 420;
const IMAGE_MAX_H = 460;
/** A tall photo is at most this share of the screen high (on a phone 460 px is most of it). */
const IMAGE_MAX_VH = 60;
/** A message with a picture is never narrower than this: a thin strip must not squeeze the text (CBF-325). */
const IMAGE_BUBBLE_MIN = 240;

/** Mention chip in a message: my mentions (me, @everyone, @here, a role I hold) on a warm tint, others accent. */
export function MentionChip({ workspaceId, v, own }: { workspaceId: string; v: string; own: boolean }): ReactNode {
  if (v.startsWith('&')) return <RoleMentionChip workspaceId={workspaceId} roleId={v.slice(1)} own={own} />;
  return <UserMentionChip workspaceId={workspaceId} v={v} own={own} />;
}

/**
 * A role mention (ADR-0188): `@<role name>` with a dot of the role's colour (docs/08 «Роли»: the
 * colour is carried by a mark, the text keeps the chip's contrast). Warm when I hold the role; a
 * renamed role reads by its new name, a deleted one as «@удалённая роль» on a neutral fill.
 */
function RoleMentionChip({ workspaceId, roleId, own }: { workspaceId: string; roleId: string; own: boolean }): ReactNode {
  const me = useSession((s) => s.me?.user?.id ?? '');
  const label = useMentionLabel(workspaceId, `&${roleId}`);
  const color = useWorkspaces((s) => s.byId[workspaceId]?.roles.find((r) => r.id === roleId)?.color);
  const held = useWorkspaces((s) => {
    const ws = s.byId[workspaceId];
    const m = ws?.members[me];
    return !!ws && !!m && rolesOfMember(ws.roles, m).some((r) => r.id === roleId);
  });
  const gone = color === undefined;
  const mine = !own && held;
  return (
    <span
      className={cx('rounded-[4px] px-0.5 font-medium', mine ? 'bg-warn/25 text-fg' : gone ? 'bg-[var(--color-fill)] text-muted' : 'bg-accent/15 text-accent-text')}
      data-mention={`&${roleId}`}
    >
      {color ? <span className="mr-0.5 inline-block size-2 rounded-full align-[1px]" style={{ background: roleColorCss(color) }} aria-hidden /> : null}
      {label}
    </span>
  );
}

function UserMentionChip({ workspaceId, v, own }: { workspaceId: string; v: string; own: boolean }): ReactNode {
  const me = useSession((s) => s.me?.user?.id ?? '');
  const label = useMentionLabel(workspaceId, v);
  const special = v === 'everyone' || v === 'here';
  useResolveUnknown(workspaceId, special ? '' : v);
  // A mention of someone who left (ADR-0097 §4): no notification tint, the «бывший» chip after it.
  const former = !!useFormerInfo(workspaceId, v);
  const mine = !own && !former && (v === me || special);
  return (
    <ProfileTarget userId={v} name={label} workspaceId={workspaceId} className="inline text-left align-baseline">
      <span className={cx('rounded-[4px] px-0.5 font-medium', mine ? 'bg-warn/25 text-fg' : former ? 'bg-[var(--color-fill)] text-muted' : 'bg-accent/15 text-accent-text')} data-mention={v}>
        {label}
      </span>
      {former ? <FormerChip workspaceId={workspaceId} userId={v} className="ml-1 align-[1px]" /> : null}
    </ProfileTarget>
  );
}

/** A picture attachment (lib/imageAttachment: by type and name, a server thumbnail is not required). */
export const isImage = (f: FileMeta): boolean => isImageAttachment(f);

export interface RowProps {
  /** No web (OpenGraph) previews for this feed's links: task comments (CBF-238). Our own cards stay. */
  noPreview?: boolean;
  /** Task keys in the text are links (task comments, CBF-311); a stable function per task. */
  taskKeys?: TaskKeyRenderer | undefined;
  c: ChatMessage;
  meta: RowMeta;
  own: boolean;
  workspaceId: string;
  roomId: string;
  perms: PermissionBits;
  highlighted: boolean;
}

/** One feed row: optional date / «new» pills, avatar column (others), the bubble. */
export const MessageRow = memo(function MessageRow({ c, meta, own, workspaceId, roomId, perms, highlighted, noPreview, taskKeys }: RowProps): ReactNode {
  // Memo row: re-render on a language / clock format switch too (ADR-0022, docs/09 #73).
  useLocale();
  useTimeFormat();
  const m = c.msg;
  const author = useWorkspaces((s) => s.users[m.authorId]);
  const name = memberName(workspaceId, m.authorId);
  useResolveUnknown(workspaceId, m.authorId); // an author who left: the profile comes by id (ADR-0097)
  const former = !!useFormerInfo(workspaceId, m.authorId);
  // Phone: a left swipe replies (Telegram iOS) — whoever may reply from the menu.
  const mobile = useMobile();
  // In a thread (ADR-0192) the reply goes to the thread's composer; no selection mode there.
  const scope = useThreadScope();
  const threadsOn = useThreadsOn();
  const reply = useCallback(() => useUi.getState().setReply(composerKey(roomId, scope), m.id), [roomId, scope, m.id]);
  // Selection mode (CBF-199): a primitive per row — 0 off, 1 not picked, 2 picked.
  const sel = useChatSelect(scope ? NO_SELECT : selState(roomId, m.id));
  const { ref: swipeRef, icon: swipeIcon, active: swiping, handlers: swipeHandlers } = useReplySwipe(mobile && sel === 0 && c.status === 'sent' && can(perms, 'SEND_MESSAGES'), reply);
  const sent = c.status === 'sent';
  // In the mode a click / tap anywhere on the row toggles it (Shift: a range); ⌘/Ctrl-click on
  // the message itself (not a link or a button) starts it.
  const onClickCapture = useCallback(
    (e: ReactMouseEvent) => {
      if (!sent) return;
      const st = useChatSelect.getState();
      if (st.roomId === roomId) {
        // A text drag that ends on the row is not a pick.
        const ts = window.getSelection();
        if (ts && !ts.isCollapsed && e.currentTarget.contains(ts.anchorNode)) return;
        e.preventDefault();
        e.stopPropagation();
        st.toggle(roomId, m.id, e.shiftKey);
      } else if ((e.metaKey || e.ctrlKey) && !(e.target instanceof Element && e.target.closest('a, button, input, textarea, [role="button"]'))) {
        e.preventDefault();
        e.stopPropagation();
        st.start(roomId, m.id);
      }
    },
    [sent, roomId, m.id],
  );
  return (
    <div className={rowLane(own, meta.first)} data-message-id={c.key} data-day-start={meta.day ? '1' : undefined}>
      {meta.day ? <DatePill date={toDate(m.createdAt)} /> : null}
      {meta.isNew ? <NewMessagesPill /> : null}
      <div
        ref={swipeRef}
        {...swipeHandlers}
        onClickCapture={onClickCapture}
        data-selected={sel === 2 ? '' : undefined}
        className={cx(
          rowInner(own, highlighted),
          // The mode: the whole row is the target; the hover action bar stays out of the way.
          sel > 0 && sent && 'cursor-pointer select-none [&_[data-testid=message-actions]]:hidden',
          sel === 2 && 'bg-[var(--color-bubble-highlight)] shadow-[0_0_0_4px_var(--color-bubble-highlight)]',
          // the browser never pans the feed sideways: a horizontal move is the reply swipe's
          mobile && 'touch-pan-y',
        )}
      >
        {sel > 0 && sent ? <SelectBox on={sel === 2} own={own} /> : null}
        {!own ? (
          // Phone: under a bubble with inline buttons the avatar stays beside the bubble itself (top),
          // not at the bottom of the buttons where it reads as a stray one.
          <RowAvatar
            workspaceId={workspaceId}
            userId={m.authorId}
            name={name}
            fileId={author?.avatarFileId}
            former={former}
            show={meta.last}
            className={cx(!!m.inlineKeyboard?.rows.length && !m.forward && c.status === 'sent' && 'mobile:self-start')}
          />
        ) : null}
        <Bubble c={c} meta={meta} own={own} name={name} workspaceId={workspaceId} roomId={roomId} perms={perms} noPreview={noPreview} taskKeys={taskKeys} />
        {swiping ? <ReplySwipeIcon icon={swipeIcon} /> : null}
      </div>
      {threadsOn && !scope && sent ? <ThreadLine m={m} own={own} workspaceId={workspaceId} roomId={roomId} /> : null}
      {c.status === 'failed' ? <FailedLine c={c} workspaceId={workspaceId} roomId={roomId} /> : null}
    </div>
  );
});

const NO_SELECT = (): 0 => 0;

/**
 * Under a feed row (ADR-0192 §8): a root's thread strip, or on a reply also sent to the room the
 * link «Ответ в треде» to its thread. Lined up with the bubble (past the avatar column).
 */
function ThreadLine({ m, own, workspaceId, roomId }: { m: Message; own: boolean; workspaceId: string; roomId: string }): ReactNode {
  if (!m.thread && !m.threadRootId) return null;
  return (
    <div className={cx('flex min-w-0', own ? 'justify-end' : 'pl-12')}>
      {m.thread ? (
        <ThreadStrip workspaceId={workspaceId} roomId={roomId} rootId={m.id} thread={m.thread} own={own} />
      ) : (
        <BroadcastLink roomId={roomId} m={m} />
      )}
    </div>
  );
}

/**
 * «Ответ в треде» on a reply also sent to the room. Not for a thread whose root is at or before my
 * «Удалить чат» mark in a DM (a broadcast forced into my feed, ADR-0192 §4 / S6): that thread is 404
 * for me, so there is nowhere to go.
 */
function BroadcastLink({ roomId, m }: { roomId: string; m: Message }): ReactNode {
  const rootCleared = useDms((s) => {
    const mark = s.byRoom[roomId]?.clearedBefore;
    return !!mark && m.threadRootId <= mark;
  });
  if (rootCleared) return null;
  return (
    <button
      type="button"
      data-testid="thread-broadcast-link"
      onClick={() => openThread(roomId, m.threadRootId, m.id)}
      className="mt-0.5 inline-flex items-center gap-1 rounded-[var(--radius-row)] px-1.5 text-caption text-muted hover:text-accent-text focus-visible:text-accent-text"
    >
      <MessagesSquare className="size-3.5" aria-hidden />
      {t('thread.inThread')}
    </button>
  );
}

/** The round check at the row's left edge in the selection mode (the row itself is the click target). */
function SelectBox({ on, own }: { on: boolean; own: boolean }): ReactNode {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      aria-label={t('chat.select.row')}
      data-testid="select-box"
      className={cx(
        'tap-hit grid size-5 shrink-0 cursor-pointer place-items-center self-center rounded-full border-2 transition-colors duration-[var(--motion-fast)] mobile:size-6',
        own && 'mr-auto',
        on ? 'border-accent bg-accent text-accent-fg' : 'border-[var(--color-label-secondary)] text-transparent',
      )}
    >
      <Check className="size-3.5 mobile:size-4" strokeWidth={3.5} aria-hidden />
    </button>
  );
}

/**
 * The pieces of a feed row shared with comment rows (CommentRow.tsx: canvas and meeting comments
 * look like the chat, owner 23.10). One place for the lane, the avatar column, the bubble box and
 * its corners, the author line and the time — no parallel copy of the styles.
 */
export const rowLane = (own: boolean, first: boolean, tight = false): string =>
  // overflow-x-clip: nothing in a row widens the feed (no horizontal scroll, docs/09 #74); clip,
  // not hidden, so the action bar over a bubble's top edge still shows above the row.
  // `tight`: a narrow column (comments): half the side padding, room for the tail kept.
  cx('overflow-x-clip', tight ? 'pl-2' : 'pl-4', own ? (tight ? 'pr-4' : 'pr-6') : tight ? 'pr-2' : 'pr-4', first ? 'pt-2' : 'pt-0.5');

export const rowInner = (own: boolean, highlighted: boolean): string =>
  cx(
    'relative flex items-end gap-3 rounded-[var(--radius-card)] transition-[background-color,box-shadow] duration-[var(--motion-fast)]',
    // Telegram tints the message whose menu is open (Radix marks the trigger data-state=open). On a
    // phone the menu card that shows the message's own text (data-menu-lift) says which one it is.
    'has-[>[data-state=open]]:bg-[var(--color-bubble-highlight)] has-[>[data-state=open]]:shadow-[0_0_0_4px_var(--color-bubble-highlight)]',
    'mobile:has-[>[data-menu-lift][data-state=open]]:bg-transparent mobile:has-[>[data-menu-lift][data-state=open]]:shadow-none',
    own ? 'justify-end' : 'justify-start',
    highlighted && 'row-highlight',
  );

/** The bubble's hover / menu box (the context-menu trigger). */
export const bubbleBox = (own: boolean, wide = false): string =>
  cx('relative min-w-0 rounded-[var(--radius-bubble)]', wide ? 'max-w-[85%]' : 'max-w-[min(70%,640px)] mobile:max-w-[85%]', own ? 'bubble-out' : 'bubble-in');

/** The bubble's shape (background, shadow); the corners come from bubbleRadius. */
export const BUBBLE_SHAPE = 'relative max-w-full bg-[var(--bubble-bg)] shadow-[var(--shadow-bubble)]';

/** The text block of a bubble. */
export const BUBBLE_TEXT = 'selectable whitespace-pre-wrap break-words px-3 pb-1.5 text-list leading-5 [overflow-wrap:anywhere]';

/** Corner radii: large outside, small where bubbles of one group touch, none under the tail. */
export function bubbleRadius(own: boolean, first: boolean, last: boolean, tail: boolean): CSSProperties {
  const r = 'var(--radius-bubble)';
  const ri = 'var(--radius-bubble-inner)';
  const radius: CSSProperties = own
    ? { borderRadius: `${r} ${first ? r : ri} ${tail ? '0' : ri} ${r}` }
    : { borderRadius: `${first ? r : ri} ${r} ${r} ${tail ? '0' : ri}` };
  if (last && !tail) Object.assign(radius, own ? { borderBottomRightRadius: r } : { borderBottomLeftRadius: r });
  return radius;
}

/** The avatar column of someone else's row: the avatar on the last bubble of a group. */
export function RowAvatar({ workspaceId, userId, name, fileId, former, show, className }: { workspaceId: string; userId: string; name: string; fileId: string | undefined; former: boolean; show: boolean; className?: string | undefined }): ReactNode {
  return (
    <div className={cx('w-9 shrink-0 self-end', className)}>
      {show ? (
        <AuthorTarget workspaceId={workspaceId} userId={userId} name={name} className="rounded-full">
          <Avatar userId={userId} name={name} fileId={fileId || undefined} size={36} former={former} />
        </AuthorTarget>
      ) : null}
    </div>
  );
}

/** The author line on the first bubble of someone else's group: coloured name, badges, «через бота». */
export function AuthorLine({ workspaceId, userId, name, bot, via, mcp = false }: { workspaceId: string; userId: string; name: string; bot: boolean; via?: string | undefined; mcp?: boolean }): ReactNode {
  return (
    <div className="truncate px-3 pt-1.5 text-body font-semibold leading-[18px]" style={{ color: `var(--name-${userColorIndex(userId) + 1})` }} title={name}>
      <AuthorTarget workspaceId={workspaceId} userId={userId} name={name} className="max-w-full truncate hover:underline">
        {name}
      </AuthorTarget>
      <MemberBadge workspaceId={workspaceId} userId={userId} className="ml-1.5 inline-block align-[-3px]" />
      <FormerChip workspaceId={workspaceId} userId={userId} className="ml-1.5 align-[1px]" />
      {bot ? <BotBadge className="ml-1.5 align-[1px]" /> : null}
      {via || mcp ? <ViaBot botId={via} mcp={mcp} className="ml-1.5 text-caption text-[color:var(--bubble-meta)]" /> : null}
    </div>
  );
}

/** «изм.» + the time (the full date in the tip): the bubble's meta line; `children` adds status icons. */
export function TimeMeta({ at, edited, children }: { at: Date; edited: boolean; children?: ReactNode }): ReactNode {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap text-caption leading-none text-[color:var(--bubble-meta)]">
      {edited ? <span>{t('chat.editedShort')}</span> : null}
      <Tip label={fmt.full(at)}>
        <span>{fmt.time(at)}</span>
      </Tip>
      {children}
    </span>
  );
}

/**
 * A system message (Message.kind SYSTEM, ADR-0025): no bubble or avatar — the date / «new» pills
 * and the event's card across the feed (docs/09 #47). A payload this client does not know shows nothing.
 */
export const SystemRow = memo(function SystemRow({ c, meta, workspaceId, perms, highlighted }: Pick<RowProps, 'c' | 'meta' | 'workspaceId' | 'perms' | 'highlighted'>): ReactNode {
  useLocale();
  useTimeFormat();
  const card = recordingCardOf(c.msg);
  const bday = birthdayCardOf(c.msg);
  const ach = achievementCardOf(c.msg);
  // A DM call log line (ADR-0034): one line like Telegram, on the caller's side.
  const call = callCardOf(c.msg);
  // A board automation's message (ADR-0060): a room (notify_room) or the task's comments.
  const auto = automationCardOf(c.msg);
  // The room picture changed (ADR-0092): a centred service line with the new picture.
  const icon = roomIconCardOf(c.msg);
  // A contact shared with a bot (ADR-0100): a centred service line in the DM.
  const contact = contactSharedCardOf(c.msg);
  // The autorecord found no free slot (ADR-0181 §2): a centred service line in the room.
  const skipped = autorecordSkippedCardOf(c.msg);
  return (
    <div className={cx('px-4', meta.day || meta.isNew || card || bday || ach || call || auto || icon || contact || skipped ? 'pt-2' : '')} data-message-id={c.key} data-day-start={meta.day ? '1' : undefined}>
      {meta.day ? <DatePill date={toDate(c.msg.createdAt)} /> : null}
      {meta.isNew ? <NewMessagesPill /> : null}
      {card ? (
        <div className={cx('flex flex-col gap-1 rounded-[var(--radius-card)]', highlighted && 'row-highlight')}>
          {c.msg.forward ? (
            <ForwardLine authorId={c.msg.forward.authorId} forwardedAtMs={forwardSentMs(c.msg.createdAt)} sentAtMs={forwardSentMs(c.msg.forward.sentAt)} workspaceId={workspaceId} className="px-1 text-muted" />
          ) : null}
          <RecordingCardView c={c} card={card} workspaceId={workspaceId} perms={perms} />
        </div>
      ) : bday ? (
        <div className={cx('flex rounded-[var(--radius-card)]', highlighted && 'row-highlight')}>
          <BirthdayCardView authorId={c.msg.authorId} card={bday} workspaceId={workspaceId} />
        </div>
      ) : ach ? (
        <div className={cx('flex rounded-[var(--radius-card)]', highlighted && 'row-highlight')}>
          <AchievementCardView authorId={c.msg.authorId} card={ach} workspaceId={workspaceId} roomId={c.msg.roomId} messageId={c.msg.id} createdAt={c.msg.createdAt} />
        </div>
      ) : call ? (
        <div className={cx('rounded-[var(--radius-card)]', highlighted && 'row-highlight')}>
          <CallLogRow card={call} at={c.msg.createdAt} />
        </div>
      ) : auto ? (
        <div className={cx('flex rounded-[var(--radius-card)]', highlighted && 'row-highlight')}>
          <AutomationCardView card={auto} workspaceId={workspaceId} roomId={c.msg.roomId} />
        </div>
      ) : icon ? (
        <div className={cx('rounded-[var(--radius-card)]', highlighted && 'row-highlight')}>
          <RoomIconLine card={icon} authorId={c.msg.authorId} workspaceId={workspaceId} />
        </div>
      ) : contact ? (
        <div className={cx('rounded-[var(--radius-card)]', highlighted && 'row-highlight')}>
          <ContactSharedLine card={contact} authorId={c.msg.authorId} workspaceId={workspaceId} />
        </div>
      ) : skipped ? (
        <div className={cx('rounded-[var(--radius-card)]', highlighted && 'row-highlight')}>
          <AutorecordSkippedLine />
        </div>
      ) : (
        <div className="h-px" aria-hidden />
      )}
    </div>
  );
});

/**
 * The author's avatar / name in the feed (docs/09 #20): click → the profile, right click → the
 * member menu (not the message menu around it). In a workspace only (a DM peer has no member
 * menu); out of the Tab order — the feed's keyboard path is the message itself.
 */
export function AuthorTarget({ workspaceId, userId, name, className, children }: { workspaceId: string; userId: string; name: string; className?: string; children: ReactNode }): ReactNode {
  // A DM has no workspace and no member menu: the profile still opens (a shared workspace's card).
  if (!workspaceId) return <ProfileTarget userId={userId} name={name} className={className}>{children}</ProfileTarget>;
  return (
    <MemberContextMenu workspaceId={workspaceId} userId={userId}>
      <button
        type="button"
        tabIndex={-1}
        aria-label={t('people.openProfile', { name })}
        data-inline-target
        className={cx('inline-block cursor-pointer align-bottom', className)}
        onClick={(e) => {
          e.stopPropagation();
          openProfile(workspaceId, userId);
        }}
        onContextMenu={(e) => e.stopPropagation()}
      >
        {children}
      </button>
    </MemberContextMenu>
  );
}

/** Date / «new» pills: 24 px, 12/500, the opaque popover colour with a 0.5 px hairline (UX review). */
const pill = 'mat-glass inline-flex h-6 items-center rounded-full px-2.5 text-caption font-medium';

export function DatePill({ date, floating }: { date: Date; floating?: boolean }): ReactNode {
  if (floating) {
    return (
      <span className={cx(pill, 'text-fg')} aria-hidden data-testid="sticky-date">
        {fmt.dayLabel(date)}
      </span>
    );
  }
  return (
    <div className="flex justify-center py-2" role="separator" aria-label={fmt.dayLabel(date)}>
      <span className={cx(pill, 'text-fg')}>{fmt.dayLabel(date)}</span>
    </div>
  );
}

/** «Новые сообщения» (Telegram): accent text on the pill, hairlines to both sides. */
function NewMessagesPill(): ReactNode {
  const line = 'h-px flex-1 bg-[color-mix(in_srgb,var(--color-accent)_40%,transparent)]';
  return (
    <div className="flex items-center gap-3 py-2" role="separator" aria-label={t('chat.newPill')}>
      <span className={line} aria-hidden />
      <span className={cx(pill, 'text-accent-text')}>{t('chat.newPill')}</span>
      <span className={line} aria-hidden />
    </div>
  );
}

function Bubble({
  c,
  meta,
  own,
  name,
  workspaceId,
  roomId,
  perms,
  noPreview,
  taskKeys,
}: {
  noPreview?: boolean | undefined;
  taskKeys?: TaskKeyRenderer | undefined;
  c: ChatMessage;
  meta: RowMeta;
  own: boolean;
  name: string;
  workspaceId: string;
  roomId: string;
  perms: PermissionBits;
}): ReactNode {
  const m = c.msg;
  const mention = useCallback((v: string, key: string) => <MentionChip key={key} workspaceId={workspaceId} v={v} own={own} />, [workspaceId, own]);
  const nodes = useMemo(() => parseMarkdown(m.content), [m.content]);
  // A leading bot command (ADR-0031) reads as inline code; the message stays ordinary text.
  const shown = useMemo(() => highlightCommand(m.content), [m.content]);
  const tabled = useMemo(() => hasTable(m.content), [m.content]);
  const authorBot = useWorkspaces((s) => s.users[m.authorId]?.isBot ?? false);
  // In-room search: 0 = not a hit, 1 = hit, 2 = the current hit (primitive → no extra renders).
  const hit = useChatView((s) => (s.searchHits?.roomId === roomId && s.searchHits.ids.has(m.id) ? (s.searchHits.current === m.id ? 2 : 1) : 0));
  const words = useChatView((s) => s.searchHits?.words);
  const highlight = useMemo(() => (hit && words?.length ? { words, current: hit === 2 } : undefined), [hit, words]);
  // Hidden previews (Message.embeds_hidden) are not rendered at all, for everyone.
  const firstUrl = useMemo(() => (m.embedsHidden ? null : firstLink(nodes)), [nodes, m.embedsHidden]);
  // A wiki page link of this server (owner 14.10): the page card in place of the web preview.
  const wikiPage = useMemo(() => (firstUrl ? firstWikiPage(nodes) : null), [firstUrl, nodes]);
  // A canvas link of this server (owner 23.10): the same card, a canvas tile.
  const canvasItem = useMemo(() => (firstUrl && !wikiPage ? firstCanvas(nodes) : null), [firstUrl, wikiPage, nodes]);
  // A Disk file link of this server (CBF-20): the compact chip in place of the web preview.
  const diskItem = useMemo(() => (firstUrl && !wikiPage && !canvasItem ? firstDiskItem(nodes) : null), [firstUrl, wikiPage, canvasItem, nodes]);
  // Task comments (CBF-238): a web link stays a plain link, no card and no unfurl request.
  const link = firstUrl && noPreview && !keepsCardWithoutPreview(!!(wikiPage || canvasItem || diskItem), firstUrl, linkOrigins()) ? null : firstUrl;
  const canHideEmbed = c.status === 'sent' && (own || can(perms, 'MANAGE_MESSAGES'));
  const bar = useActionBar(hasMessageActions(c));
  const images = m.attachments.filter(isImage);
  const files = m.attachments.filter((f) => !isImage(f));
  // «Скачать картинку» in the menu: the image under the right click / long press (its press marks
  // it — a ref, no render), else the message's only image; read once when the menu opens.
  const pressedImage = useRef<string | null>(null);
  const markPressedImage = useCallback((e: SyntheticEvent) => {
    const el = e.target instanceof Element ? e.target.closest('[data-drag-file],[data-menu-file]') : null;
    pressedImage.current = el?.getAttribute('data-drag-file') ?? el?.getAttribute('data-menu-file') ?? null;
  }, []);
  const [menuImageId, setMenuImageId] = useState<string | null>(null);
  // «…из фрагмента» (CBF-312 stage 2): the selection inside this message, read once as the menu
  // opens (menuSelection.ts) — the press remembers it before a right click can change it.
  const bubbleRef = useRef<HTMLDivElement>(null);
  const [fragment, setFragment] = useState('');
  const onPress = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      markPressedImage(e);
      noteLink(e);
      notePress(e);
    },
    [markPressedImage],
  );
  // The keyboard's menu key opens the menu without a press: the target is the focused bubble.
  const onContextMenuCapture = useCallback(
    (e: SyntheticEvent) => {
      markPressedImage(e);
      noteLink(e);
    },
    [markPressedImage],
  );
  const setBarMenu = bar.setMenu;
  const content = m.content;
  const onMenuOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        setMenuImageId(pressedImage.current);
        setFragment(bubbleRef.current ? menuFragment(bubbleRef.current, content) : '');
      } else clearMenuText();
      setBarMenu(open);
    },
    [setBarMenu, content],
  );
  const menuImage = images.find((f) => f.id === menuImageId) ?? (images.length === 1 ? images[0] : undefined);
  // A right click on a file row (FileRow marks itself `data-menu-file`): «Скачать» saves that file.
  const menuFile = menuImageId ? files.find((f) => f.id === menuImageId) : undefined;
  // Videos are full-bleed boxes like images; audio players and other files are rows (docs/08 «Медиа в чате»).
  const videos = files.filter((f) => !isVoice(f) && mediaKind(f) === 'video');
  const rows = files.filter((f) => isVoice(f) || mediaKind(f) !== 'video');
  const uploads = c.uploads && c.status !== 'sent' ? c.uploads : [];
  const hasText = !!m.content.trim();
  // A sticker message (ADR-0030): the sticker alone, no bubble; one whose sticker is gone
  // (its workspace was deleted) keeps an empty body — a placeholder stands in.
  const stickerMsg = m.sticker ?? null;
  const stickerGone = !stickerMsg && !hasText && !m.attachments.length && !uploads.length;
  // A forwarded copy (ADR-0033) keeps its bubble: the «Переслано от» line needs one.
  const fwd = m.forward;
  const sticker = hasText && !fwd && !images.length && !files.length && !uploads.length && !m.replyToId && !m.reactions.length && isEmojiOnly(m.content);
  // ADR-0106: a message the author's bot wrote on their behalf keeps its header in my own
  // bubbles too, as «через бота X» alone; so does one written through MCP (ADR-0156).
  const via = m.viaBotId;
  const mcp = m.via === 'mcp';
  const showName = (!own || !!via || mcp) && meta.first && !sticker;
  const imageOnly = images.length > 0 && !hasText && !files.length && !m.replyToId && !showName && !fwd && !m.reactions.length;
  // A lone voice message carries the time in its own last line (Telegram).
  const voiceOnly = rows.length === 1 && !!rows[0] && isVoice(rows[0]) && c.status === 'sent' && !hasText && !images.length && !videos.length && !m.reactions.length;
  const width = images.length ? imageBoxWidth(images) : videos.length ? VIDEO_WIDTH : undefined;

  const metaNode = <MetaInfo c={c} own={own} workspaceId={workspaceId} />;
  // The invisible copy that reserves the time's room on the last line: no interactive ticks.
  const metaSpacer = <MetaInfo c={c} own={own} workspaceId={workspaceId} spacer />;
  const tail = meta.last && !sticker;

  const radius = bubbleRadius(own, meta.first, meta.last, tail);

  // A sticker message (Telegram Desktop): the picture alone, no bubble; the time + status and the
  // reactions ride dark pills over its bottom-right corner, like on a lone image.
  const body = stickerMsg || stickerGone ? (
    <div className={cx('flex flex-col gap-1 py-1', own ? 'items-end' : 'items-start')} data-testid="sticker-message">
      {fwd ? <ForwardLine authorId={fwd.authorId} forwardedAtMs={forwardSentMs(m.createdAt)} sentAtMs={forwardSentMs(fwd.sentAt)} workspaceId={workspaceId} className="max-w-[256px] text-muted" /> : null}
      {m.replyToId ? (
        <div className="max-w-[260px] overflow-hidden rounded-[var(--radius-bubble)] bg-[var(--bubble-bg)] pb-1.5 shadow-[var(--shadow-bubble)]">
          <ReplyQuote roomId={roomId} workspaceId={workspaceId} replyToId={m.replyToId} padTop />
        </div>
      ) : null}
      <div className="relative">
        {stickerMsg ? (
          <StickerTarget sticker={stickerMsg} />
        ) : (
          <span className="grid size-[256px] place-items-center rounded-[var(--radius-card)] border border-dashed border-line text-caption text-muted mobile:size-[200px]">{t('stk.unavailable')}</span>
        )}
        <div className="pointer-events-none absolute bottom-1.5 right-1.5 flex max-w-[calc(100%-12px)] flex-wrap items-center justify-end gap-1">
          {m.reactions.map((re) => (
            <ReactionChip key={re.emoji} roomId={roomId} workspaceId={workspaceId} m={m} emoji={re.emoji} count={re.count} me={re.me} canReact={c.status === 'sent'} onMedia />
          ))}
          <span className="rounded-full bg-[rgb(0_0_0/50%)] px-1.5 py-1 [--bubble-meta:var(--color-on-accent)]" data-testid="sticker-meta">
            {metaNode}
          </span>
        </div>
      </div>
    </div>
  ) : sticker ? (
    <div className="flex flex-col items-end gap-1">
      <span className="text-[44px] leading-none">{m.content.trim()}</span>
      <span className="rounded-full bg-[var(--bubble-bg)] px-2 py-0.5 shadow-[var(--shadow-bubble)]">{metaNode}</span>
    </div>
  ) : (
    // data-focus-shape: keyboard focus draws the ring on this shape (body + tail), app/styles.css.
    <div
      // max-w-full: a media box's fixed width never outgrows the bubble (a phone's 85 % lane, owner 14.10).
      className={BUBBLE_SHAPE}
      style={{ ...radius, ...(width ? { width } : {}) }}
      data-focus-shape
    >
      {tail ? <Tail own={own} /> : null}
      <div className="overflow-hidden" style={radius}>
        {showName && own ? (
          <div className="truncate px-3 pt-1.5 text-caption leading-[18px] text-[color:var(--bubble-meta)]">
            <ViaBot botId={via} mcp={mcp} bare />
          </div>
        ) : showName ? (
          <AuthorLine workspaceId={workspaceId} userId={m.authorId} name={name} bot={authorBot} via={via} mcp={mcp} />
        ) : null}
        {fwd ? (
          <ForwardLine
            authorId={fwd.authorId}
            forwardedAtMs={forwardSentMs(m.createdAt)}
            sentAtMs={forwardSentMs(fwd.sentAt)}
            workspaceId={workspaceId}
            className={cx('px-3 text-[color:var(--bubble-meta)]', showName ? 'pt-0.5' : 'pt-1.5')}
          />
        ) : null}
        {m.replyToId ? <ReplyQuote roomId={roomId} workspaceId={workspaceId} replyToId={m.replyToId} padTop={!showName} /> : null}
        {images.length ? (
          <ImageGrid files={images} roomId={roomId} padTop={showName || !!m.replyToId || !!fwd} overlay={imageOnly ? metaNode : null} />
        ) : null}
        {videos.length ? (
          <div className={cx('flex flex-col gap-0.5', (showName || !!m.replyToId || !!fwd || images.length > 0) && 'pt-1.5')}>
            {videos.map((f) => (
              <VideoAttachment key={f.id} f={f} />
            ))}
          </div>
        ) : null}
        {uploads.length ? <Uploads uploads={uploads} /> : null}
        {hasText ? (
          <div className={cx(BUBBLE_TEXT, fwd ? 'pt-0.5' : 'pt-1.5')} {...(tabled ? {} : MD_ROOT_ATTR)}>
            {tabled ? <RichBody workspaceId={workspaceId} text={m.content} /> : <Markdown text={shown} mention={mention} highlight={highlight} taskKeys={taskKeys} />}
            {!link && !files.length && !m.reactions.length ? (
              // Reserve room for the time on the last line (it is drawn absolutely, Telegram-style).
              <span className="invisible ml-2 inline-flex select-none" aria-hidden>
                {metaSpacer}
              </span>
            ) : null}
          </div>
        ) : null}
        {link && hasText ? (
          <div className="px-3 pb-1">
            {wikiPage ? <WikiLinkCard pageId={wikiPage} /> : canvasItem ? <CanvasLinkCard itemId={canvasItem} /> : diskItem ? <DiskLinkChip itemId={diskItem} workspaceId={workspaceId} sharedBy={m.authorId} /> : <LinkPreview url={link} cardsOnly={noPreview} onHide={canHideEmbed ? () => void setEmbedsHidden(m, true) : undefined} />}
          </div>
        ) : null}
        {rows.length ? (
          <div className={cx('flex flex-col gap-1 px-3 pb-1', hasText || showName || m.replyToId || fwd ? 'pt-0.5' : 'pt-2')}>
            {rows.map((f) =>
              isVoice(f) && c.status === 'sent' ? (
                <VoiceAttachment key={f.id} f={f} messageId={m.id} roomId={roomId} author={name} meta={voiceOnly ? metaNode : undefined} />
              ) : mediaKind(f) === 'audio' && c.status === 'sent' ? (
                <AudioAttachment key={f.id} f={f} messageId={m.id} roomId={roomId} />
              ) : (
                <FileRow key={f.id} f={f} />
              ),
            )}
          </div>
        ) : null}
        {m.reactions.length ? (
          <div className="flex flex-wrap items-end gap-1 px-2.5 pb-1.5 pt-0.5">
            {m.reactions.map((re) => (
              <ReactionChip key={re.emoji} roomId={roomId} workspaceId={workspaceId} m={m} emoji={re.emoji} count={re.count} me={re.me} canReact={c.status === 'sent'} />
            ))}
            <span className="ml-auto pl-2">{metaNode}</span>
          </div>
        ) : imageOnly || voiceOnly ? null : hasText && !link && !files.length ? (
          <span className="absolute bottom-1 right-3">{metaNode}</span>
        ) : (
          <div className="flex justify-end px-3 pb-1.5">{metaNode}</div>
        )}
      </div>
    </div>
  );

  return (
    <ContextMenu.Root modal={false} onOpenChange={onMenuOpenChange}>
      <ContextMenu.Trigger asChild disabled={c.status !== 'sent'}>
        <div
          className={cx(bubbleBox(own), c.status === 'pending' && 'opacity-80')}
          data-testid="message-bubble"
          data-own={own || undefined}
          // Phone: the menu card shows this text itself; a bubble with no file, link card or buttons also steps aside for it (app/styles.css).
          data-menu-lift={hasText && !tabled ? (m.attachments.length || link || m.inlineKeyboard?.rows.length ? 'tint' : 'text') : undefined}
          // Keyboard: Tab reaches the message, which shows its action bar (docs/09 #47).
          tabIndex={bar.enabled ? 0 : undefined}
          role={bar.enabled ? 'article' : undefined}
          aria-label={bar.enabled ? `${name}, ${fmt.time(toDate(m.createdAt))}` : undefined}
          ref={bubbleRef}
          {...bar.handlers}
          onPointerDownCapture={onPress}
          onContextMenuCapture={onContextMenuCapture}
        >
          {body}
          {m.inlineKeyboard?.rows.length && !m.forward && c.status === 'sent' ? (
            <InlineKeyboardView key={`${m.id}:${m.keyboardRevision}`} messageId={m.id} roomId={roomId} botId={m.authorId} revision={m.keyboardRevision} keyboard={m.inlineKeyboard} canSend={can(perms, 'SEND_MESSAGES')} />
          ) : null}
          {bar.visible ? (
            <ActionBarSlot own={own}>
              <MessageActions c={c} roomId={roomId} perms={perms} onPickerOpenChange={bar.setPicker} />
            </ActionBarSlot>
          ) : null}
        </div>
      </ContextMenu.Trigger>
      <MessageMenu c={c} own={own} roomId={roomId} workspaceId={workspaceId} perms={perms} image={menuImage} file={menuFile} fragment={fragment} />
    </ContextMenu.Root>
  );
}

/**
 * The sticker of a sticker message: 256 px on the longer side (a phone: 200), no background, a
 * light drop shadow (docs/08 «Стикеры»). A click opens its pack (Telegram: «Добавить пак»).
 */
function StickerTarget({ sticker }: { sticker: NonNullable<Message['sticker']> }): ReactNode {
  const [open, setOpen] = useState(false);
  const mobile = useMobile();
  return (
    <>
      <button
        type="button"
        className="rounded-[var(--radius-card)] focus-visible:outline-offset-2"
        aria-label={t('stk.sticker', { emoji: sticker.emoji })}
        aria-haspopup="dialog"
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
      >
        <StickerImage sticker={sticker} size={mobile ? 200 : 256} className="[filter:drop-shadow(0_1px_3px_rgb(0_0_0/0.22))]" />
      </button>
      {open ? <StickerPackDialog sticker={sticker} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/**
 * Hover / keyboard-focus state of the action bar (docs/09 #47, #74): shown 150 ms after the
 * pointer settles, hidden 200 ms after it leaves (a return cancels that; the bar and the bridge
 * to it are inside the bubble, so moving onto the bar is no leave at all); never hidden while its
 * emoji picker or the «…» menu is open; hidden while the primary button is held (a text
 * selection may be in progress) and while the feed scrolls (back 150 ms after it stops).
 * Keyboard focus shows it at once (focus-visible only, so a click on the text doesn't pin it).
 * The state is this bubble's own: hovering a message re-renders that bubble only.
 *
 * The bubble is a Tab stop (tabIndex 0) only for the keyboard: a mouse press would focus it as
 * the nearest focusable ancestor of the text, and a later key press (Ctrl+C after selecting) then
 * turns that into :focus-visible and draws the ring. So a focus that a press put on the bubble
 * itself is dropped when the button is released (blur, as if the bubble weren't focusable).
 * Not in the focus handler itself: Chromium cancels the mousedown's default action — the start
 * of a text selection — when a focus handler moves the focus (issue #13); preventDefault on
 * mousedown would kill it too. A blur after the release leaves the selection alone.
 * Presses on the controls inside (reactions, links, the action bar) focus those as usual.
 */
export function useActionBar(enabled: boolean): {
  enabled: boolean;
  visible: boolean;
  setPicker: (open: boolean) => void;
  setMenu: (open: boolean) => void;
  handlers: {
    onPointerEnter?: (e: PointerEvent<HTMLDivElement>) => void;
    onPointerLeave?: (e: PointerEvent<HTMLDivElement>) => void;
    onMouseDown?: () => void;
    onPointerDown?: (e: PointerEvent<HTMLDivElement>) => void;
    onFocus?: (e: FocusEvent<HTMLDivElement>) => void;
    onBlur?: (e: FocusEvent<HTMLDivElement>) => void;
  };
} {
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  // The picker also keeps a keyboard-opened bar (focus moves into its portal: a blur here).
  const [picker, setPickerOpen] = useState(false);
  const [hov] = useState(() => {
    // Feed scrolls reach the intent only while it is active: one window capture listener per
    // hovered message, not one per row.
    let row: Element | null = null;
    let watching = false;
    const unwatch = (): void => {
      if (!watching) return;
      watching = false;
      window.removeEventListener('scroll', onScroll, { capture: true });
    };
    const onScroll = (e: Event): void => {
      if (row && e.target instanceof Node && e.target.contains(row)) intent.scroll();
      if (!intent.active()) unwatch();
    };
    const intent = createHoverIntent((v) => {
      setHover(v);
      if (!intent.active()) unwatch();
    });
    return {
      intent,
      unwatch,
      watch(el: Element): void {
        row = el;
        if (watching) return;
        watching = true;
        window.addEventListener('scroll', onScroll, { capture: true, passive: true });
      },
    };
  });
  const intent = hov.intent;
  const setPicker = useCallback(
    (open: boolean) => {
      setPickerOpen(open);
      intent.hold('picker', open);
    },
    [intent],
  );
  const setMenu = useCallback((open: boolean) => intent.hold('menu', open), [intent]);
  // True from a mouse press until the end of its task: the focus it causes runs in between.
  const pressing = useRef(false);
  useEffect(
    () => () => {
      intent.dispose();
      hov.unwatch();
    },
    [intent, hov],
  );
  if (!enabled) return { enabled, visible: false, setPicker, setMenu, handlers: {} };
  const press = (): void => {
    intent.press();
    const up = (): void => {
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      intent.release();
    };
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };
  return {
    enabled,
    visible: hover || focused || picker,
    setPicker,
    setMenu,
    handlers: {
      // A mouse only: a tap on a phone (iOS emulates hover on touch) would open the bar beside
      // the bubble, past the screen's edge — touch has the long-press menu instead.
      onPointerEnter: (e) => {
        if (e.pointerType !== 'mouse') return;
        // A selection dragged in from another message: stay hidden until the button is released.
        if (e.buttons & 1) press();
        hov.watch(e.currentTarget);
        intent.enter();
      },
      onPointerLeave: (e) => {
        if (e.pointerType !== 'mouse') return;
        intent.leave();
        if (!intent.active()) hov.unwatch();
      },
      onMouseDown: () => {
        pressing.current = true;
        setTimeout(() => {
          pressing.current = false;
        }, 0);
      },
      onPointerDown: (e) => {
        if (e.button !== 0 || (e.target as Element).closest('[data-message-actions]')) return;
        press();
      },
      onFocus: (e) => {
        const keyboard = (e.target as Element).matches(':focus-visible');
        if (pressing.current && !keyboard && e.target === e.currentTarget) {
          const el = e.currentTarget;
          const drop = (): void => {
            window.removeEventListener('pointerup', drop);
            window.removeEventListener('pointercancel', drop);
            if (document.activeElement === el) el.blur();
          };
          window.addEventListener('pointerup', drop);
          window.addEventListener('pointercancel', drop);
          return;
        }
        setFocused(keyboard);
      },
      onBlur: (e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      },
    },
  };
}

/**
 * The action bar's place (docs/09 #74), inside the bubble — the hover wrapper — so the pointer
 * moving onto the bar never leaves the message. `beside` (the CSS default): next to the bubble
 * on the free side of the row, level with its top; the slot is as tall as the bubble and its
 * padding is the gap, so the whole strip between the bubble and the bar is an invisible bridge.
 * When that doesn't fit in the feed (a wide bubble, a narrow window) the bar sits over the
 * bubble's top edge instead, clamped into the feed (placeActionBar). Measured once per showing,
 * before paint, and applied to the DOM directly: no second render.
 */
export function ActionBarSlot({ own, children }: { own: boolean; children: ReactNode }): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = ref.current;
    const bubble = slot?.parentElement;
    const lane = slot?.closest('[data-message-id]');
    const bar = slot?.firstElementChild;
    if (!slot || !bubble || !lane || !(bar instanceof HTMLElement)) return;
    const b = bubble.getBoundingClientRect();
    const p = placeActionBar(b, lane.getBoundingClientRect(), { width: bar.offsetWidth, height: bar.offsetHeight }, own);
    if (p.mode === 'beside') return;
    slot.dataset['place'] = 'corner';
    Object.assign(slot.style, { left: `${p.left}px`, right: 'auto', top: `${p.top}px`, bottom: 'auto', padding: '0' });
  }, [own]);
  return (
    <div
      ref={ref}
      data-message-actions
      data-place="beside"
      className={cx('absolute inset-y-0 z-[var(--z-sticky)] flex w-max items-start', own ? 'right-full pr-1.5' : 'left-full pl-1.5')}
    >
      {children}
    </div>
  );
}

/** Bubble tail (Telegram): a curved corner piece in the bubble colour at the bottom. */
export function Tail({ own }: { own: boolean }): ReactNode {
  return (
    <svg
      aria-hidden
      width="10"
      height="16"
      viewBox="0 0 10 16"
      className={cx('absolute bottom-0 fill-[var(--bubble-bg)]', own ? '-right-[9px]' : '-left-[9px] -scale-x-100')}
    >
      <path d="M0 0v16h10c-5.5-1.2-9.2-5.6-10-12z" />
    </svg>
  );
}

function MetaInfo({ c, own, workspaceId, spacer = false }: { c: ChatMessage; own: boolean; workspaceId: string; spacer?: boolean }): ReactNode {
  // No read receipts inside a thread nor on a reply outside the feed (ADR-0192 §6, §9): the room's
  // marker says nothing of them. A reply also sent to the room is a feed message: ticks there.
  const scope = useThreadScope();
  const noTicks = !!scope || (!!c.msg.threadRootId && !c.msg.threadBroadcast);
  return (
    <TimeMeta at={toDate(c.msg.createdAt)} edited={!!c.msg.editedAt}>
      {own ? (
        c.status === 'pending' ? (
          <Clock3 className="size-3.5" aria-label={t('chat.statusPending')} />
        ) : c.status === 'failed' ? (
          <AlertCircle className="size-3.5 text-danger" aria-label={t('chat.failed')} />
        ) : noTicks ? null : (
          <Ticks roomId={c.msg.roomId} messageId={c.msg.id} workspaceId={workspaceId} spacer={spacer} />
        )
      ) : null}
    </TimeMeta>
  );
}

/**
 * `onMedia`: over a sticker — a dark translucent pill like the time next to it.
 * The Tip shows who reacted (issue #32); it wakes lazily and the names load only while open.
 */
function ReactionChip({ roomId, workspaceId, m, emoji, count, me, canReact, onMedia = false }: { roomId: string; workspaceId: string; m: Message; emoji: string; count: number; me: boolean; canReact: boolean; onMedia?: boolean }): ReactNode {
  return (
    <Tip label={<ReactionTip workspaceId={workspaceId} messageId={m.id} emoji={emoji} count={count} />}>
      <button
        type="button"
        disabled={!canReact}
        aria-pressed={me}
        aria-label={t('chat.reactionLabel', { emoji, count })}
        data-inline-target
        onClick={() => void toggleReaction(roomId, m, emoji)}
        className={cx(
          'inline-flex items-center gap-1 rounded-full leading-none transition-colors duration-[var(--motion-fast)]',
          onMedia ? 'pointer-events-auto h-6 px-1.5 text-caption' : 'h-7 px-2 text-body',
          onMedia
            ? me
              ? 'bg-accent-strong text-accent-fg'
              : 'bg-[rgb(0_0_0/50%)] text-[color:var(--color-on-accent)] hover:bg-[rgb(0_0_0/62%)]'
            : me
              ? 'bg-[var(--bubble-chip-bg)] text-[color:var(--bubble-chip-fg)]'
              : 'bg-[color-mix(in_srgb,var(--bubble-accent)_14%,transparent)] text-fg hover:bg-[color-mix(in_srgb,var(--bubble-accent)_22%,transparent)]',
        )}
      >
        <span className={onMedia ? 'text-body' : 'text-headline'}>{emoji}</span>
        <span className={cx('font-semibold tabular-nums', onMedia ? 'text-caption' : 'text-body')}>{count}</span>
      </button>
    </Tip>
  );
}

function ReplyQuote({ roomId, workspaceId, replyToId, padTop }: { roomId: string; workspaceId: string; replyToId: string; padTop: boolean }): ReactNode {
  // In a thread (ADR-0192) the quoted message may be a reply only its window holds, or the root.
  const scope = useThreadScope();
  const inFeed = useMessages((s) => messageById(s, roomId, replyToId));
  const inThread = useThreads((s) => (scope ? threadMessageById(s, scope, replyToId) : undefined));
  const target = inFeed ?? inThread;
  const gone = useMessages((s) => !!s.gone[replyToId]);
  const requestJump = useChatView((s) => s.requestJump);
  // A thread's panel scrolls its own list: the jump is addressed to `room:root`.
  const jump = useCallback((room: string, id: string) => requestJump(composerKey(room, scope && (inThread || !inFeed) ? scope : ''), id), [requestJump, scope, inThread, inFeed]);
  const sys = target ? systemPreview(target) : '';
  const parts = target && !sys ? previewPartsOf(workspaceId, target.content, 140) : [];
  const snippet = sys || (parts.length ? <PreviewRuns parts={parts} /> : target?.attachments.length ? t('chat.attachment') : '');
  const deleted = !target && gone;
  const who = target ? memberName(workspaceId, target.authorId) : t('chat.reply');
  return (
    <div className={cx('px-2 pb-0.5', padTop ? 'pt-2' : 'pt-1')}>
      <button
        type="button"
        disabled={deleted}
        onClick={() => jump(roomId, replyToId)}
        className="flex w-full min-w-0 flex-col rounded-[var(--radius-row)] border-l-[3px] border-[color:var(--bubble-accent)] bg-[color-mix(in_srgb,var(--bubble-accent)_12%,transparent)] px-2 py-1 text-left hover:bg-[color-mix(in_srgb,var(--bubble-accent)_18%,transparent)]"
      >
        <span className="truncate text-body font-semibold text-[color:var(--bubble-accent)]">{who}</span>
        <span className="truncate text-body text-fg">{target ? snippet : deleted ? t('chat.replyDeleted') : t('chat.replyOpen')}</span>
      </button>
    </div>
  );
}

/**
 * CSS width of the image bubble: the photo's own width up to IMAGE_MAX, narrower when it would be
 * taller than IMAGE_MAX_H px or (portrait) IMAGE_MAX_VH of the screen — proportions kept — but never
 * below IMAGE_BUBBLE_MIN, so a thin strip does not squeeze the text (CBF-325).
 */
function imageBoxWidth(files: FileMeta[]): string {
  const px = imageBoxPx(files);
  const f = files[0];
  if (files.length > 1 || !f?.width || !f.height) return `${px}px`;
  return f.height > f.width ? `max(${IMAGE_BUBBLE_MIN}px, min(${px}px, calc(${IMAGE_MAX_VH}dvh * ${f.width} / ${f.height})))` : `${px}px`;
}

/** The picture's own width in px (no floor): the photo up to IMAGE_MAX, shrunk to fit IMAGE_MAX_H. */
function naturalImagePx(f: FileMeta | undefined): number {
  if (!f?.width || !f.height) return 320;
  const w = Math.min(IMAGE_MAX, f.width);
  const h = (w * f.height) / f.width;
  return Math.max(1, Math.round(h > IMAGE_MAX_H ? (IMAGE_MAX_H * f.width) / f.height : w));
}

/** imageBoxWidth in px, at most (the dvh cap and a narrow screen only make it smaller). */
function imageBoxPx(files: FileMeta[]): number {
  if (files.length > 1) return IMAGE_MAX;
  return Math.max(IMAGE_BUBBLE_MIN, naturalImagePx(files[0]));
}

/** The chat preview of an image, with the 1024 px thumbnail for 2× screens when it is sharper (docs/09 #62). */
function Thumb({ f, boxW, boxH, onGone }: { f: FileMeta; boxW: number; boxH: number; onGone: () => void }): ReactNode {
  const path = thumbnailPath(f.id);
  const hi = wantsLargeThumb(f.width, f.height, boxW, boxH) ? thumbWidthPath(path, THUMB_LARGE) : undefined;
  // 1× keeps the bare path (= w=512): the same URL as the lightbox placeholder, loaded once.
  // No thumbnail (owner 28.10): the server makes it on this request, else the original is shown.
  return (
    <AttachmentImg
      f={f}
      thumb={path}
      hiDpiThumb={hi}
      onGone={onGone}
      alt={f.name}
      loading="lazy"
      decoding="async"
      className="block size-full object-cover"
      draggable={false}
    />
  );
}

/** The Lightbox list of a message's images. */
const lightboxImages = (files: FileMeta[]): LightboxImage[] => files.map((g) => ({ fileId: g.id, name: g.name, mime: g.mime, width: g.width, height: g.height }));

/** The pictures of the room's loaded, sent messages, oldest first (the store holds them ascending). */
function chatImageFiles(roomId: string): FileMeta[][] {
  const items = useMessages.getState().rooms[roomId]?.items ?? [];
  const out: FileMeta[][] = [];
  for (const c of items) {
    if (c.status !== 'sent') continue;
    const pics = c.msg.attachments.filter(isImage);
    if (pics.length) out.push(pics);
  }
  return out;
}

function ImageGrid({ files, roomId, padTop, overlay }: { files: FileMeta[]; roomId: string; padTop: boolean; overlay: ReactNode }): ReactNode {
  const single = files.length === 1 ? files[0] : undefined;
  const boxPx = single ? imageBoxPx(files) : (IMAGE_MAX - 2) / 2; // grid: square cells, gap-0.5
  const tilePx = single ? naturalImagePx(single) : 0;
  const boxH = single ? (single.width && single.height ? (tilePx * single.height) / single.width : boxPx * 0.75) : boxPx;
  return (
    <div className={cx('relative grid gap-0.5', files.length > 1 && 'grid-cols-2', padTop && 'pt-1.5')} style={{ width: '100%' }}>
      {files.map((f) => (
        <ImageTile key={f.id} f={f} files={files} roomId={roomId} single={!!single} boxW={single ? tilePx : boxPx} boxH={boxH} />
      ))}
      {overlay ? (
        <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded-full bg-[rgb(0_0_0/50%)] px-1.5 py-1 [--bubble-meta:var(--color-on-accent)]">{overlay}</span>
      ) : null}
    </div>
  );
}

/**
 * One picture of a message: the box keeps the picture's proportions before it loads (no jump); a
 * click opens the Lightbox over the message's pictures. A file whose preview does not load at all
 * (not a picture after all) stays in its box as a file: icon, name, a click downloads.
 */
function ImageTile({ f, files, roomId, single, boxW, boxH }: { f: FileMeta; files: FileMeta[]; roomId: string; single: boolean; boxW: number; boxH: number }): ReactNode {
  const open = useUi((s) => s.openDialog);
  const [gone, setGone] = useState(false);
  const onGone = useCallback(() => setGone(true), []);
  const aspect = f.width && f.height ? `${f.width} / ${f.height}` : undefined;
  // A picture narrower than the bubble's minimum (a thin strip, a tiny icon): the tile spans the
  // bubble and the picture keeps its own size, centred on the tint (CBF-325).
  const well = single && !!f.width && !!f.height && boxW < IMAGE_BUBBLE_MIN;
  return (
    <button
      type="button"
      aria-label={gone ? `${t('chat.download')} ${f.name}` : t('chat.openImage', { name: f.name })}
      onClick={() => {
        if (gone) {
          downloadFile(f);
          return;
        }
        // The viewer pages through the chat's loaded photos (board #118), read once at the click.
        const g = chatGallery(chatImageFiles(roomId), f.id, files);
        open({ kind: 'image', images: lightboxImages(g.files), index: g.index });
      }}
      {...dragOutAttrs(f)}
      {...dragOutHandlers}
      className={cx('block overflow-hidden bg-[color-mix(in_srgb,var(--bubble-accent)_10%,transparent)] focus-visible:outline-offset-[-2px]', well && 'flex justify-center')}
      style={single ? (well ? { width: '100%', height: Math.round((boxW * f.height) / f.width) } : { aspectRatio: aspect ?? '4 / 3', maxHeight: IMAGE_MAX_H, width: `min(100%, ${boxW}px)` }) : { aspectRatio: '1 / 1' }}
      data-testid="chat-image"
      data-state={gone ? 'file' : 'image'}
    >
      {gone ? (
        <span className="flex size-full flex-col items-center justify-center gap-1.5 px-3 text-[color:var(--bubble-meta)]">
          <FileText className="size-6" aria-hidden />
          <span className="max-w-full truncate text-caption">{f.name}</span>
        </span>
      ) : (
        well ? (
          <span className="block h-full" style={{ width: boxW }}>
            <Thumb f={f} boxW={boxW} boxH={boxH} onGone={onGone} />
          </span>
        ) : (
          <Thumb f={f} boxW={boxW} boxH={boxH} onGone={onGone} />
        )
      )}
    </button>
  );
}

function FileRow({ f }: { f: FileMeta }): ReactNode {
  // A PDF opens in the viewer (ADR-0103, its header has «Скачать»); anything else is saved.
  const office = officeOpens(f.name);
  const pdf = office || filePreview(f, useUi.getState().phone.on) === 'pdf';
  const download = (): void => openAttachment(f, [f]);
  return (
    <div className="group/file flex min-w-[min(220px,100%)] items-center gap-3 py-1" data-menu-file={f.id}>
      <Tip label={office ? t('disk.open') : t('chat.download')}>
        <button
          type="button"
          onClick={download}
          aria-label={`${office ? t('disk.open') : t('chat.download')} ${f.name}`}
          className="grid size-11 shrink-0 place-items-center rounded-full bg-[var(--bubble-chip-bg)] text-[color:var(--bubble-chip-fg)]"
        >
          <FileText className={cx('size-5', !pdf && 'group-hover/file:hidden')} aria-hidden />
          {pdf ? null : <Download className="hidden size-5 group-hover/file:block" aria-hidden />}
        </button>
      </Tip>
      <div className="min-w-0 flex-1">
        <div className="truncate text-body font-medium" title={f.name}>
          {f.name}
        </div>
        <div className="text-caption text-[color:var(--bubble-meta)]">{fmt.size(f.size)}</div>
      </div>
      {/* A file that opens in a viewer / the editor on click: «Скачать» saves it without opening. Always drawn (CBF-342: a hover-only
          button under a Tip, which remounts its trigger on the first pointer move, could not be hit on Windows) — quiet, with the
          native title instead of a Tip, so nothing under the pointer changes on hover. Also in the message menu (MessageMenu `file`). */}
      {pdf ? (
        <button
          type="button"
          onClick={() => downloadFile(f)}
          aria-label={`${t('chat.download')} ${f.name}`}
          title={t('chat.download')}
          className="grid size-8 shrink-0 place-items-center rounded-full text-[color:var(--bubble-meta)] hover:bg-[color-mix(in_srgb,var(--bubble-accent)_14%,transparent)] hover:text-[color:var(--bubble-chip-fg)] mobile:size-11"
          data-testid="file-download"
        >
          <Download className="size-4" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

function Uploads({ uploads }: { uploads: PendingUpload[] }): ReactNode {
  return (
    <div className="flex min-w-[min(240px,100%)] flex-col gap-1.5 px-3 pt-2">
      {uploads.map((u) => (
        <div key={u.key}>
          <div className="flex justify-between gap-3 text-caption">
            <span className="truncate">{u.name}</span>
            <span className="shrink-0 text-[color:var(--bubble-meta)]">{Math.round(u.progress * 100)}%</span>
          </div>
          <div className="mt-1 h-1 rounded-full bg-[color-mix(in_srgb,var(--bubble-accent)_20%,transparent)]">
            <div className="h-full rounded-full bg-[color:var(--bubble-accent)] transition-[width]" style={{ width: `${Math.round(u.progress * 100)}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function FailedLine({ c, workspaceId, roomId }: { c: ChatMessage; workspaceId: string; roomId: string }): ReactNode {
  return (
    <div className="mt-1 flex items-center justify-end gap-2 text-caption text-danger-text">
      <span className="truncate">
        {t('chat.failed')}
        {c.error ? `: ${c.error}` : ''}
      </span>
      {c.final ? null : (
        <button type="button" className="inline-flex items-center gap-0.5 font-semibold hover:underline" onClick={() => void retrySend(workspaceId, roomId, c)}>
          <RotateCw className="size-3" aria-hidden /> {t('common.retry')}
        </button>
      )}
      <button type="button" className="hover:underline" onClick={() => dropFailed(roomId, c.key, c.msg.threadRootId)}>
        {t('common.delete')}
      </button>
    </div>
  );
}
