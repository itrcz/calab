import { RecordingMode, RecordingSetting, RoomType, type RecordingPolicyLogEntry, type Room, type Workspace } from '@calaba/protocol';
import type { MessageKey } from '../i18n';

/**
 * Continuous room recording on the client (ADR-0181 §6–§8): pure helpers for the room's and the
 * workspace's «Запись» settings, the recording mark and the recording journal. The server computes
 * what is recorded (Room.recording_mode) and checks every right; the client explains and hides.
 */

/** A room's own recording setting: unset = as the workspace. */
export type RecChoice = 'inherit' | 'on' | 'off';

export const recChoiceOf = (v: boolean | undefined): RecChoice => (v === undefined ? 'inherit' : v ? 'on' : 'off');

export const RECORDING_SETTING: Record<RecChoice, RecordingSetting> = {
  inherit: RecordingSetting.INHERIT,
  on: RecordingSetting.ON,
  off: RecordingSetting.OFF,
};

/** Mode A applies to permanent voice rooms of a workspace (§1). */
export const isPermanentVoice = (r: Pick<Room, 'type' | 'expiresAt' | 'workspaceId'>): boolean => r.type === RoomType.VOICE && !r.expiresAt && !!r.workspaceId;

/** Mode B applies to temporary voice rooms (§2). */
export const isTempVoice = (r: Pick<Room, 'type' | 'expiresAt'>): boolean => r.type === RoomType.VOICE && !!r.expiresAt;

/**
 * What «Как в пространстве» means for a permanent room (§6.2): the workspace default for new
 * rooms — a private room is never recorded without its own value.
 */
export function inheritedContinuous(room: Pick<Room, 'isPrivate'>, ws: Pick<Workspace, 'crrDefaultNewRooms'> | undefined): boolean {
  return !room.isPrivate && !!ws?.crrDefaultNewRooms;
}

/** Whether the room is recorded now, as the server says (§6.7). */
export const recordedNow = (mode: RecordingMode | undefined): boolean => mode === RecordingMode.CONTINUOUS || mode === RecordingMode.MEETING_AUTO;

// ---------------------------------------------------------------- retention (§7)

/** Days of audio the «Хранить звук» picker offers (30 by default). */
export const AUDIO_KEEP_DAYS = [7, 30, 90, 180, 365] as const;
/** Days of text the «Хранить текст» picker offers; 0 = forever (365 by default). */
export const TEXT_KEEP_DAYS = [30, 90, 365, 1095, 0] as const;

/** The options with the current value in its place when it is not one of them (set through the API). */
export function keepOptions(base: readonly number[], current: number): number[] {
  if (base.includes(current)) return [...base];
  const forever = base.includes(0);
  const days = [...base.filter((d) => d > 0), current].sort((a, b) => a - b);
  return forever ? [...days, 0] : days;
}

/** Audio is never kept longer than text (the server's 422): text 0 = forever. */
export const audioFits = (audio: number, text: number): boolean => text === 0 || audio <= text;

/**
 * The PATCH body of a retention change: lowering the text below the audio lowers the audio with
 * it (the server refuses audio longer than text).
 */
export function retentionPatch(
  which: 'audio' | 'text',
  days: number,
  cur: { audio: number; text: number },
): { crrAudioKeepDays?: number; crrTextKeepDays?: number } {
  if (which === 'audio') return { crrAudioKeepDays: days };
  return audioFits(cur.audio, days) ? { crrTextKeepDays: days } : { crrTextKeepDays: days, crrAudioKeepDays: days };
}

// ---------------------------------------------------------------- the journal (§6.6)

/** One journal line as a message key and its parameters (names are resolved by the caller). */
export interface LogLine {
  key: MessageKey;
  /** Ids to name: room / role / member of the workspace. */
  roomId?: string;
  roleId?: string;
  userId?: string;
  /** For «retention»: days (0 = forever). */
  audio?: number;
  text?: number;
  /** For a room setting: 'inherit' | 'on' | 'off'; for an override: 'allow' | 'deny' | ''. */
  value?: string;
}

function parse(s: string): Record<string, unknown> {
  if (!s) return {};
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const onOf = (v: unknown): RecChoice => (v === true ? 'on' : v === false ? 'off' : 'inherit');

/** What a journal entry says (RecordingPolicyLogEntry.kind + before / after JSON, workspace.proto). */
export function logLine(e: Pick<RecordingPolicyLogEntry, 'kind' | 'before' | 'after' | 'roomId'>): LogLine {
  const after = parse(e.after);
  switch (e.kind) {
    case 'workspace_key':
      return { key: after['enabled'] === true ? 'crr.log.keyOn' : 'crr.log.keyOff' };
    case 'default_new_rooms':
      return { key: after['enabled'] === true ? 'crr.log.defaultOn' : 'crr.log.defaultOff' };
    case 'meeting_autorecord':
      return { key: after['enabled'] === true ? 'crr.log.meetingOn' : 'crr.log.meetingOff' };
    case 'retention': {
      const text = after['text_days'];
      return { key: 'crr.log.retention', audio: Number(after['audio_days'] ?? 0), text: typeof text === 'number' ? text : 0 };
    }
    case 'room':
      return { key: 'crr.log.room', roomId: e.roomId, value: onOf(after['on']) };
    case 'room_meeting_autorecord':
      return { key: 'crr.log.roomMeeting', roomId: e.roomId, value: onOf(after['on']) };
    case 'grant': {
      // Three shapes (apps/server: roleGrant, memberGrant, overrideGrant).
      if ('assigned' in after) {
        return { key: after['assigned'] === true ? 'crr.log.memberOn' : 'crr.log.memberOff', userId: str(after['user_id']), roleId: str(after['role_id']) };
      }
      if ('target_type' in after) {
        const target = str(after['target_type']) === 'user' ? { userId: str(after['target_id']) } : { roleId: str(after['target_id']) };
        return { key: 'crr.log.override', roomId: e.roomId, value: str(after['view_conversations']), ...target };
      }
      return { key: after['view_conversations'] === true ? 'crr.log.roleOn' : 'crr.log.roleOff', roleId: str(after['role_id']) };
    }
    default:
      return { key: 'crr.log.other' };
  }
}
