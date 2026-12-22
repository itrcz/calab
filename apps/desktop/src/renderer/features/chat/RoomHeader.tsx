import { NotificationLevel, PresenceStatus, RoomType, WorkspaceRole, type Message, type PermissionBits, type Room } from '@calaba/protocol';
import * as Dropdown from '../../components/radix/dropdown-menu';
import * as Popover from '../../components/radix/popover';
import * as ContextMenu from '../../components/radix/context-menu';
import { AudioLines, Bell, BellOff, BellRing, Ellipsis, MessagesSquare, Phone, Pin, PinOff, Search, ShieldCheck, SlidersHorizontal, Users, Video } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Avatar } from '../../components/Avatar';
import { ProfileTarget } from '../../components/ProfileTarget';
import { RoomIcon } from '../../components/RoomIcon';
import { Button, IconButton, MOD, Tip, cx } from '../../components/ui';
import { t, useLocale, type MessageKey } from '../../i18n';
import { hasAccessView } from '../../lib/roomAccess';
import { fmt, toDate } from '../../lib/format';
import { can, mayInviteMembers, mayManageRoomWith, mayPin, mayRoomInvite } from '../../lib/permissions';
import { setPinned } from '../../services/chat';
import { setRoomNotifications } from '../../services/mentions';
import { useMobile } from '../../lib/mobile';
import { Bar, BAR_GROUP } from '../../components/Bar';
import { NavButton } from '../../components/PhoneHeader';
import { effectiveNotify, useRooms } from '../../stores/rooms';
import { useMessages } from '../../stores/messages';
import { useUi } from '../../stores/ui';
import { useVoice } from '../../stores/voice';
import { useVoiceStates } from '../../stores/voicePending';
import { toast } from '../../stores/toasts';
import { voice } from '../../services/voice';
import { isVoicePreview, joinOutcome } from '../../lib/voiceEntry';
import { useDms } from '../../stores/dms';
import { DmActionsMenu } from '../dm/DmActionsMenu';
import { DmCallSlot, OnCallMark } from '../call/CallBits';
import { useCall } from '../../stores/call';
import { memberName, useMemberName, useMemberRoles, useWorkspaces } from '../../stores/workspaces';
import { useSession } from '../../stores/session';
import { CallTimer, RoomMenu } from '../shell/Sidebar';
import { HeaderVoicePeople, SpeakingStack, VoicePeoplePopover, useRoomPeople, useVoiceJoin, type VoiceJoin } from '../shell/VoicePeopleCard';
import { useChatView } from './chatView';
import { roomLabel } from './roomLabel';
import { firstNames } from '../shell/voicePeople';
import { menuBox, menuItem } from '../shell/menu';
import { RoleMark, roleTextClass, useSharedRole } from '../people/MemberBits';
import { LEVEL_LABEL, NotifyMenuItems, mutedText, type LevelOption } from './NotifyMenu';
import { previewPartsOf } from './mentionText';
import { PreviewRuns } from './PreviewRuns';
import { TypingDots, useTypingText } from './TypingIndicator';
import { systemPreview } from '../../lib/recording';
import { headerFit, measureHeader, type HeaderFit } from './headerFit';
import { RoomEventBadge } from '../calendar/RoomEvent';
import { SipDialButton } from '../voice/Sip';
import { hasConversations, useCrrAvailable } from '../conversations/data';
import { RoomThreadsButton } from './thread/RoomThreads';
import { useThreadsOn } from './thread/scope';

const NO_PINS: never[] = [];

/**
 * Room header (docs/09 #7): icon, name, • topic (or «… печатает» while someone types), and on
 * the right: search in room, pinned, notifications, settings, members. Workspace search lives in the
 * title bar only (docs/09 #53). It never spills out of the chat column (it used to paint over the
 * members column): the spacing tightens first, then the name truncates.
 */
export function RoomHeader(props: RoomHeaderProps): ReactNode {
  // Phone (ADR-0073 §1, §4): its own header and the voice banner under it.
  return useMobile() ? <PhoneRoomHeader {...props} /> : <WideRoomHeader {...props} />;
}

