import type { SpeakingLogParticipant } from '../../shared/speakingLog';
import { SpeakingLogTracker, type SpeakerIdentity } from '../lib/speakingLog';
import { platform } from '../platform';
import { useDms } from '../stores/dms';
import { useRooms } from '../stores/rooms';
import { myUserId, useSession } from '../stores/session';
import { useVoice } from '../stores/voice';
import { useWorkspaces } from '../stores/workspaces';
import { voice } from './voice';

/**
 * Opt-in desktop speaking activity logger.
 *
 * When `settings.speakingLog` is enabled (via settings.json or `CALABA_SPEAKING_LOG=1`),
 * subscribes outside React to voice room and debounced speaking changes and batches compact
 * JSONL events to main (`userData/logs/speaking-YYYY-MM-DD.jsonl`).
 *
 * When disabled (default), `startSpeakingLog()` registers no subscriptions and runs no timers.
 */

export const FLUSH_MS = 5_000;
const MAX_FLUSH_CHUNKS = 8;

const tracker = new SpeakingLogTracker();
let timer: ReturnType<typeof setInterval> | null = null;
let started = false;
let leaveHookRegistered = false;
let activeWorkspaceId = '';
let unsubVoice: (() => void) | null = null;
let unsubWorkspaces: (() => void) | null = null;
let unloadListener: (() => void) | null = null;

function resolveSpeaker(workspaceId: string, userId: string): SpeakerIdentity {
  const me = useSession.getState().me?.user;
  const self = Boolean(me?.id && userId === me.id);
  const ws = useWorkspaces.getState();
  const member = workspaceId ? ws.byId[workspaceId]?.members[userId] : undefined;
  const profile = member?.user ?? ws.users[userId] ?? (self ? me : undefined);
  const name = (member?.nickname || profile?.displayName || profile?.username || userId).trim();
  return { name: name || userId, self };
}

function resolveRoomName(roomId: string, workspaceId: string): string {
  const room = useRooms.getState().byId[roomId];
  if (room?.name.trim()) return room.name.trim();
  const dm = useDms.getState().byRoom[roomId];
  if (dm?.peerId) {
    const peer = resolveSpeaker(workspaceId, dm.peerId).name;
    return peer && peer !== dm.peerId ? `DM: ${peer}` : 'DM';
  }
  return roomId;
}

function resolveParticipants(
  roomId: string,
  workspaceId: string,
  speaking: Readonly<Record<string, boolean>>,
): SpeakingLogParticipant[] {
  const out: SpeakingLogParticipant[] = [];
  const seen = new Set<string>();
  const add = (userId: string): void => {
    if (!userId || seen.has(userId)) return;
    seen.add(userId);
    const info = resolveSpeaker(workspaceId, userId);
    out.push({ id: userId, name: info.name, self: info.self });
  };

  if (workspaceId) {
    const voiceMap = useWorkspaces.getState().byId[workspaceId]?.voice;
    if (voiceMap) {
      for (const vs of Object.values(voiceMap)) {
        if (vs.roomId === roomId && !vs.pending) add(vs.userId);
      }
    }
  } else {
    const peerId = useDms.getState().byRoom[roomId]?.peerId;
    if (peerId) add(peerId);
  }

  const meId = myUserId();
  if (meId) add(meId);

  for (const [uid, on] of Object.entries(speaking)) {
    if (on) add(uid);
  }
  return out;
}

function flush(): void {
  if (!platform.app.speakingLog) {
    tracker.drain(Infinity);
    return;
  }
  for (let i = 0; i < MAX_FLUSH_CHUNKS && tracker.hasPending; i++) {
    const batch = tracker.drain();
    if (batch.length === 0) break;
    platform.app.speakingLog(batch);
  }
}

function tick(): void {
  tracker.checkpointLongSpans(Date.now());
  flush();
  syncTimer();
}

function syncTimer(): void {
  const need = tracker.hasPending || tracker.hasOpenSpans;
  if (need && !timer) {
    timer = setInterval(tick, FLUSH_MS);
  } else if (!need && timer) {
    clearInterval(timer);
    timer = null;
  }
}

function syncFromVoice(
  roomId: string | null,
  workspaceId: string | null,
  speaking: Readonly<Record<string, boolean>>,
): void {
  const now = Date.now();
  if (!roomId) {
    activeWorkspaceId = '';
    if (tracker.roomId !== null) {
      tracker.leaveRoom(now);
      flush();
    }
    syncTimer();
    return;
  }

  const wsId = workspaceId ?? '';
  const roomChanged = tracker.roomId !== roomId;
  activeWorkspaceId = wsId;
  if (roomChanged) {
    tracker.enterRoom(roomId, resolveRoomName(roomId, wsId), resolveParticipants(roomId, wsId, speaking), now);
    tracker.updateSpeaking(speaking, (uid) => resolveSpeaker(wsId, uid), now);
    flush();
  } else {
    tracker.updateSpeaking(speaking, (uid) => resolveSpeaker(wsId, uid), now);
  }
  syncTimer();
}

/** Subscribes the opt-in speaking activity logger at app bootstrap (idempotent). */
export function startSpeakingLog(): void {
  if (started) return;
  if (platform.kind !== 'electron' || !platform.app.speakingLog) return;
  if (useSession.getState().settings?.speakingLog !== true) return;
  started = true;

  // Voice store updates frequently (mic levels); exit immediately unless room or speaking changed.
  unsubVoice = useVoice.subscribe((s, p) => {
    if (s.roomId === p.roomId && s.workspaceId === p.workspaceId && s.speaking === p.speaking) return;
    syncFromVoice(s.roomId, s.workspaceId, s.speaking);
  });

  unsubWorkspaces = useWorkspaces.subscribe((s, p) => {
    const roomId = tracker.roomId;
    if (!roomId || !activeWorkspaceId) return;
    const curr = s.byId[activeWorkspaceId];
    const prev = p.byId[activeWorkspaceId];
    if (curr?.voice === prev?.voice && curr?.members === prev?.members && s.users === p.users) return;
    tracker.updateParticipants(
      resolveParticipants(roomId, activeWorkspaceId, useVoice.getState().speaking),
      Date.now(),
      resolveRoomName(roomId, activeWorkspaceId),
    );
    syncTimer();
  });

  if (!leaveHookRegistered) {
    leaveHookRegistered = true;
    voice.onBeforeLeave(() => {
      if (!started) return;
      tracker.leaveRoom(Date.now());
      activeWorkspaceId = '';
      flush();
      syncTimer();
    });
  }

  if (typeof window !== 'undefined') {
    unloadListener = () => {
      tracker.leaveRoom(Date.now());
      flush();
    };
    window.addEventListener('beforeunload', unloadListener);
  }

  const v = useVoice.getState();
  if (v.roomId) syncFromVoice(v.roomId, v.workspaceId, v.speaking);
}

/** Test hook: unsubscribes and resets state. */
export function resetSpeakingLogForTest(): void {
  if (timer) clearInterval(timer);
  timer = null;
  if (unsubVoice) unsubVoice();
  unsubVoice = null;
  if (unsubWorkspaces) unsubWorkspaces();
  unsubWorkspaces = null;
  if (unloadListener && typeof window !== 'undefined') {
    window.removeEventListener('beforeunload', unloadListener);
  }
  unloadListener = null;
  tracker.reset();
  activeWorkspaceId = '';
  started = false;
}
