import { describe, expect, it } from 'vitest';
import { MAX_OPEN_SPAN_MS, MIN_SPAN_MS, SpeakingLogTracker } from './speakingLog';

describe('SpeakingLogTracker', () => {
  const resolve = (id: string) => ({
    name: id === 'u1' ? 'Alice' : id === 'u2' ? 'Bob' : 'Carol',
    self: id === 'u1',
  });

  it('tracks room enter, participant dedup, speaking spans, and room leave', () => {
    const tr = new SpeakingLogTracker();
    tr.enterRoom(
      'r1',
      'Product',
      [
        { id: 'u2', name: 'Bob', self: false },
        { id: 'u1', name: 'Alice', self: true },
      ],
      1000,
    );

    // Same participant set in another order must not emit a duplicate room_participants event.
    tr.updateParticipants(
      [
        { id: 'u1', name: 'Alice', self: true },
        { id: 'u2', name: 'Bob', self: false },
      ],
      1500,
    );
    // Adding Carol emits room_participants.
    tr.updateParticipants(
      [
        { id: 'u1', name: 'Alice', self: true },
        { id: 'u2', name: 'Bob', self: false },
        { id: 'u3', name: 'Carol', self: false },
      ],
      2000,
    );

    // Bob speaks for 2.5s; Alice has a 50ms blip (ignored) then overlaps Bob.
    tr.updateSpeaking({ u2: true }, resolve, 3000);
    tr.updateSpeaking({ u2: true, u1: true }, resolve, 4000);
    tr.updateSpeaking({ u2: true }, resolve, 4000 + MIN_SPAN_MS - 20);
    tr.updateSpeaking({ u2: false, u1: true }, resolve, 5500);
    // Leaving closes Alice's open span and emits room_leave.
    tr.leaveRoom(7000);

    expect(tr.drain()).toEqual([
      {
        v: 1,
        type: 'room_enter',
        ts_ms: 1000,
        room_id: 'r1',
        room_name: 'Product',
        participants: [
          { id: 'u1', name: 'Alice', self: true },
          { id: 'u2', name: 'Bob', self: false },
        ],
      },
      {
        v: 1,
        type: 'room_participants',
        ts_ms: 2000,
        room_id: 'r1',
        room_name: 'Product',
        participants: [
          { id: 'u1', name: 'Alice', self: true },
          { id: 'u2', name: 'Bob', self: false },
          { id: 'u3', name: 'Carol', self: false },
        ],
      },
      {
        v: 1,
        type: 'speak',
        start_ms: 3000,
        end_ms: 5500,
        room_id: 'r1',
        room_name: 'Product',
        user_id: 'u2',
        name: 'Bob',
        self: false,
      },
      {
        v: 1,
        type: 'speak',
        start_ms: 5500,
        end_ms: 7000,
        room_id: 'r1',
        room_name: 'Product',
        user_id: 'u1',
        name: 'Alice',
        self: true,
      },
      {
        v: 1,
        type: 'room_leave',
        ts_ms: 7000,
        room_id: 'r1',
        room_name: 'Product',
      },
    ]);
  });

  it('closes the previous room automatically when switching rooms', () => {
    const tr = new SpeakingLogTracker();
    tr.enterRoom('r1', 'Room A', [{ id: 'u1', name: 'Alice', self: true }], 1000);
    tr.updateSpeaking({ u1: true }, resolve, 1200);
    tr.enterRoom('r2', 'Room B', [{ id: 'u1', name: 'Alice', self: true }], 3000);

    const events = tr.drain();
    expect(events.map((e) => `${e.type}:${e.room_id}`)).toEqual([
      'room_enter:r1',
      'speak:r1',
      'room_leave:r1',
      'room_enter:r2',
    ]);
  });

  it('checkpoints long continuous utterances and clamps sleep/clock jumps', () => {
    const tr = new SpeakingLogTracker();
    tr.enterRoom('r1', 'Product', [{ id: 'u2', name: 'Bob', self: false }], 1000);
    tr.drain();

    tr.updateSpeaking({ u2: true }, resolve, 2000);
    tr.checkpointLongSpans(2000 + MAX_OPEN_SPAN_MS - 1);
    expect(tr.hasPending).toBe(false);

    tr.checkpointLongSpans(2000 + MAX_OPEN_SPAN_MS);
    expect(tr.drain()).toEqual([
      {
        v: 1,
        type: 'speak',
        start_ms: 2000,
        end_ms: 2000 + MAX_OPEN_SPAN_MS,
        room_id: 'r1',
        room_name: 'Product',
        user_id: 'u2',
        name: 'Bob',
        self: false,
      },
    ]);

    // Simulated laptop sleep jump of 2 hours while speaking flag stayed true.
    tr.updateSpeaking({ u2: false }, resolve, 2000 + MAX_OPEN_SPAN_MS + 7_200_000);
    const afterWake = tr.drain();
    expect(afterWake).toHaveLength(1);
    const ev = afterWake[0];
    expect(ev?.type).toBe('speak');
    if (ev?.type === 'speak') {
      expect(ev.end_ms - ev.start_ms).toBe(MAX_OPEN_SPAN_MS);
    }
  });
});
