import { applyIdentityAccess, identityRoomLocked } from './identity';
import { useIdentity } from '../stores/identity';
import { accessLocked, accessUndecided, billingLocked } from '../features/identity/model';
import {
  ThreadStateSchema,
  VoiceStreamStopReason,
  WorkspaceRole,
  type Birthday,
  type DispatchEvent,
  type Message,
  type WorkspaceSnapshot,
} from '@calaba/protocol';
import { create } from '@bufbuild/protobuf';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { syncTimeZone } from './timezone';
import { log } from '../lib/log';
import { HOME, isDm, useDms } from '../stores/dms';
import { useBoards } from '../stores/boards';
import { useInbox } from '../stores/inbox';
import { messageById, useMessages } from '../stores/messages';
import { useThreads } from '../stores/threads';
import { closeThread, probeThreadState, resyncOpenThread, roomThreadsKey } from './threads';
import { useArchiveView } from '../stores/archiveView';
import { toast, useToasts } from '../stores/toasts';
import { mayMentionAll } from '../lib/permissions';
import { useReadReceipts } from '../stores/readReceipts';
import { useRoomPreviews } from '../stores/roomPreviews';
import { useRooms } from '../stores/rooms';
import { useTempArchive } from '../stores/tempArchive';
import { useTyping } from '../stores/typing';
import { myUserId, useSession } from '../stores/session';
import { activeRoomId, followVoiceChat, threadDraftKey, useUi } from '../stores/ui';
import { streamCoversChat, useVoice } from '../stores/voice';
import { useStreamFullscreen } from '../features/voice/fullscreen';
import { isGuest, rolesOf, useWorkspaces } from '../stores/workspaces';
import { resyncLoadedRooms, resyncPins, retryFailedLoads } from './chat';
import { resyncGateway } from './gateway';
import { queryClient } from '../lib/queryClient';
import { onRoomConversation, resyncConversations } from '../features/conversations/events';
import { onRecordingCardUpdate } from '../lib/recordingTranscriptCache';
import './users';
import { bansKey, deactivatedKey, formerMembersKey } from '../lib/moderation';
import { isBlocked, useBlocks } from '../stores/blocks';
import { loadBlockedUsers } from './blocks';
import { onReportEvent } from './reports';
import { applyDm, applyDmState, refreshDmPreview, refreshDms, refreshRoomPreview } from './dms';
import { applyShelf, applyShelves, dropShelf } from './notes';
import { useNotes } from '../stores/notes';
import { loadMentions } from './mentions';
import { mentionsMe, onIncomingMessage, onThreadReply } from './notify';
import { mentionRolesOfMe } from '../lib/mentions';
import { achievementForMe } from '../lib/achievements';
import { invalidateCatalog, invalidateMemberAchievements } from '../lib/achievementCatalog';
import { applyUserSettings } from './profile';
import { onBillingUpdate, onWorkspaceBilling, resyncBilling } from './billing';
import { applyStickerEvent } from './stickers';
import { applyBotEvent } from './bots';
import { useBots } from '../stores/bots';
import { voice } from './voice';
import { onCallRing, onCallState, onReadyCall } from './call';
import { resumeVoiceAfterReady } from './resumeVoice';
import { checkWebVersion } from './webVersion';
import { loadOfficeCaps } from '../features/disk/office/loadCaps';
import { applySnapshotRecordings, dropRecordings, onRoomRecording, resetRecordings } from './recording';
import { applySnapshotSipCalls, dropSipCalls, onSipCallUpdate, resetSipCalls } from './sip';
import { onSipInboundRing } from './sipInbound';
import { applySnapshotSipMissed, dropSipMissed, onJournalEntry, onSipMissedChanged, resetSipMissed } from './sipJournal';
import { activeCallsKey, coalescer } from '../lib/sipPbx';
import { t } from '../i18n';
import { dropStaleWorkspaceBackground } from './cameraBackground';
import { applySnapshotSounds, useSounds } from '../stores/sounds';
import { applySnapshotApps, useWebApps } from '../stores/webApps';
import { applyAppDelete, applyAppUpsert, onMyRoleChanged } from './webApps';
import { onSoundPlay } from './soundboard';
import {
  applySnapshotEvents,
  dropWorkspaceEvents,
  onCalendarReady,
  onEventCreate,
  onEventDelete,
  onEventReminder,
  onEventRsvp,
  onEventUpdate,
  onRoomEventActive,
  onRoomEventEnded,
} from './calendar';
import { onCommentDelete, onCommentUpsert } from './eventComments';
import { useEventComments } from '../stores/eventComments';
import { applyReadyAdmissions, onAdmissionEvent } from '../features/guests/services/admissions';
import { applyBoardEvent, applySnapshotBoards, applyTasksRead, dropWorkspaceBoards, onBoardsReady, restoreTaskRooms } from './boards';
import { onDiskItemRemove, onDiskItemUpsert, onWorkspaceStorage } from './disk';
import { useDisk } from '../stores/disk';
import { onWikiPageNotice, onWikiPageRemove, onWikiSubscribersUpdate, onWikiPageUpsert } from './wiki';
import { onCanvasItemRemove, onCanvasItemUpsert, resyncCanvasTree } from './canvas';
import { forgetWikiComments, onWikiPageCommentNotice, onWikiPageCommentsUpdate, resyncWikiComments } from './wikiComments';
import { onCanvasCommentDelete, onCanvasCommentMention, onCanvasCommentUpsert, resyncCanvasComments } from './canvasComments';
import { restoreSectionOnBoot } from '../features/shell/sectionNav';
import { armNavHistory } from './navHistory';
import { useCanvas } from '../stores/canvas';
import { useWiki } from '../stores/wiki';
import { useWikiTemplates } from '../stores/wikiTemplates';
import { applyAutomationEvent } from './automations';
import { isTaskRoom } from '../stores/rooms';
import { onRoomArchived } from '../lib/api/client';
import { isTempRoom } from '../lib/tempRooms';
import { roomClosedToast } from './roomClosed';
import { settingsRouteSection } from '../features/mcp/model';

/** «печатает» lives 5 s after the last TYPING_START: senders repeat it every 3 s while typing (services/chat.ts), so a stuck indicator (a lost stop, a closed tab) fades fast (docs/09 #64). */
export const TYPING_MS = 5000;

/**
 * Web `/admin` (ADR-0024): a superadmin gets «Администрирование» open once READY is in; anyone
 * else lands on the app at `/` (the page does not exist for them).
 */
function openAdminRoute(superadmin: boolean): void {
  if (import.meta.env.VITE_PLATFORM !== 'web' || typeof location === 'undefined' || location.pathname !== '/admin') return;
  if (superadmin) {
    if (useUi.getState().dialog?.kind !== 'admin') useUi.getState().openDialog({ kind: 'admin' });
    return;
  }
  try {
    history.replaceState(null, '', '/');
  } catch {
    // not fatal
  }
}

/**
 * Web `/settings/<section>` (CBF-183: the server sends a browser opening the MCP address `/mcp`
 * to `/settings/mcp`): the settings open on that section once READY is in; the address becomes `/`.
 */