interface RoomHeaderProps {
  workspaceId: string;
  room: Room;
  perms: PermissionBits;
  membersOpen: boolean;
  toggleMembers: () => void;
}

function WideRoomHeader({ workspaceId, room, perms, membersOpen, toggleMembers }: RoomHeaderProps): ReactNode {
  const openDialog = useUi((s) => s.openDialog);
  const typing = useTypingText(workspaceId, room.id);
  const searchOpen = useChatView((s) => s.searchRoom === room.id);
  const setSearch = useChatView((s) => s.setSearch);
  const voiceRoom = room.type === RoomType.VOICE;
  // Phone layout (ADR-0021): this header is the top bar — ☰ (rooms drawer) first, the name takes
  // the room; search, notifications and members stay (pins show in the pinned bar, room settings in
  // the drawer's room menu), 40 px touch targets.
  const mobile = useMobile();
  // Re-render (and re-measure) when «Войти в голос» appears or goes.
  const preview = useVoice((s) => voiceRoom && isVoicePreview(room, s.roomId));
  // «Видео · N» (ADR-0066 §3): a boolean here (re-measure when it appears), the count in the leaf.
  const videoButton = useVoice((s) => voiceRoom && hasHiddenVideo(s, room.id));
  const [fit, headerEl] = useHeaderFit(!mobile);
  // «Переговоры» of a continuously recorded room (ADR-0181 §5.6): where recording can run at all.
  const conversations = hasConversations(room, useCrrAvailable(workspaceId));

  return (
    <Bar
      ref={headerEl}
      className={cx('drag sticky top-0 z-[var(--z-sticky)] min-w-0 gap-2 overflow-hidden pl-4 pr-2', fit.tight && !mobile && 'gap-1 pl-3 pr-1')}
    >
      {mobile ? <NavButton /> : null}
      {/* The room's picture or its glyph (ADR-0092; a temporary room: its `Timer`, ADR-0044). */}
      <RoomIcon roomId={room.id} size={20} ring="var(--color-bg)" />
      <h1 data-header-name className={cx('min-w-0 max-w-[40%] truncate text-list font-semibold', mobile && 'max-w-none flex-1')} title={room.name}>
        {room.name}
      </h1>
      {voiceRoom ? <RoomEventBadge roomId={room.id} variant="header" compact={mobile} /> : null}
      {preview ? <VoicePreviewBar workspaceId={workspaceId} room={room} perms={perms} /> : null}
      {videoButton ? <VideoButton roomId={room.id} compact={mobile} /> : null}
      {mobile ? null : typing ? (
        <span data-header-fill className="flex min-w-0 flex-1 items-center gap-1.5 text-body text-accent-text" aria-live="polite">
          <span className="text-faint" aria-hidden>
            •
          </span>
          <span className="truncate">{typing}</span>
          <TypingDots />
        </span>
      ) : room.topic ? (
        <Topic topic={room.topic} />
      ) : (
        <div data-header-fill className="flex-1" />
      )}
      <div className={cx('no-drag', BAR_GROUP)}>
        {/* ADR-0046: «Позвонить на номер» — in this room's call, PLACE_CALLS, telephony on (phone: the members drawer). */}
        {voiceRoom && !mobile ? <SipDialButton workspaceId={workspaceId} roomId={room.id} variant="header" /> : null}
        <IconButton label={t('chat.searchInRoom', { room: roomLabel(room) })} shortcut={`${MOD}F`} active={searchOpen} onClick={() => setSearch(searchOpen ? null : room.id)}>
          <Search className="size-[18px]" />
        </IconButton>
        {/* «Все треды» of the room (CBF-337); the phone has it in the room menu. */}
        {mobile ? null : <RoomThreadsButton roomId={room.id} />}
        {mobile ? null : <PinsButton workspaceId={workspaceId} roomId={room.id} canManage={mayPin(perms, room)} />}
        {conversations ? (
          <IconButton label={t('conv.open')} onClick={() => openDialog({ kind: 'conversations', workspaceId, roomId: room.id })} data-testid="room-conversations">
            <AudioLines className="size-[18px]" />
          </IconButton>
        ) : null}
        <NotifyButton roomId={room.id} />
        {can(perms, 'MANAGE_ROOM') && !mobile ? (
          <IconButton label={t('room.settings')} onClick={() => openDialog({ kind: 'room-settings', roomId: room.id })}>
            <SlidersHorizontal className="size-[18px]" />
          </IconButton>
        ) : hasAccessView(room) && !mobile ? (
          // CBF-309: not a manager — the room's access, read-only.
          <IconButton label={t('room.accessOpen')} onClick={() => openDialog({ kind: 'room-settings', roomId: room.id, tab: 'perms' })} data-testid="room-access-open">
            <ShieldCheck className="size-[18px]" />
          </IconButton>
        ) : null}
        <IconButton label={t('shell.members')} active={membersOpen} onClick={toggleMembers}>
          <Users className="size-[18px]" />
        </IconButton>
      </div>
    </Bar>
  );
}

