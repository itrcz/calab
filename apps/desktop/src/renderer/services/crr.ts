import { RecordingMode } from '@calaba/protocol';
import { t } from '../i18n';
import { useRooms } from '../stores/rooms';
import { toast } from '../stores/toasts';
import { useVoice } from '../stores/voice';

/**
 * The continuous recording notice in my call (ADR-0181 §6.7, §8): a toast when I join a room that
 * is recorded continuously, and when its recording is switched on or off while I am in it
 * (ROOM_UPDATE with Room.recording_mode). Meeting recordings announce themselves (services/recording).
 * Store subscriptions compare one primitive each: no work on the voice store's frequent changes.
 */

const modeOf = (roomId: string | null): RecordingMode => (roomId ? (useRooms.getState().byId[roomId]?.recordingMode ?? RecordingMode.UNSPECIFIED) : RecordingMode.UNSPECIFIED);

let started = false;

export function startCrrNotices(): void {
  if (started) return;
  started = true;
  let room: string | null = useVoice.getState().roomId;
  let mode = modeOf(room);
  useVoice.subscribe((s) => {
    if (s.roomId === room) return;
    room = s.roomId;
    mode = modeOf(room);
    if (mode === RecordingMode.CONTINUOUS) toast.info(t('crr.notice.join'));
  });
  useRooms.subscribe(() => {
    // A room missing for a moment (a resync) is no change.
    const r = room ? useRooms.getState().byId[room] : undefined;
    if (!r) return;
    const next = r.recordingMode;
    if (next === mode) return;
    const was = mode;
    mode = next;
    if (next === RecordingMode.CONTINUOUS) toast.info(t('crr.notice.on'));
    else if (was === RecordingMode.CONTINUOUS) toast.info(t('crr.notice.off'));
  });
}