function openSettingsRoute(): void {
  if (import.meta.env.VITE_PLATFORM !== 'web' || typeof location === 'undefined') return;
  const section = settingsRouteSection(location.pathname);
  if (!section) return;
  try {
    history.replaceState(null, '', '/');
  } catch {
    // not fatal
  }
  useUi.getState().openDialog({ kind: 'settings', tab: section });
}

/** Applies one gateway DISPATCH event to the stores. */
/**
 * ROOM_DELETE: deleted, or hidden from me by a role / override change — or a temporary room closed
 * (ADR-0044: deleted, expired, or found archived by a 410). Its participants are no longer «in
 * voice» for me (the server stops sending their states for a room I cannot see); the chat falls
 * back to the workspace's default room (AppShell). A temporary room I was in (voice or its open
 * chat) says «Комната закрыта».
 */
export function removeRoom(workspaceId: string, roomId: string): void {
  const room = useRooms.getState().byId[roomId];
  const ui = useUi.getState();
  const inVoice = voice.currentRoomId === roomId;
  if (room && isTempRoom(room) && (inVoice || (ui.activeWorkspaceId === workspaceId && ui.lastRoom[workspaceId] === roomId))) roomClosedToast(roomId);
  useRooms.getState().remove(roomId);
  // A temporary room closed: it is in the archive now (a loaded list refetches).
  if (room && isTempRoom(room)) useTempArchive.getState().refresh(workspaceId);
  useWorkspaces.getState().clearRoomVoice(workspaceId, roomId);
  useMessages.getState().unload(roomId);
  useRoomPreviews.getState().drop([roomId]);
  dropRecordings((r) => r === roomId);
  dropSipCalls((r) => r === roomId);
  useInbox.getState().removeRooms((id) => id !== roomId);
  if (inVoice) void voice.leave();
  // Parked by a phone call (ADR-0133): not to be resumed into a room that is gone.
  if (useVoice.getState().parked?.roomId === roomId) voice.leaveParked();
}

// A request about a live room answered 410 ROOM_ARCHIVED (a temporary room closed meanwhile, the
// event missed): drop it like ROOM_DELETE. The archive view reads such rooms on purpose — they are
// not in the live list, so nothing happens there.
onRoomArchived((roomId) => {
  const room = useRooms.getState().byId[roomId];
  if (room) removeRoom(room.workspaceId, roomId);
});

// The live calls (ADR-0128, «Недавние» → «Сейчас»): re-read only if the list is open and the window is
// seen; hidden — just stale, refetched on focus / remount. A busy exchange's bursts: one re-read a second.
const callsChanged = coalescer((ws) => {
  const refetchType = document.hidden ? 'none' : 'active';
  void queryClient.invalidateQueries({ queryKey: activeCallsKey(ws), refetchType });
}, 1000);