/**
 * The room header on a phone (ADR-0073 §1, §4): «←» · the name on all the free width · two icons ·
 * «…» (the room menu, with «Поиск в комнате» on top when search is not an icon). The icons: a
 * voice room nobody is in yet — the handset (join); otherwise search; and the members. People in
 * this room's voice while I am not: the banner under the header (PhoneVoiceBanner). People in the
 * voice (me among them or not): their avatar stack instead of the icon disc, a tap — the «В голосе»
 * card (shell/VoicePeopleCard.tsx).
 */
function PhoneRoomHeader({ workspaceId, room, perms, membersOpen, toggleMembers }: RoomHeaderProps): ReactNode {
  const searchOpen = useChatView((s) => s.searchRoom === room.id);
  const setSearch = useChatView((s) => s.setSearch);
  const voiceRoom = room.type === RoomType.VOICE;
  const preview = useVoice((s) => voiceRoom && isVoicePreview(room, s.roomId));
  const people = useRoomPeople(workspaceId, voiceRoom ? room.id : '');
  const videoButton = useVoice((s) => voiceRoom && hasHiddenVideo(s, room.id));
  const me = useSession((s) => s.me?.user?.id ?? '');
  const role = useMemberRoles(workspaceId, me);
  const join = useVoiceJoin(workspaceId, room, perms, people.length);
  const dial = preview && people.length === 0 && can(perms, 'CONNECT');
  const moreRef = useRef<HTMLButtonElement>(null);
  const openMore = (): void => {
    const el = moreRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left, clientY: r.bottom + 4 }));
  };
  const searchLabel = t('chat.searchInRoom', { room: roomLabel(room) });
  const conversations = hasConversations(room, useCrrAvailable(workspaceId));
  const openDialog = useUi((s) => s.openDialog);
  const threadsOn = useThreadsOn();
  return (
    <>
      <Bar className="sticky top-0 z-[var(--z-sticky)] min-w-0 gap-2.5 overflow-hidden" data-testid="room-header">
        <NavButton />
        {/* Who is in the voice (docs/08 «Кто в голосе»): their stack instead of the icon disc; a tap — the «В голосе» card. */}
        {people.length > 0 ? (
          <HeaderVoicePeople workspaceId={workspaceId} room={room} perms={perms} people={people} />
        ) : (
          <RoomIcon roomId={room.id} size={32} ring="var(--color-bg)" />
        )}
        <h1 data-header-name className="min-w-0 flex-1 truncate text-list font-semibold" title={room.name}>
          {room.name}
        </h1>
        {voiceRoom ? <RoomEventBadge roomId={room.id} variant="header" compact /> : null}
        {videoButton ? <VideoButton roomId={room.id} compact /> : null}
        <div className={BAR_GROUP}>
          {dial ? (
            <IconButton tip={false} label={join.label} disabled={join.disabled} onClick={join.run} className="text-ok" data-testid="room-header-join">
              <Phone className="size-5" />
            </IconButton>
          ) : (
            <IconButton tip={false} label={searchLabel} active={searchOpen} onClick={() => setSearch(searchOpen ? null : room.id)}>
              <Search className="size-[18px]" />
            </IconButton>
          )}
          <IconButton tip={false} label={t('shell.members')} active={membersOpen} onClick={toggleMembers}>
            <Users className="size-[18px]" />
          </IconButton>
          <RoomMenu
            room={room}
            inside
            canManage={mayManageRoomWith(perms, role, me, room)}
            canOrder={false}
            admin={mayInviteMembers(role)}
            inviteRoom={mayRoomInvite(perms)}
            guest={role.some((r) => r.builtin === WorkspaceRole.GUEST)}
            prepend={
              dial || conversations || threadsOn ? (
                <>
                  {dial ? (
                    <ContextMenu.Item className={menuItem} onSelect={() => setSearch(room.id)}>
                      <Search className="size-4" /> {searchLabel}
                    </ContextMenu.Item>
                  ) : null}
                  {threadsOn ? (
                    // «Все треды» (CBF-337): the room's threads list as a pushed screen.
                    <ContextMenu.Item className={menuItem} onSelect={() => useUi.getState().openRoomThreads(room.id)} data-testid="room-menu-threads">
                      <MessagesSquare className="size-4" /> {t('roomThreads.open')}
                    </ContextMenu.Item>
                  ) : null}
                  {conversations ? (
                    <ContextMenu.Item className={menuItem} onSelect={() => openDialog({ kind: 'conversations', workspaceId, roomId: room.id })} data-testid="room-menu-conversations">
                      <AudioLines className="size-4" /> {t('conv.open')}
                    </ContextMenu.Item>
                  ) : null}
                </>
              ) : undefined
            }
          >
            <IconButton ref={moreRef} tip={false} label={t('roomMenu.moreOf', { name: room.name })} aria-haspopup="menu" onClick={openMore} data-testid="room-header-more">
              <Ellipsis className="size-5" />
            </IconButton>
          </RoomMenu>
        </div>
      </Bar>
      {preview && people.length > 0 ? <PhoneVoiceBanner workspaceId={workspaceId} room={room} perms={perms} people={people} join={join} /> : null}
    </>
  );
}

