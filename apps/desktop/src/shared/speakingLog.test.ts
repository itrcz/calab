import { describe, expect, it } from 'vitest';
import {
  MAX_SPEAKING_LOG_BATCH,
  MAX_SPEAKING_LOG_PARTICIPANTS,
  MAX_SPEAKING_SPAN_MS,
  parseSpeakingLogBatch,
  parseSpeakingLogEvent,
} from './speakingLog';

describe('speaking log IPC contract validation', () => {
  it('parses room_enter, room_participants, speak, and room_leave events', () => {
    const enter = parseSpeakingLogEvent({
      v: 1,
      type: 'room_enter',
      ts_ms: 1_700_000_000_000,
      room_id: 'room-1',
      room_name: '  Product\nSync  ',
      participants: [
        { id: 'u1', name: 'Alice\tSmith', self: true },
        { id: 'u1', name: 'Duplicate Alice', self: false },
        { id: 'u2', name: 'Bob', self: false },
      ],
    });
    expect(enter).toEqual({
      v: 1,
      type: 'room_enter',
      ts_ms: 1_700_000_000_000,
      room_id: 'room-1',
      room_name: 'Product Sync',
      participants: [
        { id: 'u1', name: 'Alice Smith', self: true },
        { id: 'u2', name: 'Bob', self: false },
      ],
    });

    const speak = parseSpeakingLogEvent({
      v: 1,
      type: 'speak',
      start_ms: 1_700_000_001_000,
      end_ms: 1_700_000_004_250,
      room_id: 'room-1',
      room_name: 'Product',
      user_id: 'u2',
      name: 'Bob\x00',
      self: false,
    });
    expect(speak).toEqual({
      v: 1,
      type: 'speak',
      start_ms: 1_700_000_001_000,
      end_ms: 1_700_000_004_250,
      room_id: 'room-1',
      room_name: 'Product',
      user_id: 'u2',
      name: 'Bob',
      self: false,
    });

    const leave = parseSpeakingLogEvent({
      v: 1,
      type: 'room_leave',
      ts_ms: 1_700_000_010_000,
      room_id: 'room-1',
      room_name: '',
    });
    expect(leave).toEqual({
      v: 1,
      type: 'room_leave',
      ts_ms: 1_700_000_010_000,
      room_id: 'room-1',
      room_name: 'room-1',
    });
  });

  it('rejects malformed events and clamps overly long speak spans', () => {
    expect(parseSpeakingLogEvent(null)).toBeNull();
    expect(parseSpeakingLogEvent({ type: 'unknown', ts_ms: 1, room_id: 'r1' })).toBeNull();
    expect(parseSpeakingLogEvent({ type: 'room_leave', ts_ms: 0, room_id: 'r1' })).toBeNull();
    expect(parseSpeakingLogEvent({ type: 'room_leave', ts_ms: Number.NaN, room_id: 'r1' })).toBeNull();
    expect(parseSpeakingLogEvent({ type: 'room_leave', ts_ms: 1000, room_id: '   ' })).toBeNull();
    expect(
      parseSpeakingLogEvent({
        type: 'speak',
        start_ms: 2000,
        end_ms: 2000,
        room_id: 'r1',
        room_name: 'R',
        user_id: 'u1',
        name: 'A',
      }),
    ).toBeNull();
    expect(
      parseSpeakingLogEvent({
        type: 'speak',
        start_ms: 2000,
        end_ms: 3000,
        room_id: 'r1',
        room_name: 'R',
        user_id: '',
        name: 'A',
      }),
    ).toBeNull();

    const clamped = parseSpeakingLogEvent({
      type: 'speak',
      start_ms: 1_000_000,
      end_ms: 1_000_000 + MAX_SPEAKING_SPAN_MS * 5,
      room_id: 'r1',
      room_name: 'R',
      user_id: 'u1',
      name: 'Alice',
    });
    expect(clamped?.type).toBe('speak');
    if (clamped?.type === 'speak') {
      expect(clamped.end_ms).toBe(1_000_000 + MAX_SPEAKING_SPAN_MS);
    }
  });

  it('caps batch size and participant count', () => {
    const hugeParticipants = Array.from({ length: MAX_SPEAKING_LOG_PARTICIPANTS + 20 }, (_, i) => ({
      id: `u${i}`,
      name: `User ${i}`,
      self: i === 0,
    }));
    const roomEv = parseSpeakingLogEvent({
      type: 'room_participants',
      ts_ms: 1_700_000_000_000,
      room_id: 'r1',
      room_name: 'Big',
      participants: hugeParticipants,
    });
    expect(roomEv?.type === 'room_participants' ? roomEv.participants.length : 0).toBe(MAX_SPEAKING_LOG_PARTICIPANTS);

    const hugeBatch = Array.from({ length: MAX_SPEAKING_LOG_BATCH + 15 }, (_, i) => ({
      type: 'room_leave',
      ts_ms: 1_700_000_000_000 + i,
      room_id: 'r1',
      room_name: 'R',
    }));
    expect(parseSpeakingLogBatch(hugeBatch)).toHaveLength(MAX_SPEAKING_LOG_BATCH);
    expect(parseSpeakingLogBatch('not-an-array')).toEqual([]);
  });
});