export function applyDispatch(ev: DispatchEvent): void {
  const e = ev.event;
  if (e.value && e.case !== 'ready' && e.case !== 'workspaceIdentityAccessUpdate') {
    const value = e.value;
    if ('workspaceId' in value && typeof value.workspaceId === 'string') {
      const access = useIdentity.getState().access[value.workspaceId];
      // BILLING_UPDATE (content-free) still reaches the owner of a workspace closed for unpaid
      // billing: the paywall refreshes after a payment (ADR-0080 §12).
      if (accessLocked(access) && !(e.case === 'billingUpdate' && billingLocked(access))) return;
    }
    if ('roomId' in value && typeof value.roomId === 'string' && identityRoomLocked(value.roomId)) return;
  }
  switch (e.case) {
    case 'workspaceIdentityAccessUpdate': {
      if (e.value.sessionId === useSession.getState().sessionId && e.value.access && !accessUndecided(e.value.access)) {
        applyIdentityAccess(e.value.access);
        // A pending workspace (board #145) that turned out locked: the lock screen, not «connecting».
        // An ALLOWED update is followed by its WORKSPACE_CREATE, which settles it.
        if (accessLocked(e.value.access)) useWorkspaces.getState().settlePending(e.value.access.workspaceId);
      }
      break;
    }
    case 'ready': {
      const r = e.value;
      const ws = useWorkspaces.getState();
      const rooms = useRooms.getState();
      // A READY can follow a fresh IDENTIFY while the UI is up (server deploy →
      // INVALID_SESSION{resumable:false}). Rebuild workspaces/rooms synchronously (React batches
      // it: no empty frame), keep what READY doesn't carry (live counters of rooms without a
      // read state) and keep the loaded message windows, resyncing them from the API instead of
      // clearing the chat.
      const prevUnread = rooms.unread;
      const prevMentions = rooms.mentions;
      for (const access of r.identityAccess) applyIdentityAccess(access);
      // ADR-0166: a pending workspace we were showing (its access check is undecided — a database
      // stall) stays on screen as it was, stale, until its WORKSPACE_CREATE settles it.
      const stale = holdStale(r.pendingWorkspaceIds);
      ws.reset();
      // Board #145: left out of this READY while their lease was pending — still mine, kept
      // selected (under the name we knew) and shown as connecting until the server settles them.
      ws.setPending(Object.fromEntries(r.pendingWorkspaceIds.map((id) => [id, ws.byId[id]?.ws.name ?? ''])));
      holdPending(r.pendingWorkspaceIds.length > 0);
      rooms.reset();
      useSounds.getState().reset();
      useWebApps.getState().reset();
      // Meeting comments missed while away (ADR-0104): an open card refetches its thread.
      useEventComments.getState().reset();
      // Canvas comments missed while away (ADR-0127 wave 4): the held canvases read theirs again.
      resyncCanvasComments();
      // Wiki comments missed while away (CBF-302): the held pages read theirs again.
      resyncWikiComments();
      // The canvas tree and the open canvas' bits likewise (docs/09, 2026-10-21 (б)).
      resyncCanvasTree();
      // Read receipts (docs/09 #92): workspace rooms here, DMs with their summaries (applyDm).
      useReadReceipts.getState().reset();
      useReadReceipts.getState().setFrom(r.readReceiptsFrom); // ADR-0140: no ticks before it
      useBots.getState().setMine(r.myBotIds); // ADR-0151: my bots' tasks are mine for author rights
      for (const pr of r.peerReads) useReadReceipts.getState().set(pr.roomId, pr.lastReadMessageId);
      rooms.setNotifyAll(r.notificationSettings);
      rooms.setWsNotifyAll(r.workspaceNotificationSettings);
      for (const snap of r.workspaces) {
        ws.applySnapshot(snap);
        rooms.upsertMany(snap.rooms);
        for (const room of snap.rooms) if (room.lastMessageId) rooms.setLastMessage(room.id, room.lastMessageId);
        applySnapshotExtras(snap);
        applySnapshotSounds(snap);
        applySnapshotApps(snap);
        applySnapshotBoards(snap);
      }
      stale();
      // Room list previews (ADR-0073 §5): one set for all the workspaces.
      useRoomPreviews.getState().setAll(r.workspaces);
      // Task rooms (ADR-0042) are not in READY: the open ones come back before stale windows go.
      restoreTaskRooms();
      // DMs (ADR-0020): rooms without a workspace; their read states are in read_states below.
      for (const dm of r.dms) applyDm(dm, false);
      useDms.getState().setAll(r.dms);
      // Notes shelves (ADR-0039): rooms without a workspace, opened in «Личные».
      applyShelves(r.notes);
      // Unread / mention counters come with the read states (server-counted, so missed
      // messages and mentions are included — review M12/N7); the client keeps them from here.
      for (const rs of r.readStates) {
        rooms.setRead(rs.roomId, rs.lastReadMessageId);
        rooms.setCounts(rs.roomId, rs.unreadCount, rs.mentionCount);
      }
      const alive = useRooms.getState().byId;
      useInbox.getState().removeRooms((id) => id in alive);
      // READY lists every visible room (never read: empty marker, counters since joining); an
      // older server may skip unread rooms — their live counters stay.
      const listed = new Set(r.readStates.map((rs) => rs.roomId));
      const carry = (m: Record<string, number>): Record<string, number> =>
        Object.fromEntries(Object.entries(m).filter(([id]) => id in alive && !listed.has(id)));
      useRooms.setState((st) => ({ unread: { ...carry(prevUnread), ...st.unread }, mentions: { ...carry(prevMentions), ...st.mentions } }));
      void loadMentions(); // the inbox list: mentions missed while disconnected
      void loadBlockedUsers(); // ADR-0154: blocks made on another device while away
      // Threads (ADR-0192) before the loaded rooms are read again: their pages ask for `threads=1`.
      if (useSession.getState().threadsEnabled !== r.threadsEnabled) useSession.getState().set({ threadsEnabled: r.threadsEnabled });
      useThreads.getState().setStates(r.threadStates);
      resyncOpenThread();
      const msgs = useMessages.getState();
      // The history of an archived temporary room (ADR-0044) is read outside the live store: it
      // stays open and is resynced like any loaded window (#48).
      const archived = useArchiveView.getState().room?.id;
      for (const id of Object.keys(msgs.rooms)) if (!(id in alive) && id !== archived) msgs.unload(id);
      void resyncLoadedRooms();
      void retryFailedLoads(); // a room left on «Не удалось загрузить» (docs/09 #146)
      void resyncPins();
      // Recordings (ADR-0025): the server's state replaces ours (REC, «Остановить запись»).
      resetRecordings(r.workspaces);
      // Telephony (ADR-0046): the rooms' live phone lines.
      resetSipCalls(r.workspaces);
      // «Телефония» (ADR-0137): my missed calls of each workspace (the rail / tab badge).
      resetSipMissed(r.workspaces);
      useSession.getState().set({
        me: r.me ?? null,
        planContact: r.planContact,
        emailVerificationOptional: r.emailVerificationOptional,
        emailInvitePending: r.emailInvitePending,
        billingSelfServe: r.billingSelfServe,
        maxFileMb: r.maxFileMb,
        ready: true,
      });
      if (r.me?.settings) applyUserSettings(r.me.settings);
      syncTimeZone(r.me);
      ensureActiveWorkspace();
      // The first READY of this page: back on the section the workspace was left on (ADR-0074 §1).
      restoreSectionOnBoot();
      // From here every change of place is a step of the ‹ › history (board #113).
      armNavHistory();
      // Calendar (ADR-0038): rooms' active meetings, listed months again, today's count, a pending /e/<id>.
      onCalendarReady(r.workspaces);
      // Boards (ADR-0042): loaded boards and the open task reloaded, a pending /b/ or /t/ link.
      onBoardsReady();
      // Guest admission (ADR-0040): knocks I decide, my own waiting screen.
      applyReadyAdmissions(r);
      dropStaleWorkspaceBackground();
      openAdminRoute(r.me?.isSuperadmin === true);
      openSettingsRoute();
      // After a reconnect the server's record of this device and LiveKit may disagree (docs/09 #71).
      voice.checkSeat();
      // My mic / deafen intent may not have reached the server while away (ADR-0134).
      voice.onGatewayBack();
      // ADR-0034: the ringing / in-call UI as the server has it now.
      onReadyCall(r.call);
      // The first READY after a restart for an update: back into the same room / call (docs/09 #126).
      resumeVoiceAfterReady(r.call);
      // Web: a server newer than this bundle → «Обновить страницу» (docs/09 #125).
      void checkWebVersion();
      // The office editor (ADR-0143): on / off and the format map, as this server has them now.
      void loadOfficeCaps();
      // «Переговоры» (ADR-0200 §7): a hidden remark's event may have been missed while away.
      resyncConversations();
      // Balance billing (ADR-0080): a BILLING_UPDATE may have been missed while away.
      resyncBilling(new Set(r.workspaces.map((w) => w.workspace?.id ?? '')));
      return;
    }
    case 'resumed':
      log.info(`gateway resumed, replayed ${e.value.replayed}`);
      voice.checkSeat();
      voice.onGatewayBack();
      void retryFailedLoads(); // a room left on «Не удалось загрузить» (docs/09 #146)
      return;
    case 'workspaceCreate': {
      const snap = e.value.snapshot;
      if (!snap) return;
      // A workspace kept stale through a pending READY (ADR-0166): its rooms deleted meanwhile go.
      const settled = snap.workspace?.id ?? '';
      if (staleHeld.delete(settled)) {
        const live = new Set(snap.rooms.map((room) => room.id));
        for (const room of Object.values(useRooms.getState().byId))
          if (room.workspaceId === settled && !live.has(room.id)) removeRoom(settled, room.id);
        void resyncLoadedRooms(); // its loaded chats missed their events meanwhile
      }
      useWorkspaces.getState().applySnapshot(snap);
      useRooms.getState().upsertMany(snap.rooms);
      for (const room of snap.rooms) if (room.lastMessageId) useRooms.getState().setLastMessage(room.id, room.lastMessageId);
      useRoomPreviews.getState().applySnapshot(snap);
      applySnapshotExtras(snap);
      applySnapshotSounds(snap);
      applySnapshotApps(snap);
      applySnapshotRecordings(snap);
      applySnapshotSipCalls(snap);
      applySnapshotSipMissed(snap);
      applySnapshotEvents(snap);
      applySnapshotBoards(snap);
      ensureActiveWorkspace();
      return;
    }
    // Boards (ADR-0042, events 75–81); board categories and task checklists (ADR-0058, 87–91).
    case 'boardCreate':
    case 'boardUpdate':
    case 'boardDelete':
    case 'taskCreate':
    case 'taskUpdate':
    case 'taskDelete':
    case 'taskActivity':
    case 'boardCategoryCreate':
    case 'boardCategoryUpdate':
    case 'boardCategoryDelete':
    case 'taskChecklistUpdate':
    case 'taskChecklistDelete':
    case 'boardFavoriteUpdate': // CBF-242: my star, from another device
    case 'boardHiddenUpdate': // ADR-0180: a board I hid, from another device
    case 'boardPlacementUpdate': // ADR-0180: where I put boards, from another device
    case 'boardProjectDocumentsUpdate': // CBF-293: a project's documents changed (the whole list)
      applyBoardEvent(e);
      return;
    // Board automations and Git links (ADR-0060, events 92–94).
    case 'boardRuleUpdate':
    case 'boardRuleDelete':
    case 'taskGitLinksUpdate':
      applyAutomationEvent(e);
      return;
    case 'dmCreate':
      if (e.value.dm) applyDm(e.value.dm, true);
      return;
    case 'notesCreate':
    case 'notesUpdate':
      if (e.value.shelf) applyShelf(e.value.shelf);
      return;
    case 'notesDelete':
      dropShelf(e.value.roomId);
      return;
    case 'dmStateUpdate':
      applyDmState(e.value.roomId, e.value.archivedAt ? timestampMs(e.value.archivedAt) : 0, e.value.clearedBeforeMessageId);
      return;
    case 'workspaceUpdate':
      if (e.value.workspace) {
        const usedBefore = useWorkspaces.getState().byId[e.value.workspace.id]?.ws.storageUsedBytes;
        useWorkspaces.getState().updateWorkspace(e.value.workspace);
        // The Disk's storage meter (ADR-0094 §6) follows the workspace's usage.
        if (usedBefore !== e.value.workspace.storageUsedBytes) onWorkspaceStorage(e.value.workspace.id);
        onWorkspaceBilling(e.value.workspace);
        // «Тариф не активен» starts / ends live: the stream / camera buttons of my call follow.
        if (e.value.workspace.id === useVoice.getState().workspaceId) voice.refreshRights();
      }
      return;
    // Disk (ADR-0094 §7): the open listing follows; a hidden section drops its stale lists.
    case 'diskItemUpsert':
      onDiskItemUpsert(e.value);
      return;
    case 'diskItemRemove':
      onDiskItemRemove(e.value);
      return;
    // Wiki (ADR-0096 §8): the tree's structure follows; the content only through /sync.
    case 'wikiPageUpsert':
      onWikiPageUpsert(e.value);
      return;
    case 'wikiPageRemove':
      onWikiPageRemove(e.value);
      forgetWikiComments(e.value.pageId);
      return;
    // Wiki comments (CBF-302): only for pages whose comments are held; the notice to me.
    case 'wikiPageCommentsUpdate':
      onWikiPageCommentsUpdate(e.value);
      return;
    case 'wikiPageCommentNotice':
      onWikiPageCommentNotice(e.value);
      return;
    // CBF-303: the subscribers of an open page changed; my wiki notice (live).
    case 'wikiPageSubscribersUpdate':
      onWikiSubscribersUpdate(e.value);
      return;
    case 'wikiPageNotice':
      onWikiPageNotice(e.value);
      return;
    // Canvas (ADR-0126 §6): the tree's structure follows; the content only through /sync.
    case 'canvasItemUpsert':
      onCanvasItemUpsert(e.value);
      return;
    case 'canvasItemRemove':
      onCanvasItemRemove(e.value);
      return;
    // Canvas comments (ADR-0127 wave 4): only for canvases whose comments are held; the @mention notice.
    case 'canvasCommentUpsert':
      onCanvasCommentUpsert(e.value);
      return;
    case 'canvasCommentDelete':
      onCanvasCommentDelete(e.value);
      return;
    case 'canvasCommentMention':
      onCanvasCommentMention(e.value);
      return;
    case 'billingUpdate':
      onBillingUpdate(e.value.workspaceId, e.value.revision);
      return;
    case 'workspaceDelete': {
      const id = e.value.workspaceId;
      // ADR-0197: my access was disabled — say so plainly (not a ban); other workspaces stay.
      if (e.value.deactivated) {
        const name = useWorkspaces.getState().byId[id]?.ws.name;
        if (name) useToasts.getState().push('info', t('deactivate.notice', { name }), undefined, 15_000);
      }
      staleHeld.delete(id);
      useRoomPreviews.getState().drop(Object.values(useRooms.getState().byId).flatMap((r) => (r.workspaceId === id ? [r.id] : [])));
      useWorkspaces.getState().remove(id);
      useRooms.getState().removeWorkspace(id);
      useSounds.getState().dropWorkspace(id);
      useWebApps.getState().dropWorkspace(id);
      dropRecordings((_room, rec) => rec.workspaceId === id);
      dropSipCalls((_room, c) => c.workspaceId === id);
      dropSipMissed(id);
      dropWorkspaceEvents(id);
      dropWorkspaceBoards(id);
      useDisk.getState().dropWorkspace(id);
      useWiki.getState().dropWorkspace(id);
      useWikiTemplates.getState().dropWorkspace(id);
      useCanvas.getState().dropWorkspace(id);
      if (useVoice.getState().workspaceId === id) void voice.leave();
      if (useVoice.getState().parked?.workspaceId === id) voice.leaveParked(); // ADR-0133
      if (useUi.getState().activeWorkspaceId === id) useUi.getState().setWorkspace(null);
      ensureActiveWorkspace();
      dropStaleWorkspaceBackground();
      return;
    }
    case 'workspaceMemberAdd':
    case 'workspaceMemberUpdate':
      if (e.value.member) {
        const m = e.value.member;
        // ADR-0061: the live achievements of a member changed → an open profile reloads them.
        const before = useWorkspaces.getState().byId[m.workspaceId]?.members[m.user?.id ?? '']?.achievementCount;
        useWorkspaces.getState().upsertMember(m);
        if (before !== undefined && before !== m.achievementCount && m.user) invalidateMemberAchievements(m.workspaceId, m.user.id);
        // A bot joined (ADR-0031): the rooms' command hints may have grown.
        if (m.user?.isBot) useBots.getState().dropCommands();
        // My roles changed (ADR-0026): the entry's built-in role (admin UI) and my call's
        // stream / camera buttons follow.
        if (m.user?.id === myUserId()) {
          if (m.role) {
            // Web apps (ADR-0050): not for guests — a promotion loads them, a demotion drops them.
            const was = useWorkspaces.getState().byId[m.workspaceId]?.role;
            if (was !== undefined) onMyRoleChanged(m.workspaceId, was === WorkspaceRole.GUEST, m.role === WorkspaceRole.GUEST);
            useWorkspaces.getState().setMyRole(m.workspaceId, m.role);
          }
          voice.refreshRights();
        }
      }
      return;
    // Workspace roles (ADR-0026): permissions are recomputed from the store on render; room
    // visibility changes arrive as ROOM_CREATE / ROOM_DELETE from the server.
    case 'roleCreate':
    case 'roleUpdate':
      if (e.value.role) useWorkspaces.getState().upsertRole(e.value.role);
      voice.refreshRights();
      return;
    case 'roleDelete':
      useWorkspaces.getState().removeRole(e.value.workspaceId, e.value.roleId);
      voice.refreshRights();
      return;
    // Member badges (docs/09 #82): members lose a deleted badge by WORKSPACE_MEMBER_UPDATE first.
    case 'badgeCreate':
    case 'badgeUpdate':
      if (e.value.badge) useWorkspaces.getState().upsertBadge(e.value.badge);
      return;
    case 'badgeDelete':
      useWorkspaces.getState().removeBadge(e.value.workspaceId, e.value.badgeId);
      return;
    // Departments (ADR-0174): the whole list; members that lost a deleted one came just before.
    case 'workspaceDepartmentsUpdate':
      useWorkspaces.getState().setDepartments(e.value.workspaceId, e.value.departments);
      return;
    // The workspace's achievement catalog changed (ADR-0061 amendment 1): mounted users refetch
    // it (ETag → usually 304), the rest of the cache turns stale.
    case 'workspaceAchievementsUpdate':
      invalidateCatalog(e.value.workspaceId);
      return;
    // Camera backgrounds of the workspace (ADR-0035 addendum): a deleted chosen one resets to «Нет».
    case 'backgroundCreate':
    case 'backgroundUpdate':
      if (e.value.background) useWorkspaces.getState().upsertBackground(e.value.background);
      return;
    case 'backgroundDelete':
      useWorkspaces.getState().removeBackground(e.value.workspaceId, e.value.backgroundId);
      dropStaleWorkspaceBackground();
      return;
    // Soundboard (ADR-0036): the library of the workspace; SOUND_PLAY only reaches the call.
    case 'soundCreate':
    case 'soundUpdate':
      if (e.value.sound) useSounds.getState().upsert(e.value.sound);
      return;
    case 'soundDelete':
      useSounds.getState().remove(e.value.workspaceId, e.value.soundId);
      return;
    // Web apps of the workspace (ADR-0050); guests and bots get none of these.
    case 'workspaceAppUpsert':
      if (e.value.app) applyAppUpsert(e.value.app);
      return;
    case 'workspaceAppDelete':
      applyAppDelete(e.value.workspaceId, e.value.appId);
      return;
    case 'soundPlay':
      onSoundPlay(e.value);
      return;
    case 'workspaceMemberRemove':
      if (useWorkspaces.getState().users[e.value.userId]?.isBot) useBots.getState().dropCommands();
      useWorkspaces.getState().removeMember(e.value.workspaceId, e.value.userId, e.value.former);
      void queryClient.invalidateQueries({ queryKey: ['former-members', e.value.workspaceId] });
      return;
    // Report and block users (ADR-0154).
    case 'userBlocksUpdate':
      useBlocks.getState().setOne(e.value.userId, e.value.blocked);
      return;
    // The inbox ✕ on any of my devices (CBF-155, ADR-0163).
    // Tasks read on any of my devices (ADR-0176): «Прочитать всё», MCP inbox read=.
    // Wiki notices read with them (CBF-303).
    case 'inboxRead':
      applyTasksRead(e.value.taskIds);
      useInbox.getState().readWiki(e.value.all ? 'all' : e.value.wikiPageIds);
      return;
    case 'inboxDismiss':
      useInbox.getState().dismiss([...e.value.messageIds, ...e.value.noticeIds, ...e.value.wikiNoticeIds]);
      // The ✕ of a «Недавние» row: the task's notices are gone for good (CBF-179).
      for (const id of e.value.taskIds) {
        useInbox.getState().removeTask(id);
        useBoards.getState().dropRecent(id);
      }
      return;
    case 'workspaceReportCreate':
    case 'workspaceReportUpdate':
      if (e.value.report) onReportEvent(e.value.report, e.case === 'workspaceReportCreate');
      return;
    case 'workspaceBanAdd':
    case 'workspaceBanRemove': {
      // Owner / admins only (docs/09 #32): «Забаненные» refetches if it is open or cached.
      const wsId = e.case === 'workspaceBanAdd' ? (e.value.ban?.workspaceId ?? '') : e.value.workspaceId;
      void queryClient.invalidateQueries({ queryKey: bansKey(wsId) });
      return;
    }
    case 'workspaceDeactivationAdd':
    case 'workspaceDeactivationRemove': {
      // Owner / admins only (ADR-0197): «Отключённые» and «Бывшие» refetch if open or cached.
      const wsId = e.case === 'workspaceDeactivationAdd' ? (e.value.deactivation?.workspaceId ?? '') : e.value.workspaceId;
      void queryClient.invalidateQueries({ queryKey: deactivatedKey(wsId) });
      void queryClient.invalidateQueries({ queryKey: formerMembersKey(wsId) });
      return;
    }
    case 'roomCreate':
    case 'roomUpdate':
      if (e.value.room) {
        useRooms.getState().upsert(e.value.room);
        if (e.case === 'roomCreate') useTempArchive.getState().drop(e.value.room.id); // restored / made permanent
        if (e.value.room.id === voice.currentRoomId) voice.refreshRights();
      }
      return;
    case 'roomDelete':
      removeRoom(e.value.workspaceId, e.value.roomId);
      return;
    case 'roomPermissionsUpdate':
      useRooms.getState().setOverrides(e.value.roomId, e.value.permissions);
      if (e.value.roomId === voice.currentRoomId) voice.refreshRights();
      return;
    case 'messageCreate':
      if (e.value.message) onMessage(e.value.message, e.value.workspaceId);
      return;
    case 'messageUpdate':
      if (e.value.message) {
        useMessages.getState().upsert(e.value.message);
        // A root's or a broadcast reply's edit also reaches its thread window (one object by id).
        if (e.value.message.threadRootId) useThreads.getState().upsert(e.value.message);
        else useThreads.getState().updateRoot(e.value.message);
        useDms.getState().onChanged(e.value.message.roomId, e.value.message.id, e.value.message);
        useNotes.getState().onChanged(e.value.message.roomId, e.value.message.id, e.value.message);
        useRoomPreviews.getState().onChanged(e.value.message.roomId, e.value.message.id, e.value.message);
        onMessageEdited(e.value.message, e.value.workspaceId);
        onRecordingCardUpdate(e.value.message); // a deleted or re-run recording ends its kept transcript
      }
      return;
    case 'messageDelete': {
      const { roomId, messageId } = e.value;
      // Only messages of others count: my own move the read marker past them, so an unread one
      // is someone else's. The inbox holds the mentions of me.
      // Every DM message counts as a mention (docs/05, «Личные сообщения»).
      const mention = isDm(useRooms.getState().byId[roomId]) || useInbox.getState().items.some((m) => m.id === messageId);
      useRooms.getState().removeUnread(roomId, messageId, mention);
      // ADR-0192: a deleted root whose thread lives on stays as its placeholder.
      if (e.value.threadKept) {
        useMessages.getState().tombstone(roomId, messageId);
        useThreads.getState().tombstoneRoot(messageId);
      } else {
        useMessages.getState().remove(roomId, messageId);
        onThreadGone(messageId);
      }
      useInbox.getState().remove(messageId);
      useDms.getState().onChanged(roomId, messageId, null);
      useNotes.getState().onChanged(roomId, messageId, null);
      if ((useDms.getState().byRoom[roomId] || useNotes.getState().byRoom[roomId]) && previewUnknown(roomId)) void refreshDmPreview(roomId);
      // A workspace room's previewed message (ADR-0073 §5): the next newest one is fetched lazily.
      if (useRoomPreviews.getState().preview[roomId]?.messageId === messageId) {
        useRoomPreviews.getState().onChanged(roomId, messageId, null);
        void refreshRoomPreview(roomId);
      }
      return;
    }
    case 'messageReactionAdd':
    case 'messageReactionRemove': {
      const r = e.value;
      const add = e.case === 'messageReactionAdd';
      // A reply outside the feed (thread_root_id set) is only in its thread's window (ADR-0192 §3).
      if (!r.threadRootId) useMessages.getState().applyReaction(r.roomId, r.messageId, r.emoji, add, r.userId === myUserId());
      useThreads.getState().applyReaction(r.messageId, r.emoji, add, r.userId === myUserId());
      return;
    }
    case 'typingStart': {
      const { roomId, userId, threadRootId } = e.value;
      if (userId === myUserId()) return;
      // Typing in a thread is kept under `room:root` (threadDraftKey), apart from the room's.
      const key = threadRootId ? threadDraftKey(roomId, threadRootId) : roomId;
      // Local receive time, not the server timestamp: with the server clock ahead, `until` was
      // later than the local timer and the entry was never dropped (review N8).
      const until = Date.now() + TYPING_MS;
      useTyping.getState().set(key, userId, until);
      window.setTimeout(() => useTyping.getState().expire(key, userId), until - Date.now() + 50);
      return;
    }
    case 'threadUpdate': {
      // ADR-0192 §8: one parent row of the feed (if loaded) and the thread window's root; nothing else.
      const { roomId, rootId, thread } = e.value;
      const th = useThreads.getState();
      const known = th.byRoot[rootId]?.root?.thread ?? messageById(useMessages.getState(), roomId, rootId)?.thread;
      // `subscribed` is relative to me and false in events: the known value stays.
      const summary = thread && known?.subscribed ? { ...thread, subscribed: true } : thread;
      useMessages.getState().patchThread(roomId, rootId, summary);
      th.patchSummary(rootId, summary);
      // «Все треды» of this room on screen (CBF-337): read again, coalesced; nothing when it is closed.
      if (useUi.getState().roomThreads === roomId) roomThreadsChanged(roomId);
      if (!thread) {
        // The thread is gone: its state (and its «Треды» unread) goes too (ADR-0192 §3).
        th.dropState(rootId);
        onThreadGone(rootId);
      }
      return;
    }
    case 'threadMessageCreate':
      if (e.value.message) onThreadMessage(e.value.message, e.value.workspaceId, e.value.subscribed);
      return;
    case 'threadMessageUpdate':
      if (e.value.message) useThreads.getState().upsert(e.value.message);
      return;
    case 'threadMessageDelete':
      useThreads.getState().remove(e.value.rootId, e.value.messageId);
      useInbox.getState().remove(e.value.messageId);
      return;
    case 'threadStateUpdate': {
      const st = e.value.state;
      if (!st) return;
      const was = useThreads.getState().state[st.rootId];
      useThreads.getState().setState(st);
      // Followed / unfollowed elsewhere: an open «Треды» list gains / loses the thread.
      if (was?.subscribed !== st.subscribed) refreshThreadsList();
      return;
    }
    case 'presenceUpdate':
      if (e.value.presence) useWorkspaces.getState().setPresence(e.value.presence);
      return;
    case 'categoryCreate':
    case 'categoryUpdate':
      if (e.value.category) useRooms.getState().upsertCategory(e.value.category);
      return;
    case 'categoryDelete':
      useRooms.getState().removeCategory(e.value.categoryId);
      return;
    case 'voiceMoved':
      // App-level move (ADR-0019): the UI follows to the target room, as when joining it, if the
      // user was looking at the room they were moved out of (lib/chatFollow.ts).
      if (voice.onMoved(e.value)) followVoiceChat({ kind: 'moved', workspaceId: e.value.workspaceId, fromRoomId: e.value.fromRoomId, toRoomId: e.value.toRoomId });
      return;
    case 'voiceDisconnected':
      // The user joined voice on another device (docs/05 «Несколько устройств»): this one leaves.
      voice.onServerDisconnect(e.value);
      return;
    case 'voiceStateUpdate':
      if (e.value.state) {
        useWorkspaces.getState().setVoiceState(e.value.state);
        // Our optimistic PATCH /api/voice/self may have raced the server learning we joined (409).
        if (e.value.state.userId === myUserId()) voice.reconcileSelfState(e.value.state);
      }
      return;
    case 'voiceStreamStart':
    case 'voiceStreamStop':
      // Our own room's streams come from LiveKit; the sidebar uses VoiceState.streaming.
      if (e.case === 'voiceStreamStop' && e.value.userId === myUserId()) {
        if (e.value.reason === VoiceStreamStopReason.LIMIT_REACHED) toast.info(t('stream.stoppedLimit'));
        if (e.value.reason === VoiceStreamStopReason.MODERATOR) toast.info(t('stream.stoppedModerator'));
        if (e.value.reason !== VoiceStreamStopReason.ENDED) void voice.stopStream();
      }
      return;
    case 'voiceCameraStop':
      // The server muted my camera (over camera_limit) or a moderator turned it off.
      if (e.value.userId === myUserId()) {
        const r = e.value.reason;
        voice.camera.onServerStop(r === VoiceStreamStopReason.LIMIT_REACHED ? 'limit' : r === VoiceStreamStopReason.MODERATOR ? 'moderator' : 'other', e.value.trackSid);
      }
      return;
    case 'roomRecording':
      onRoomRecording(e.value);
      return;
    // Continuous recording (ADR-0181): a conversation of a room changed — refresh what is open.
    case 'roomConversation':
      onRoomConversation(e.value);
      return;
    // Telephony (ADR-0046): a room's phone line placed / changed status.
    case 'sipCallUpdate':
      onSipCallUpdate(e.value.call);
      return;
    // An inbound phone call rings me (ADR-0117): the incoming modal.
    case 'sipInboundRing':
      onSipInboundRing(e.value.call);
      return;
    case 'sipCallsChanged':
      callsChanged(e.value.workspaceId);
      return;
    // «Телефония → Недавние» (ADR-0137 §1): a call appeared / was answered / ended — into the open list.
    case 'sipJournalEntry':
      onJournalEntry(e.value.entry);
      return;
    case 'sipMissedChanged':
      onSipMissedChanged(e.value.workspaceId, e.value.count);
      return;
    case 'roomNotificationUpdate':
      if (e.value.settings) useRooms.getState().setNotify(e.value.settings);
      return;
    case 'workspaceNotificationUpdate':
      if (e.value.settings) useRooms.getState().setWsNotify(e.value.settings);
      return;
    case 'readReceipt':
      if (e.value.lastReadMessageId) useReadReceipts.getState().set(e.value.roomId, e.value.lastReadMessageId);
      return;
    case 'readStateUpdate':
      if (e.value.readState) useRooms.getState().setRead(e.value.readState.roomId, e.value.readState.lastReadMessageId);
      return;
    // Sticker packs (ADR-0030): the loaded lists follow; the picker reads them from the store.
    case 'stickerPackCreate':
    case 'stickerPackUpdate':
    case 'stickerPackDelete':
      applyStickerEvent(e);
      return;
    // Bots (ADR-0031): the managers' list, bot cards, the composer's command hints.
    case 'botCreate':
    case 'botUpdate':
    case 'botDelete':
      applyBotEvent(e);
      return;
    // One-to-one calls (ADR-0034): the ringing modal, the in-call state, other devices' answers.
    case 'callRing':
      onCallRing(e.value.call, e.value.caller);
      return;
    case 'callState':
      onCallState(e.value.call);
      return;
    // Workspace calendar (ADR-0038): lists, cards, room badges, reminders.
    case 'eventCreate':
      if (e.value.event) onEventCreate(e.value.event);
      return;
    case 'eventUpdate':
      if (e.value.event) onEventUpdate(e.value.event);
      return;
    case 'eventDelete':
      if (e.value.event) onEventDelete(e.value.event);
      return;
    case 'eventRsvp':
      onEventRsvp(e.value);
      return;
    case 'eventReminder':
      onEventReminder(e.value);
      return;
    // Comments on a meeting (ADR-0104).
    case 'eventCommentUpsert':
      onCommentUpsert(e.value);
      return;
    case 'eventCommentDelete':
      onCommentDelete(e.value);
      return;
    case 'roomEventActive':
      onRoomEventActive(e.value);
      return;
    case 'roomEventEnded':
      onRoomEventEnded(e.value);
      return;
    case 'roomAdmissionRequest':
    case 'roomAdmissionDecided':
      onAdmissionEvent(e);
      return;
    case 'userUpdate':
      // Another member's public profile (name, avatar, time zone, birthday — docs/09 #76).
      if (e.value.user && e.value.user.id !== myUserId()) {
        // A birthday set, cleared or hidden: the upcoming list (members panel) and the admin
        // table (docs/09 #77) refetch — only the mounted ones.
        if (birthdayChanged(useWorkspaces.getState().users[e.value.user.id]?.birthday, e.value.user.birthday)) invalidateBirthdays();
        useWorkspaces.getState().upsertUser(e.value.user);
      }
      if (e.value.me) {
        const was = useSession.getState().me;
        if (birthdayChanged(was?.user?.birthday, e.value.me.user?.birthday) || was?.birthdayHidden !== e.value.me.birthdayHidden) invalidateBirthdays();
        useSession.getState().set({ me: e.value.me });
        if (e.value.me.user) useWorkspaces.getState().upsertUser(e.value.me.user);
        if (e.value.me.settings) applyUserSettings(e.value.me.settings);
      }
      return;
    default:
      return;
  }
}