/** I am the workspace owner (the only one who may enter a full voice room). */
function useIsWorkspaceOwner(workspaceId: string): boolean {
  return useWorkspaces((s) => s.byId[workspaceId]?.role === WorkspaceRole.OWNER);
}

/**
 * People are talking in this room and I am not with them (ADR-0073 §4): their avatars, «В голосе ·
 * 2 · 25:00» and «Присоединиться» (44 px), under the room header. In the call it goes away (the
 * call strip is at the bottom).
 */
function PhoneVoiceBanner({ workspaceId, room, perms, people, join }: { workspaceId: string; room: Room; perms: PermissionBits; people: string[]; join: VoiceJoin }): ReactNode {
  const names = useWorkspaces(() => firstNames(people.map((id) => memberName(workspaceId, id))));
  return (
    <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-[color-mix(in_srgb,var(--color-ok)_10%,var(--color-bg))] pl-2 pr-2" data-testid="room-voice-banner">
      {/* The avatars and the text are one target: the «В голосе» card (docs/08 «Кто в голосе»). */}
      <VoicePeoplePopover workspaceId={workspaceId} room={room} perms={perms}>
        <button type="button" aria-label={t('mobile.voicePeople', { names })} className="flex h-12 min-w-0 flex-1 items-center gap-3 rounded-[var(--radius-row)] px-2 text-left active:bg-hover" data-testid="room-voice-banner-people">
          <SpeakingStack workspaceId={workspaceId} people={people} size={28} ring="ring-[color-mix(in_srgb,var(--color-ok)_10%,var(--color-bg))]" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-caption font-semibold leading-4 text-[var(--color-green-text)]">{t('mobile.inVoice', { n: people.length })}</span>
            <CallTimer roomId={room.id} className="text-caption leading-4 text-muted" />
          </span>
        </button>
      </VoicePeoplePopover>
      <Button size="lg" onClick={join.run} disabled={join.disabled} className="rounded-full mobile:px-4" data-testid="room-voice-join">
        <Phone className="size-4" aria-hidden />
        {t('mobile.joinVoice')}
      </Button>
    </div>
  );
}

