import { BillingState, type PermissionBits, type Room } from '@calaba/protocol';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cx } from '../../components/ui';
import { t } from '../../i18n';
import { can, restrictedPerms, roomPerms } from '../../lib/permissions';
import { openRoom, type OutgoingFile } from '../../services/chat';
import { fittingFiles } from '../../services/uploadLimit';
import { subscribeRooms } from '../../services/gateway';
import { useRooms } from '../../stores/rooms';
import { useSession } from '../../stores/session';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { MEMBERS_COLUMN_MIN, useUi } from '../../stores/ui';
import { useVoice } from '../../stores/voice';
import { useMemberRoles } from '../../stores/workspaces';
import { useBillingState } from '../workspace/billing/BillingPaywall';
import { StatsOverlay } from '../voice/StatsOverlay';
import { StreamArea } from '../voice/StreamArea';
import { MeetingBanner } from '../voice/MeetingBanner';
import { useChatView } from './chatView';
import { useChatSelect } from './chatSelect';
import { SelectionBar } from './SelectionBar';
import { Composer, toOutgoing } from './Composer';
import { MessageList } from './MessageList';
import { DmHeader, RoomHeader } from './RoomHeader';
import { isDm } from '../../stores/dms';
import { isNotes } from '../../stores/notes';
import { NotesHeader } from '../notes/NotesHeader';
import { PinnedBar, SearchPanel } from './RoomPanels';
import { MiniPlayer } from './MediaPlayer';
import { roomLabel } from './roomLabel';
import { useFileDrop } from './useFileDrop';
import { closeThread } from '../../services/threads';
import { BlockedComposer, useDmBlockedPeer } from '../dm/BlockedComposer';
import { ThreadPanel } from './thread/ThreadPanel';
import { useThreadExpanded } from './thread/scope';

/** My rights in a room as the chat shows them (shared by the chat and its thread panel). */
export function useRoomPerms(workspaceId: string, room: Room | undefined): PermissionBits {
  const me = useSession((s) => s.me?.user?.id ?? '');
  const role = useMemberRoles(workspaceId, me);
  // «Тариф не активен» (ADR-0086 amendment): no writing, attaching, video or invitations (UI only).
  const planInactive = useBillingState(workspaceId) === BillingState.LAPSED;
  return useMemo(() => restrictedPerms(roomPerms(role, me, room), planInactive), [role, me, room, planInactive]);
}

/**
 * Staged attachments of a composer: files over the plan's limit are refused, at most 20. `initial`:
 * files to start with (the thread panel's, kept across «Развернуть / Свернуть», CBF-337).
 */
export function useStagedFiles(
  workspaceId: string,
  canAttach: boolean,
  initial?: () => OutgoingFile[],
): { files: OutgoingFile[]; setFiles: (f: OutgoingFile[]) => void; addFiles: (f: File[]) => void } {
  const [files, setFiles] = useState<OutgoingFile[]>(initial ?? []);
  const addFiles = useCallback(
    (list: File[]) => {
      if (!canAttach) return;
      const fit = fittingFiles(workspaceId, list);
      if (fit.length > 0) setFiles((cur) => [...cur, ...fit.map(toOutgoing)].slice(0, 20));
    },
    [canAttach, workspaceId],
  );
  return { files, setFiles, addFiles };
}