/** Recently applied MESSAGE_CREATE ids: a replay (RESUME / events queued behind READY) counts once. */
const birthdayChanged = (a: Birthday | undefined, b: Birthday | undefined): boolean => a?.day !== b?.day || a?.month !== b?.month || a?.year !== b?.year;

/** Birthday lists (docs/09 #76, #77): only mounted queries refetch, the rest turn stale. */
function invalidateBirthdays(): void {
  void queryClient.invalidateQueries({ queryKey: ['birthdays'] });
  void queryClient.invalidateQueries({ queryKey: ['member-birthdays'] });
}

const seenMessages = new Set<string>();
const SEEN_MAX = 1000;

export function firstSeen(id: string): boolean {
  if (seenMessages.has(id)) return false;
  seenMessages.add(id);
  if (seenMessages.size > SEEN_MAX) {
    const oldest = seenMessages.values().next().value;
    if (oldest !== undefined) seenMessages.delete(oldest);
  }
  return true;
}

/**
 * THREAD_MESSAGE_CREATE (ADR-0192 §3, §5): the thread's window only — the feed never re-renders for
 * a reply outside it (a broadcast one comes again as MESSAGE_CREATE, deduped by id). `addressed`
 * (the event's `subscribed`) means «for me»: I follow the thread, or it mentions me directly. A
 * follower's thread turns unread («Треды») unless its panel is on screen in a focused window (the
 * panel reads it at once); someone mentioned who turned the thread off gets the notice and
 * «Входящие» only (the server keeps no unread for them). The room's badge, preview and order are
 * never touched. A blocked author lights nothing (the server leaves them out already).
 */