/**
 * Measures the header (headerFit.ts) before paint and whenever it or the room name resizes; the
 * items that change without a resize (name, «Войти в голос», typing) re-render the header, which
 * re-measures too.
 */
function useHeaderFit(enabled: boolean): [HeaderFit, (el: HTMLElement | null) => void] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [fit, setFit] = useState<HeaderFit>({ tight: false });
  const measure = useCallback(() => {
    if (!el || !enabled) return;
    const { width, used } = measureHeader(el);
    const next = headerFit(width, used);
    setFit((f) => (f.tight === next.tight ? f : next));
  }, [el, enabled]);
  // Every render: cheap (a handful of rects), and the header re-renders rarely. DOM measurement
  // before paint has to set state here; the setter bails out when nothing changed.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useLayoutEffect(measure);
  useEffect(() => {
    if (!el || !enabled) return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    const name = el.querySelector('[data-header-name]');
    if (name) ro.observe(name);
    return () => ro.disconnect();
  }, [el, enabled, measure]);
  return [fit, setEl];
}

/** In this room's voice, someone's camera is on and the call view is closed. */
function hasHiddenVideo(s: { roomId: string | null; stage: string; cameras: readonly unknown[] }, roomId: string): boolean {
  return s.roomId === roomId && s.stage === 'pip' && s.cameras.length > 0;
}

/**
 * «Видео · N» (ADR-0066 §3): the way to the call view from the chat — remote cameras are on but
 * only the PiP (or nothing) shows them. Its own subscriber: the count changes re-render only it.
 */
function VideoButton({ roomId, compact }: { roomId: string; compact: boolean }): ReactNode {
  useLocale();
  const n = useVoice((s) => (hasHiddenVideo(s, roomId) ? s.cameras.length : 0));
  if (n === 0) return null;
  return (
    <Button size="sm" variant="secondary" onClick={() => voice.showVideo()} title={t('video.watchHint')} aria-label={`${t('video.watchHint')} · ${n}`} className="no-drag" data-testid="header-video">
      <Video className="size-3.5" aria-hidden />
      {compact ? n : t('video.watch', { n })}
    </Button>
  );
}

/**
 * A voice room's chat read without being in its voice (docs/09 #14): «Вы не в голосе» and
 * «Войти в голос» next to the name (same join rules as a click on the room). A call in another
 * room is not touched until the button is pressed. Phone: the button only, icon-sized.
 */
function VoicePreviewBar({ workspaceId, room, perms }: { workspaceId: string; room: Room; perms: PermissionBits }): ReactNode {
  const preview = useVoice((s) => isVoicePreview(room, s.roomId));
  const states = useVoiceStates(workspaceId);
  const mobile = useMobile();
  const suspended = useWorkspaces((s) => !!s.byId[workspaceId]?.ws.suspension);
  const owner = useIsWorkspaceOwner(workspaceId);
  if (!preview) return null;
  const people = Object.values(states).filter((v) => v.roomId === room.id).length;
  const canConnect = can(perms, 'CONNECT');
  const join = (): void => {
    const next = joinOutcome({ inRoom: false, canConnect, owner, people, limit: room.userLimit });
    if (next === 'full') toast.info(t('shell.roomFull'));
    else if (next === 'join') void voice.join(room.id, workspaceId);
  };
  return (
    <div className="no-drag flex shrink-0 items-center gap-2" data-testid="voice-preview">
      {!canConnect ? null : mobile ? (
        <IconButton label={suspended ? t('suspended.voice') : t('voicePreview.join')} disabled={suspended} onClick={join} className="text-ok">
          <Phone className="size-5" />
        </IconButton>
      ) : (
        <Button size="sm" onClick={join} disabled={suspended} title={suspended ? t('suspended.voice') : undefined}>
          <Phone className="size-3.5" aria-hidden />
          {t('voicePreview.join')}
        </Button>
      )}
    </div>
  );
}

