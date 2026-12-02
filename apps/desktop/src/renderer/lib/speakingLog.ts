import {
  MAX_SPEAKING_LOG_BATCH,
  type SpeakingLogEvent,
  type SpeakingLogParticipant,
} from '../../shared/speakingLog';

/**
 * Pure state machine for the opt-in local speaking activity log.
 * Tracks room enter/leave, participant roster changes, and per-speaker active intervals.
 * No React, Electron, or LiveKit imports so it can be unit-tested deterministically.
 */

/** Ignore speaking blips shorter than this (ms). */
export const MIN_SPAN_MS = 100;
/** Split a continuous speaking span after this duration so long monologues flush incrementally. */
export const MAX_OPEN_SPAN_MS = 60_000;
/** Hard cap on buffered events in renderer memory. */
export const MAX_QUEUE = 256;

export interface SpeakerIdentity {
  name: string;
  self: boolean;
}

interface ActiveRoom {
  roomId: string;
  roomName: string;
  participantsKey: string;
}

interface OpenSpan {
  startMs: number;
  name: string;
  self: boolean;
}

function normalizeParticipants(raw: readonly SpeakingLogParticipant[]): SpeakingLogParticipant[] {
  const seen = new Map<string, SpeakingLogParticipant>();
  for (const p of raw) {
    const id = p.id.trim();
    if (!id) continue;
    const name = p.name.trim() || id;
    const prev = seen.get(id);
    if (!prev || (!prev.self && p.self)) {
      seen.set(id, { id, name, self: p.self });
    }
  }
  return [...seen.values()].sort((a, b) => {
    if (a.self !== b.self) return a.self ? -1 : 1;
    const cmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
}

function participantsKeyOf(list: readonly SpeakingLogParticipant[]): string {
  return list.map((p) => `${p.id}\0${p.name}\0${p.self ? '1' : '0'}`).join('\n');
}

export class SpeakingLogTracker {
  private active: ActiveRoom | null = null;
  private readonly openSpans = new Map<string, OpenSpan>();
  private readonly queue: SpeakingLogEvent[] = [];

  get roomId(): string | null {
    return this.active?.roomId ?? null;
  }

  get hasPending(): boolean {
    return this.queue.length > 0;
  }

  get hasOpenSpans(): boolean {
    return this.openSpans.size > 0;
  }

  /** Enters a voice room (closing any previous room first), or refreshes roster if already in it. */
  enterRoom(
    roomId: string,
    roomName: string,
    participants: readonly SpeakingLogParticipant[],
    nowMs: number,
  ): void {
    const cleanId = roomId.trim();
    if (!cleanId) return;
    const cleanName = roomName.trim() || cleanId;
    const normalized = normalizeParticipants(participants);

    if (this.active?.roomId === cleanId) {
      this.updateParticipants(normalized, nowMs, cleanName);
      return;
    }
    if (this.active !== null) {
      this.leaveRoom(nowMs);
    }

    this.active = {
      roomId: cleanId,
      roomName: cleanName,
      participantsKey: participantsKeyOf(normalized),
    };
    this.enqueue({
      v: 1,
      type: 'room_enter',
      ts_ms: Math.round(nowMs),
      room_id: cleanId,
      room_name: cleanName,
      participants: normalized,
    });
  }

  /** Emits `room_participants` only when the room roster (ids, names, or self flag) changed. */
  updateParticipants(
    participants: readonly SpeakingLogParticipant[],
    nowMs: number,
    roomName?: string,
  ): void {
    if (!this.active) return;
    const nextName = roomName?.trim();
    if (nextName) this.active.roomName = nextName;

    const normalized = normalizeParticipants(participants);
    for (const p of normalized) {
      const open = this.openSpans.get(p.id);
      if (open && p.name) open.name = p.name;
    }

    const key = participantsKeyOf(normalized);
    if (key === this.active.participantsKey) return;
    this.active.participantsKey = key;
    this.enqueue({
      v: 1,
      type: 'room_participants',
      ts_ms: Math.round(nowMs),
      room_id: this.active.roomId,
      room_name: this.active.roomName,
      participants: normalized,
    });
  }

  /** Updates active speakers from the voice store's debounced speaking map. */
  updateSpeaking(
    speaking: Readonly<Record<string, boolean>>,
    resolve: (userId: string) => SpeakerIdentity,
    nowMs: number,
  ): void {
    if (!this.active) return;
    const now = Math.round(nowMs);

    for (const [userId, isOn] of Object.entries(speaking)) {
      if (!isOn || !userId || this.openSpans.has(userId)) continue;
      const info = resolve(userId);
      this.openSpans.set(userId, {
        startMs: now,
        name: info.name.trim() || userId,
        self: info.self,
      });
    }

    for (const [userId, span] of [...this.openSpans.entries()]) {
      if (speaking[userId] === true) continue;
      this.openSpans.delete(userId);
      const endMs = Math.min(now, span.startMs + MAX_OPEN_SPAN_MS);
      if (endMs - span.startMs >= MIN_SPAN_MS) {
        this.enqueue({
          v: 1,
          type: 'speak',
          start_ms: span.startMs,
          end_ms: endMs,
          room_id: this.active.roomId,
          room_name: this.active.roomName,
          user_id: userId,
          name: span.name,
          self: span.self,
        });
      }
    }
  }

  /** Emits closed chunks for any speaker still active longer than MAX_OPEN_SPAN_MS. */
  checkpointLongSpans(nowMs: number): void {
    if (!this.active || this.openSpans.size === 0) return;
    const now = Math.round(nowMs);
    for (const [userId, span] of this.openSpans.entries()) {
      if (now < span.startMs) {
        // Wall clock jumped backwards (NTP): reset open start instead of dropping future speech.
        span.startMs = now;
        continue;
      }
      if (now - span.startMs < MAX_OPEN_SPAN_MS) continue;
      const endMs = Math.min(now, span.startMs + MAX_OPEN_SPAN_MS);
      this.enqueue({
        v: 1,
        type: 'speak',
        start_ms: span.startMs,
        end_ms: endMs,
        room_id: this.active.roomId,
        room_name: this.active.roomName,
        user_id: userId,
        name: span.name,
        self: span.self,
      });
      span.startMs = now;
    }
  }

  /** Closes all open speaking spans and emits `room_leave`. */
  leaveRoom(nowMs: number): void {
    if (!this.active) return;
    const now = Math.round(nowMs);
    const { roomId, roomName } = this.active;
    for (const [userId, span] of this.openSpans.entries()) {
      const endMs = Math.min(now, span.startMs + MAX_OPEN_SPAN_MS);
      if (endMs - span.startMs >= MIN_SPAN_MS) {
        this.enqueue({
          v: 1,
          type: 'speak',
          start_ms: span.startMs,
          end_ms: endMs,
          room_id: roomId,
          room_name: roomName,
          user_id: userId,
          name: span.name,
          self: span.self,
        });
      }
    }
    this.openSpans.clear();
    this.active = null;
    this.enqueue({
      v: 1,
      type: 'room_leave',
      ts_ms: now,
      room_id: roomId,
      room_name: roomName,
    });
  }

  /** Drains up to `limit` queued events (defaults to the IPC batch cap). */
  drain(limit = MAX_SPEAKING_LOG_BATCH): SpeakingLogEvent[] {
    if (this.queue.length === 0 || limit <= 0) return [];
    return this.queue.splice(0, limit);
  }

  reset(): void {
    this.active = null;
    this.openSpans.clear();
    this.queue.length = 0;
  }

  private enqueue(ev: SpeakingLogEvent): void {
    if (this.queue.length >= MAX_QUEUE) {
      this.queue.splice(0, this.queue.length - MAX_QUEUE + 1);
    }
    this.queue.push(ev);
  }
}