function onThreadMessage(m: Message, workspaceId: string, addressed: boolean): void {
  const th = useThreads.getState();
  th.upsert(m);
  const me = myUserId();
  if (!m.threadRootId || m.authorId === me || isBlocked(m.authorId)) return;
  const open = useUi.getState().thread?.rootId === m.threadRootId && !document.hidden && document.hasFocus();
  if (addressed) {
    const st = th.state[m.threadRootId];
    const mentioned = mentionsMe(m, me);
    // Not mentioned ⇒ a follower (the server addresses no one else), whatever a cached state says.
    // Mentioned while not known to follow: the mention subscribes me unless I turned the thread
    // off, and a cached «not following» cannot tell those apart — the server's state says which.
    if (st?.subscribed || !mentioned) {
      if (!open) th.setState(create(ThreadStateSchema, { roomId: m.roomId, rootId: m.threadRootId, subscribed: true, lastReadReplyId: st?.lastReadReplyId ?? '', unread: true, mentioned: (st?.mentioned ?? false) || mentioned }));
    } else void probeThreadState(m.roomId, m.threadRootId);
    // An open «Треды» list shows the new last reply (only a mounted list refetches).
    refreshThreadsList();
  }
  onThreadReply(m, workspaceId, addressed, open);
}

/**
 * «Треды» lists on screen read again, at most once a second (a busy thread's replies coalesce); a
 * hidden window only marks them stale (refetched when it is seen again or the list remounts) —
 * ADR-0192 §8: a hidden window does nothing beyond the store write.
 */