const PRESENCE_KEY: Partial<Record<PresenceStatus, MessageKey>> = {
  [PresenceStatus.ONLINE]: 'presence.online',
  [PresenceStatus.IDLE]: 'presence.idle',
  [PresenceStatus.DND]: 'presence.dnd',
};

/**
 * DM header (ADR-0020): the peer's avatar with presence, name, • presence and custom status
 * (or «… печатает»); on the right search in the chat, pinned, notifications. No members
 * or settings: a DM has none of them. Both participants pin (docs/04).
 */
export function DmHeader({ room }: { room: Room }): ReactNode {
  const peerId = useDms((s) => s.byRoom[room.id]?.peerId ?? '');
  const name = useMemberName(null, peerId);
  const user = useWorkspaces((s) => s.users[peerId]);
  const status = useWorkspaces((s) => s.presences[peerId]?.status);
  // A DM has no workspace: the peer's most senior role among the shared ones (docs/09 #26).
  const shared = useSharedRole(peerId);
  const typing = useTypingText('', room.id);
  const searchOpen = useChatView((s) => s.searchRoom === room.id);
  const setSearch = useChatView((s) => s.setSearch);
  // In this DM's call (ADR-0034) the call pill takes the presence line's place.
  const inCall = useCall((s) => s.phase === 'active' && s.call?.dmRoomId === room.id);
  const presenceKey = status !== undefined ? PRESENCE_KEY[status] : undefined;
  const custom = [user?.statusEmoji, user?.statusText].filter(Boolean).join(' ');
  const sub = [t(presenceKey ?? 'members.offline'), custom].filter(Boolean).join(' · ');
  // Phone layout (ADR-0021): the top bar — ☰ (DM list drawer) first, 40 px touch targets, pins
  // in the pinned bar.
  const mobile = useMobile();
  return (
    <Bar className="drag sticky top-0 z-[var(--z-sticky)] gap-2 pl-4 pr-2" data-testid="dm-header">
      {mobile ? <NavButton /> : null}
      <ProfileTarget userId={peerId} name={name} tabbable className={cx('no-drag flex shrink-0 rounded-full', mobile && 'size-9 items-center justify-center bar-hit')}>
        <Avatar userId={peerId} name={name} fileId={user?.avatarFileId || undefined} size={mobile ? 32 : 28} presence ring="var(--color-bg)" />
      </ProfileTarget>
      <h1 className={cx('min-w-0 max-w-[40%] shrink-0 truncate text-list font-semibold', roleTextClass(shared?.role), mobile && 'max-w-none shrink')} title={name}>
        {name}
      </h1>
      {shared ? <RoleMark role={shared.role} label={`${t(shared.role === WorkspaceRole.OWNER ? 'role.owner' : 'role.admin')} · ${shared.workspace}`} /> : null}
      <OnCallMark userId={peerId} />
      <span className={cx('flex min-w-0 flex-1 items-center gap-1.5 text-body', (mobile || inCall) && 'hidden')} aria-live="polite">
        <span className="text-faint" aria-hidden>
          •
        </span>
        {typing ? (
          <>
            <span className="truncate text-accent-text">{typing}</span>
            <TypingDots />
          </>
        ) : (
          <span className="truncate text-muted" title={sub}>
            {sub}
          </span>
        )}
      </span>
      <div className={cx('no-drag', BAR_GROUP, (mobile || inCall) && 'ml-auto')}>
        <IconButton label={t('dm.searchIn')} shortcut={`${MOD}F`} active={searchOpen} onClick={() => setSearch(searchOpen ? null : room.id)}>
          <Search className="size-[18px]" />
        </IconButton>
        {mobile ? null : <RoomThreadsButton roomId={room.id} />}
        {mobile ? null : <PinsButton workspaceId="" roomId={room.id} canManage />}
        {/* Phone (ADR-0073 §1): two icons and «⋯» — the notifications are an item of «⋯». */}
        {mobile ? null : <NotifyButton roomId={room.id} />}
        {/* ADR-0034: the phone left of «⋯»; in this DM's call — «Звонок · 00:42» + «Завершить». */}
        <DmCallSlot roomId={room.id} peerId={peerId} />
        <DmActionsMenu roomId={room.id} notify={mobile} />
      </div>
    </Bar>
  );
}