export function ChatPane({ workspaceId, roomId }: { workspaceId: string; roomId: string }): ReactNode {
  const room = useRooms((s) => s.byId[roomId]);
  const wide = useMediaQuery(`(min-width: ${MEMBERS_COLUMN_MIN}px)`);
  const toggleColumn = useUi((s) => s.toggleMembers);
  const columnOpen = useUi((s) => s.membersPanel);
  const overlayOpen = useUi((s) => s.membersOverlay);
  const setOverlay = useUi((s) => s.setMembersOverlay);
  // An open thread or «Все треды» holds the right slot (ADR-0192 §8, CBF-337: `thread ?? roomThreads
  // ?? search ?? members`): the members button then shows the members in its place instead of
  // toggling a list nobody sees.
  const threadHere = useUi((s) => s.thread?.roomId === roomId || s.roomThreads === roomId);
  // «Развернуть» (CBF-337): the open thread stands in the feed's place under this header.
  const expanded = useThreadExpanded(roomId);
  const membersOpen = !threadHere && (wide ? columnOpen : overlayOpen);
  const toggleMembers = (): void => {
    if (threadHere) {
      closeThread();
      useUi.getState().openRoomThreads(null);
      if (wide && !columnOpen) toggleColumn();
      if (!wide) setOverlay(true);
      return;
    }
    if (wide) toggleColumn();
    else setOverlay(!overlayOpen);
  };
  const inThisVoice = useVoice((s) => s.roomId === roomId);
  const searchOpen = useChatView((s) => s.searchRoom === roomId);
  // Selection mode (CBF-199): the bar replaces the composer; leaving the room clears it.
  const selecting = useChatSelect((s) => s.roomId === roomId);
  useEffect(
    () => () => {
      if (useChatSelect.getState().roomId === roomId) useChatSelect.getState().clear();
    },
    [roomId],
  );
  // "New messages" marker: the read position at the moment the room was opened.
  const [newMarker] = useState(() => useRooms.getState().readState[roomId] ?? '');
  // PiP keeps clear of the composer: expose its height as --composer-height (docs/08, Layout).
  const sectionRef = useRef<HTMLElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = composerRef.current;
    // Set on the content column: the PiP (inside) and the floating members panel (sibling) use it.
    const host = sectionRef.current?.parentElement;
    if (!el || !host) return;
    const ro = new ResizeObserver(() => host.style.setProperty('--composer-height', `${el.offsetHeight}px`));
    ro.observe(el);
    return () => ro.disconnect();
  });

  useEffect(() => {
    void openRoom(roomId);
    subscribeRooms([roomId]);
  }, [roomId]);

  // The search panel belongs to the room it was opened in; ⌘/Ctrl+F opens it here.
  useEffect(() => {
    const view = useChatView.getState();
    if (view.searchRoom && view.searchRoom !== roomId) view.setSearch(null);
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'f' && !useUi.getState().dialog) {
        e.preventDefault();
        useChatView.getState().setSearch(roomId);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [roomId]);

  const perms = useRoomPerms(workspaceId, room);
  const canAttach = can(perms, 'ATTACH_FILES');

  const { files, setFiles, addFiles } = useStagedFiles(workspaceId, canAttach);
  // An expanded thread takes its own drops (its panel is inside this column then).
  const [dragging, dropHandlers] = useFileDrop(canAttach && !expanded, addFiles);
  // A jump into this room's feed (a pinned message, a search hit, a quote) while the thread covers
  // it: the thread closes and the feed lands on the message (MessageList takes the pending jump).
  const feedJump = useChatView((s) => expanded && s.jump?.roomId === roomId);
  useEffect(() => {
    if (feedJump) closeThread();
  }, [feedJump]);
  // ADR-0154: a DM with a person I blocked shows why I cannot write instead of the composer.
  const blockedPeer = useDmBlockedPeer(roomId);

  if (!room) return <div className="mat-content flex-1" />;

  return (
    <section
      ref={sectionRef}
      // The toast stack centres over this column (lib/toastPlacement.ts).
      data-toast-anchor
      className="mat-content relative flex min-w-0 flex-1 flex-col"
      aria-label={isDm(room) ? roomLabel(room) : room.name}
      {...dropHandlers}
    >
      {isNotes(room) ? (
        <NotesHeader room={room} />
      ) : isDm(room) ? (
        <DmHeader room={room} />
      ) : (
        <RoomHeader workspaceId={workspaceId} room={room} perms={perms} membersOpen={membersOpen} toggleMembers={toggleMembers} />
      )}
      {searchOpen ? <SearchPanel roomId={roomId} /> : expanded ? null : <PinnedBar workspaceId={workspaceId} roomId={roomId} />}

      {isDm(room) || isNotes(room) ? null : <MeetingBanner workspaceId={workspaceId} room={room} perms={perms} />}
      {inThisVoice ? <StreamArea /> : null}
      {inThisVoice ? <StatsOverlay /> : null}

      {expanded ? (
        // The same thread panel in the feed's place (CBF-337): the feed and its composer are not
        // mounted meanwhile (nothing of them decodes or re-renders); the room's draft is kept by drafts.ts.
        <ThreadPanel workspaceId={workspaceId} variant="full" />
      ) : (
        <>
          {/* The mini-player lies over the top of the feed, outside its scroller (docs/09 #57). */}
          <div className="relative flex min-h-0 flex-1 flex-col">
            <MessageList workspaceId={workspaceId} room={room} perms={perms} newMarker={newMarker} />
            <MiniPlayer roomId={roomId} />
          </div>
          {/* Phone layout: the bottom safe-area inset when nothing is below the composer (MobileShell). */}
          <div ref={composerRef} data-testid="composer" className="shrink-0 bg-feed mobile:pb-[var(--composer-safe,0px)]">
            {selecting ? <SelectionBar roomId={roomId} /> : null}
            {/* Hidden, not unmounted, during the selection: the draft and the attachments stay. */}
            <div className={selecting ? 'hidden' : undefined}>
              {blockedPeer ? (
                <BlockedComposer peerId={blockedPeer} />
              ) : (
                <Composer workspaceId={workspaceId} room={room} perms={perms} files={files} setFiles={setFiles} addFiles={addFiles} />
              )}
            </div>
          </div>
        </>
      )}

      {dragging ? (
        <div className={cx('mat-popover pointer-events-none absolute inset-3 z-[var(--z-popover)] grid place-items-center rounded-[var(--radius-panel)] border-2 border-dashed border-accent')}>
          <div className="text-center">
            <div className="text-headline font-semibold">{t('chat.dropHere')}</div>
            <div className="text-muted">{roomLabel(room)}</div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
