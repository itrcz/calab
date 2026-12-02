/**
 * Opt-in local speaking activity log contract (userData/logs/speaking-YYYY-MM-DD.jsonl).
 * Off by default; enabled via settings.json (`"speakingLog": true`) or `CALABA_SPEAKING_LOG=1`.
 * Shared between renderer (producer) and main (validator + bounded JSONL writer).
 */

export const MAX_SPEAKING_LOG_BATCH = 64;
export const MAX_SPEAKING_LOG_PARTICIPANTS = 128;
export const MAX_SPEAKING_SPAN_MS = 10 * 60 * 1000;

const MAX_ID_LEN = 128;
const MAX_NAME_LEN = 80;

export interface SpeakingLogParticipant {
  id: string;
  name: string;
  self: boolean;
}

export interface SpeakingLogRoomEvent {
  v: 1;
  type: 'room_enter' | 'room_participants';
  ts_ms: number;
  room_id: string;
  room_name: string;
  participants: SpeakingLogParticipant[];
}

export interface SpeakingLogSpeakEvent {
  v: 1;
  type: 'speak';
  start_ms: number;
  end_ms: number;
  room_id: string;
  room_name: string;
  user_id: string;
  name: string;
  self: boolean;
}

export interface SpeakingLogLeaveEvent {
  v: 1;
  type: 'room_leave';
  ts_ms: number;
  room_id: string;
  room_name: string;
}

export type SpeakingLogEvent = SpeakingLogRoomEvent | SpeakingLogSpeakEvent | SpeakingLogLeaveEvent;

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  let stripped = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    stripped += code < 0x20 || code === 0x7f ? ' ' : raw.charAt(i);
  }
  const collapsed = stripped.replace(/\s+/g, ' ').trim();
  return collapsed.length > maxLen ? collapsed.slice(0, maxLen).trimEnd() : collapsed;
}

function cleanId(raw: unknown): string {
  const s = cleanText(raw, MAX_ID_LEN);
  return s;
}

function positiveInt(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  return rounded > 0 && Number.isSafeInteger(rounded) ? rounded : null;
}

function parseParticipants(raw: unknown): SpeakingLogParticipant[] {
  if (!Array.isArray(raw)) return [];
  const out: SpeakingLogParticipant[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_SPEAKING_LOG_PARTICIPANTS) break;
    if (typeof item !== 'object' || item === null) continue;
    const r = item as Record<string, unknown>;
    const id = cleanId(r['id']);
    const name = cleanText(r['name'], MAX_NAME_LEN) || id;
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name, self: r['self'] === true });
  }
  return out;
}

/** Validates and sanitizes one renderer-supplied event, returning null if malformed. */
export function parseSpeakingLogEvent(raw: unknown): SpeakingLogEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const type = r['type'];
  const roomId = cleanId(r['room_id']);
  if (!roomId) return null;
  const roomName = cleanText(r['room_name'], MAX_NAME_LEN) || roomId;

  if (type === 'room_enter' || type === 'room_participants') {
    const tsMs = positiveInt(r['ts_ms']);
    if (tsMs === null) return null;
    return {
      v: 1,
      type,
      ts_ms: tsMs,
      room_id: roomId,
      room_name: roomName,
      participants: parseParticipants(r['participants']),
    };
  }

  if (type === 'room_leave') {
    const tsMs = positiveInt(r['ts_ms']);
    if (tsMs === null) return null;
    return {
      v: 1,
      type: 'room_leave',
      ts_ms: tsMs,
      room_id: roomId,
      room_name: roomName,
    };
  }

  if (type === 'speak') {
    const startMs = positiveInt(r['start_ms']);
    const rawEndMs = positiveInt(r['end_ms']);
    if (startMs === null || rawEndMs === null || rawEndMs <= startMs) return null;
    const endMs = Math.min(rawEndMs, startMs + MAX_SPEAKING_SPAN_MS);
    const userId = cleanId(r['user_id']);
    const name = cleanText(r['name'], MAX_NAME_LEN) || userId;
    if (!userId || !name) return null;
    return {
      v: 1,
      type: 'speak',
      start_ms: startMs,
      end_ms: endMs,
      room_id: roomId,
      room_name: roomName,
      user_id: userId,
      name,
      self: r['self'] === true,
    };
  }

  return null;
}

/** Validates an IPC batch from the renderer (capped at MAX_SPEAKING_LOG_BATCH events). */
export function parseSpeakingLogBatch(raw: unknown): SpeakingLogEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: SpeakingLogEvent[] = [];
  for (const item of raw) {
    if (out.length >= MAX_SPEAKING_LOG_BATCH) break;
    const parsed = parseSpeakingLogEvent(item);
    if (parsed) out.push(parsed);
  }
  return out;
}