const threadsListChanged = coalescer(() => {
  void queryClient.invalidateQueries({ queryKey: ['threads-list'], refetchType: document.hidden ? 'none' : 'active' });
}, 1000);
const refreshThreadsList = (): void => threadsListChanged('');

/** «Все треды» of a room (CBF-337) on screen read again on its threads' THREAD_UPDATE: as «Треды», at most once a second. */
const roomThreadsChanged = coalescer((roomId) => {
  void queryClient.invalidateQueries({ queryKey: roomThreadsKey(roomId), refetchType: document.hidden ? 'none' : 'active' });
}, 1000);

/** A thread is gone (THREAD_UPDATE without a summary, its root deleted outright): its panel closes. */
function onThreadGone(rootId: string): void {
  if (useUi.getState().thread?.rootId === rootId) closeThread();
}

function onMessage(m: Message, workspaceId: string): void {
  useMessages.getState().upsert(m);
  // A broadcast reply (ADR-0192) is also its thread's reply: the same message by id in both.
  if (m.threadRootId) useThreads.getState().upsert(m);
  // A message of a DM we have not heard of (its DM_CREATE got lost): fetch the list.
  if (!workspaceId && !useRooms.getState().byId[m.roomId]) void refreshDms();
  useDms.getState().onMessage(m);
  useNotes.getState().onMessage(m);
  // Room list preview (ADR-0073 §5): known workspace rooms only, not task comments.
  const room = workspaceId ? useRooms.getState().byId[m.roomId] : undefined;
  if (room && !isTaskRoom(room)) useRoomPreviews.getState().onMessage(m);
  if (!firstSeen(m.id)) return; // duplicate: no second badge / sound / notification
  const rooms = useRooms.getState();
  // A comment of a task (ADR-0042): task rooms are hidden — no room badges or chat sounds; the
  // task's own notice (TASK_UPDATE on my channel) notifies. Unknown workspace rooms likewise.
  const known = rooms.byId[m.roomId];
  if (workspaceId && (!known || isTaskRoom(known))) {
    if (known) {
      rooms.setLastMessage(m.roomId, m.id);
      if (m.authorId === myUserId()) rooms.setRead(m.roomId, m.id);
    }
    return;
  }
  rooms.setLastMessage(m.roomId, m.id);
  // My own message is read — except my achievement card (ADR-0061 §4): posted by the server in
  // my name, it is news to me, a mention.
  if (m.authorId === myUserId() && !achievementForMe(m, myUserId())) {
    rooms.setRead(m.roomId, m.id);
    return;
  }
  // ADR-0154: a person I blocked makes no badge, sound or notification (the row is collapsed).
  if (isBlocked(m.authorId)) return;
  // The open room counts as on screen only when its feed is: the stream stage / stream full
  // screen covering it hides new messages — they stay unread (issue #35).
  const covered = streamCoversChat(useVoice.getState(), m.roomId, useStreamFullscreen.getState().on);
  onIncomingMessage(m, workspaceId, activeRoomId() === m.roomId && document.hasFocus() && !covered);
}