/**
 * Room notifications (docs/05 «Уведомления», docs/09 item 22): «Как в пространстве» (the
 * default) / all / mentions / nothing, and «Заглушить» for a while or for good. Server-synced
 * across devices; the bell shows the effective state (crossed out while silent).
 */
function NotifyButton({ roomId, className }: { roomId: string; className?: string | undefined }): ReactNode {
  const stored = useRooms((s) => s.notify[roomId]);
  const room = useRooms((s) => s.byId[roomId]);
  const wsId = room?.workspaceId ?? '';
  const wsStored = useRooms((s) => (wsId ? s.wsNotify[wsId] : undefined));
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // «Где настроить» in Settings → Звуки opens this menu (after the settings dialog closes).
  const req = useUi((s) => s.notifyMenuReq);
  const seenReq = useRef(req);
  useEffect(() => {
    if (req === seenReq.current) return;
    seenReq.current = req;
    const id = window.setTimeout(() => {
      setNow(Date.now());
      setOpen(true);
    }, 150);
    return () => window.clearTimeout(id);
  }, [req]);
  const eff = effectiveNotify(
    roomId,
    {
      byId: room ? { [roomId]: room } : {},
      notify: stored ? { [roomId]: stored } : {},
      wsNotify: wsStored ? { [wsId]: wsStored } : {},
    },
    now,
  );
  // Re-evaluate when a temporary mute (of the room or its workspace) runs out: the icon flips back.
  const nextEnd = Math.min(eff.room.mutedUntil ?? Infinity, eff.dm ? Infinity : (eff.workspace.mutedUntil ?? Infinity));
  useEffect(() => {
    if (nextEnd === Infinity) return;
    const id = window.setTimeout(() => setNow(Date.now()), Math.min(nextEnd - Date.now() + 50, 2 ** 31 - 1));
    return () => window.clearTimeout(id);
  }, [nextEnd]);
  const wsLevel = t(LEVEL_LABEL[eff.workspace.level] ?? 'chat.notifyMentions');
  // A DM notifies every message: «Все сообщения» (the default) or «Ничего».
  const options: LevelOption[] = eff.dm
    ? [
        { level: NotificationLevel.INHERIT, label: t('chat.notifyAll') },
        { level: NotificationLevel.NONE, label: t('chat.notifyNone') },
      ]
    : [
        { level: NotificationLevel.INHERIT, label: t('chat.notifyInherit', { level: wsLevel }) },
        { level: NotificationLevel.ALL, label: t('chat.notifyAll') },
        { level: NotificationLevel.MENTIONS, label: t('chat.notifyMentions') },
        { level: NotificationLevel.NONE, label: t('chat.notifyNone') },
      ];
  const value = eff.dm && eff.room.level !== NotificationLevel.NONE ? NotificationLevel.INHERIT : eff.room.level;
  const Icon = eff.quiet ? BellOff : !eff.dm && eff.level === NotificationLevel.ALL ? BellRing : Bell;
  const wsMuted = !eff.dm && eff.workspace.mutedUntil ? eff.workspace.mutedUntil : null;
  const state = eff.room.mutedUntil
    ? mutedText(eff.room.mutedUntil)
    : wsMuted
      ? t('chat.notifyWsMutedUntil', { time: fmt.until(new Date(wsMuted)) })
      : (options.find((o) => o.level === value)?.label ?? '');
  const tip = t('chat.notifyState', { state: state.toLowerCase() });
  return (
    <Dropdown.Root modal={false} open={open} onOpenChange={(v) => {
        setOpen(v);
        if (v) setNow(Date.now());
      }}>
      <Tip label={tip}>
        <Dropdown.Trigger asChild>
          <IconButton tip={false} label={tip} active={open} className={cx(eff.quiet && !open && 'text-faint', className)}>
            <Icon className="size-[18px]" />
          </IconButton>
        </Dropdown.Trigger>
      </Tip>
      <Dropdown.Portal>
        <Dropdown.Content align="end" sideOffset={8} collisionPadding={16} className={menuBox} aria-label={t('chat.notify')}>
          <NotifyMenuItems
            title={t('chat.notify')}
            options={options}
            value={value}
            mutedUntil={eff.room.mutedUntil}
            defaultLevel={NotificationLevel.INHERIT}
            note={wsMuted && !eff.room.mutedUntil ? t('chat.notifyWsMutedUntil', { time: fmt.until(new Date(wsMuted)) }) : undefined}
            onChange={(level, until) => void setRoomNotifications(roomId, level, until)}
          />
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** Topic: one line with ellipsis; click shows the whole text. */
function Topic({ topic }: { topic: string }): ReactNode {
  return (
    <Popover.Root modal={false}>
      <span className="text-faint" aria-hidden>
        •
      </span>
      <Popover.Trigger asChild>
        <button data-header-fill type="button" className="no-drag min-w-0 flex-1 truncate text-left text-body text-muted hover:text-fg" title={topic} aria-label={`${t('chat.topic')}: ${topic}`}>
          {topic}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={8}
          collisionPadding={16}
          className="mat-popover anim-in selectable z-[var(--z-popover)] max-w-[min(480px,calc(100vw-32px))] whitespace-pre-wrap break-words rounded-[var(--radius-card)] px-3 py-2 text-body text-fg"
        >
          {topic}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function PinsButton({ workspaceId, roomId, canManage }: { workspaceId: string; roomId: string; canManage: boolean }): ReactNode {
  const pins = useMessages((s) => s.pins[roomId] ?? NO_PINS);
  const jump = useChatView((s) => s.requestJump);
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen} modal={false}>
      <Tip label={t('chat.pinned')}>
        <Popover.Trigger asChild>
          <IconButton tip={false} label={pins.length ? `${t('chat.pinned')}: ${pins.length}` : t('chat.pinned')} active={open}>
            <Pin className="size-[18px]" />
          </IconButton>
        </Popover.Trigger>
      </Tip>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={8}
          collisionPadding={16}
          aria-label={t('chat.pinned')}
          className="mat-popover dense anim-in z-[var(--z-popover)] flex max-h-[min(480px,70vh)] w-[360px] flex-col overflow-hidden rounded-[var(--radius-panel)]"
        >
          <div className="border-b border-line px-4 py-2.5 text-body font-semibold">{t('chat.pinned')}</div>
          {pins.length === 0 ? (
            <p className="px-4 py-8 text-center text-body text-muted">{t('chat.noPins')}</p>
          ) : (
            <ul className="min-h-0 overflow-y-auto p-1">
              {pins.map((m) => {
                const d = toDate(m.createdAt);
                return (
                  <li key={m.id} className="group flex items-start gap-1 rounded-[var(--radius-row)] hover:bg-hover">
                    <button
                      type="button"
                      className="min-w-0 flex-1 px-3 py-2 text-left"
                      onClick={() => {
                        jump(roomId, m.id);
                        setOpen(false);
                      }}
                    >
                      <span className="flex items-baseline gap-2">
                        <span className="truncate text-body font-semibold">{memberName(workspaceId, m.authorId)}</span>
                        <span className="shrink-0 text-caption text-faint">
                          {fmt.dayLabel(d)}, {fmt.time(d)}
                        </span>
                      </span>
                      <span className="line-clamp-2 text-body text-muted">
                        <PinPreview workspaceId={workspaceId} m={m} />
                      </span>
                    </button>
                    {canManage ? (
                      <IconButton
                        label={t('chat.unpin')}
                        size="sm"
                        className={cx('mr-1 mt-1.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
                        onClick={() => void setPinned(m, false)}
                      >
                        <PinOff className="size-4" />
                      </IconButton>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** A pinned message in the pins list: system text, the message (code monospace) or «Вложение». */
function PinPreview({ workspaceId, m }: { workspaceId: string; m: Message }): ReactNode {
  const sys = systemPreview(m);
  if (sys) return sys;
  const parts = previewPartsOf(workspaceId, m.content, 400);
  return parts.length ? <PreviewRuns parts={parts} /> : m.attachments.length ? t('chat.attachment') : '';
}