/** A DM's or a shelf's list preview was deleted and is not known yet. */
function previewUnknown(roomId: string): boolean {
  return useDms.getState().byRoom[roomId] ? useDms.getState().preview[roomId] === undefined : useNotes.getState().preview[roomId] === undefined;
}

/** An edit can add or remove a mention of me: keep the inbox in step (badges stay as they are). */
function onMessageEdited(m: Message, workspaceId: string): void {
  if (!workspaceId) return; // a DM: never in the mentions inbox
  const ws = useWorkspaces.getState().byId[workspaceId];
  const room = useRooms.getState().byId[m.roomId];
  const authorAll = mayMentionAll(rolesOf(ws, m.authorId), m.authorId, room);
  useInbox.getState().update(m, mentionsMe(m, myUserId(), authorAll, mentionRolesOfMe(rolesOf(ws, myUserId()), authorAll, room, isGuest(ws?.members[m.authorId]))));
}

/** Snapshot data beyond rooms/members: categories. */
function applySnapshotExtras(snap: WorkspaceSnapshot): void {
  if (snap.workspace) useRooms.getState().setCategories(snap.workspace.id, snap.categories);
}

/**
 * The server settles a pending workspace within a few identity passes (5 s each): WORKSPACE_CREATE,
 * a lock or WORKSPACE_DELETE. Past this (a session moved to another server instance forgets what it
 * left out), ask for a fresh READY rather than give the workspace up: dropping it would show
 * «create a workspace» while it is still mine (board #145). Still pending there → armed again.
 */
export const PENDING_WORKSPACE_MAX_MS = 60_000;
let pendingTimer: ReturnType<typeof setTimeout> | undefined;

/** Arms (or clears) the one-shot fresh READY for READY's pending workspaces. */
function holdPending(on: boolean): void {
  if (pendingTimer !== undefined) clearTimeout(pendingTimer);
  pendingTimer = undefined;
  if (!on) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = undefined;
    if (Object.keys(useWorkspaces.getState().pending).length > 0) resyncGateway('pending workspace not settled');
  }, PENDING_WORKSPACE_MAX_MS);
}

/** Workspaces READY listed as pending that are still shown from before (ADR-0166), until settled. */
const staleHeld = new Set<string>();

/** Pending workspaces held stale now (the connection indicator, tests). */
export function staleWorkspaces(): ReadonlySet<string> {
  return staleHeld;
}

function pick<T>(map: Readonly<Record<string, T>>, keys: ReadonlySet<string>): Record<string, T> {
  return Object.fromEntries(Object.entries(map).filter(([k]) => keys.has(k)));
}

/**
 * READY lists a workspace as pending when its access check is undecided (a database stall,
 * board #145) — it is still mine. What we were showing of it (the workspace with its members,
 * its rooms, categories and read state) is taken before READY resets the stores and put back
 * after, so the open chat / board / call stay on screen, stale, instead of a «connecting»
 * screen; its WORKSPACE_CREATE (or a lock / WORKSPACE_DELETE) settles it. Returns the restore.
 */
export function holdStale(pendingIds: readonly string[]): () => void {
  const w = useWorkspaces.getState();
  const held = pendingIds.filter((id) => w.byId[id]);
  staleHeld.clear();
  if (held.length === 0) return () => {};
  const ids = new Set(held);
  const entries: typeof w.byId = {};
  const people = new Set<string>();
  for (const id of held) {
    const entry = w.byId[id];
    if (!entry) continue;
    entries[id] = entry;
    for (const userId of Object.keys(entry.members)) people.add(userId);
  }
  const users = pick(w.users, people);
  const presences = pick(w.presences, people);
  const prevOrder = w.order;
  const r = useRooms.getState();
  const rooms = Object.values(r.byId).filter((room) => ids.has(room.workspaceId));
  const roomIds = new Set(rooms.map((room) => room.id));
  const categories = Object.fromEntries(Object.entries(r.categories).filter(([, c]) => ids.has(c.workspaceId)));
  const kept = {
    readState: pick(r.readState, roomIds),
    lastMessage: pick(r.lastMessage, roomIds),
    unread: pick(r.unread, roomIds),
    mentions: pick(r.mentions, roomIds),
    notify: pick(r.notify, roomIds),
  };
  return () => {
    useWorkspaces.setState((s) => {
      const order = [...s.order];
      // Back at the place it had in the rail.
      for (const id of held) if (!order.includes(id)) order.splice(Math.min(prevOrder.indexOf(id), order.length), 0, id);
      return { byId: { ...entries, ...s.byId }, order, users: { ...users, ...s.users }, presences: { ...presences, ...s.presences } };
    });
    useRooms.setState((s) => ({
      categories: { ...categories, ...s.categories },
      readState: { ...kept.readState, ...s.readState },
      lastMessage: { ...kept.lastMessage, ...s.lastMessage },
      unread: { ...kept.unread, ...s.unread },
      mentions: { ...kept.mentions, ...s.mentions },
      notify: { ...kept.notify, ...s.notify },
    }));
    useRooms.getState().upsertMany(rooms);
    for (const id of held) staleHeld.add(id);
  };
}

/** Keeps a valid workspace selected after READY / membership changes. */
export function ensureActiveWorkspace(): void {
  const ui = useUi.getState();
  const { byId, order, pending } = useWorkspaces.getState();
  if (
    (ui.activeWorkspaceId && useIdentity.getState().access[ui.activeWorkspaceId]) ||
    ui.activeWorkspaceId === HOME ||
    (ui.activeWorkspaceId && (byId[ui.activeWorkspaceId] || pending[ui.activeWorkspaceId]))
  )
    return;
  ui.setWorkspace(order[0] ?? null);
}
