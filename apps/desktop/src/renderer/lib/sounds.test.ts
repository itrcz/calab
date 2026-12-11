import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROOM_AUDIO_CUES } from '../../shared/hostRoomAudio';
import manifest from '../assets/sounds/manifest.json';
import { CueFloor, FILE_SOUNDS, LATE_START_MS, LINK_SETTLE_MS, ROOM_CUE_GAP_MS, SAMPLE_RATE, SOUNDS, SOUND_EVENTS, WAKE_HOLD_MS, createGate, durationMs, synth } from './sounds';

describe('event sounds', () => {
  it('every event has a sound of at most 300 ms (docs/09 #29)', () => {
    for (const name of SOUND_EVENTS) {
      expect(SOUNDS[name].length).toBeGreaterThan(0);
      expect(durationMs(name)).toBeLessThanOrEqual(300);
    }
  });

  it('names every event and built-in clip in the native room audio cues (ADR-0149)', () => {
    expect([...ROOM_AUDIO_CUES].sort()).toEqual([...SOUND_EVENTS, ...manifest.sounds.map(s => `builtin:${s.id}`)].sort());
  });

  it('synthesises click-free PCM within the headroom', () => {
    for (const name of SOUND_EVENTS) {
      const pcm = synth(SOUNDS[name]);
      expect(Math.abs(pcm.length - (durationMs(name) / 1000) * SAMPLE_RATE)).toBeLessThanOrEqual(2);
      let peak = 0;
      for (const v of pcm) peak = Math.max(peak, Math.abs(v));
      expect(peak).toBeGreaterThan(1000);
      expect(peak).toBeLessThanOrEqual(Math.round(0.32 * 32767));
      // Starts and ends silent (attack / release ramps).
      expect(Math.abs(pcm[0] ?? 1)).toBe(0);
      expect(Math.abs(pcm[pcm.length - 1] ?? 1)).toBeLessThan(200);
    }
  });
});

describe('sound rate limit', () => {
  it('a new message sounds at most once per 2 s', () => {
    const gate = createGate();
    expect(gate.allow('message', 0)).toBe(true);
    expect(gate.allow('message', 500)).toBe(false);
    expect(gate.allow('message', 1999)).toBe(false);
    expect(gate.allow('message', 2000)).toBe(true);
    expect(gate.allow('message', 3000)).toBe(false);
  });

  it('events are limited independently; others use the short burst gap', () => {
    const gate = createGate();
    expect(gate.allow('message', 0)).toBe(true);
    expect(gate.allow('mention', 10)).toBe(true);
    expect(gate.allow('join', 20)).toBe(true);
    expect(gate.allow('join', 100)).toBe(false);
    expect(gate.allow('join', 200)).toBe(true);
  });

  it('a forced preview counts as a play', () => {
    const gate = createGate();
    gate.mark('message', 0);
    expect(gate.allow('message', 1000)).toBe(false);
    expect(gate.allow('message', 2000)).toBe(true);
  });
});

describe('bundled event sounds', () => {
  it('every event plays its own MP3 from tools/gen-event-sounds.py', () => {
    const urls = SOUND_EVENTS.map((name) => FILE_SOUNDS[name]);
    for (const url of urls) expect(url).toMatch(/\.mp3/);
    expect(new Set(urls).size).toBe(SOUND_EVENTS.length);
    expect(FILE_SOUNDS.message).toMatch(/message\.mp3/);
    expect(FILE_SOUNDS.streamEnd).toMatch(/stream-end\.mp3/);
  });
});

describe('stream viewer sounds', () => {
  it('a viewer coming and going in bursts sounds at most once per second each', () => {
    const gate = createGate();
    expect(gate.allow('watchStart', 0)).toBe(true);
    expect(gate.allow('watchStop', 100)).toBe(true);
    expect(gate.allow('watchStart', 500)).toBe(false);
    expect(gate.allow('watchStop', 900)).toBe(false);
    expect(gate.allow('watchStart', 1000)).toBe(true);
  });
});

describe('room cues share one floor and skip the resync (CBF-291)', () => {
  it('a burst of mixed room cues takes the floor once', () => {
    const f = new CueFloor();
    expect(f.take(false, 10_000)).toBe(true);
    expect(f.take(false, 10_000)).toBe(false);
    expect(f.take(false, 10_000 + ROOM_CUE_GAP_MS - 1)).toBe(false);
    expect(f.take(false, 10_000 + ROOM_CUE_GAP_MS)).toBe(true);
  });

  it('nothing of others while asleep, the wake hold, a link down or its settle; my own always', () => {
    const f = new CueFloor();
    f.sleep();
    expect(f.take(false, 1_000_000)).toBe(false);
    f.wake(1_000_000);
    expect(f.take(false, 1_000_000 + WAKE_HOLD_MS - 1)).toBe(false);
    expect(f.take(true, 1_000_000 + WAKE_HOLD_MS - 1)).toBe(true);
    expect(f.take(false, 1_000_000 + WAKE_HOLD_MS + ROOM_CUE_GAP_MS)).toBe(true);
    // The link comes back during a wake hold: the hold ends LINK_SETTLE_MS after it.
    f.wake(2_000_000);
    f.link('reconnecting', 2_001_000);
    expect(f.take(false, 2_005_000)).toBe(false);
    f.link('connected', 2_006_000);
    expect(f.take(false, 2_006_000 + LINK_SETTLE_MS - 1)).toBe(false);
    expect(f.take(false, 2_006_000 + LINK_SETTLE_MS)).toBe(true);
    // Out of voice: nothing held.
    f.link('reconnecting', 3_000_000);
    f.link('idle', 3_000_001);
    expect(f.take(false, 3_000_002)).toBe(true);
  });
});

describe('playSound after sleep and reconnect (CBF-291)', () => {
  type Fake = { url: string; paused: boolean; fire: (ev: string) => void };
  let made: Fake[] = [];
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    vi.setSystemTime(1_000_000);
    made = [];
    vi.stubGlobal('Audio', function FakeAudio(this: Record<string, unknown>, url?: string) {
      const listeners = new Map<string, () => void>();
      const rec: Fake = { url: String(url), paused: false, fire: (ev) => listeners.get(ev)?.() };
      made.push(rec);
      Object.assign(this, {
        volume: 1,
        play: () => Promise.resolve(),
        pause: () => void (rec.paused = true),
        setSinkId: () => Promise.resolve(),
        addEventListener: (ev: string, fn: () => void) => void listeners.set(ev, fn),
      });
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const names = (): string[] => made.map((m) => m.url.replace(/^.*\/([a-z-]+)\.mp3.*$/, '$1'));

  it('the wake sequence voices one «reconnect» and none of the replayed peer events', async () => {
    const s = await import('./sounds');
    s.cuesLink('connected');
    vi.advanceTimersByTime(60_000);
    s.cuesAsleep();
    vi.advanceTimersByTime(30 * 60_000); // the lid closed half an hour
    s.cuesAwake();
    vi.advanceTimersByTime(5_000);
    // LiveKit notices the dead link: Reconnecting (the «disconnect» cue first, then the phase).
    s.playSound('disconnect');
    s.cuesLink('reconnecting');
    s.playSound('leave'); // a peer gone while I slept (the gateway resync)
    vi.advanceTimersByTime(3_000);
    // Resumed / restarted: Connected → «reconnect», the phase, then LiveKit's buffered events in the same run.
    s.playSound('reconnect', { own: true });
    s.cuesLink('connected');
    for (let i = 0; i < 5; i++) s.playSound('join');
    s.playSound('leave');
    s.playSound('streamStart');
    vi.advanceTimersByTime(1_500);
    s.playSound('join'); // the gateway's READY a moment later
    expect(names()).toEqual(['reconnect']);
  });

  it('a person joining and leaving while I am awake sounds as before; my own join sounds once', async () => {
    const s = await import('./sounds');
    s.cuesLink('connecting');
    s.playSound('join'); // a peer event while I connect: not voiced
    s.cuesLink('connected');
    s.playSound('join', { own: true });
    s.playSound('join', { own: true });
    vi.advanceTimersByTime(30_000);
    s.playSound('join');
    vi.advanceTimersByTime(5_000);
    s.playSound('leave');
    expect(names()).toEqual(['join', 'join', 'leave']);
  });

  it('a wall-clock jump back does not silence the room cues of others', async () => {
    const s = await import('./sounds');
    s.cuesLink('connected');
    vi.advanceTimersByTime(10_000);
    s.playSound('join');
    vi.setSystemTime(Date.now() - 3_600_000); // the clock set back an hour (performance.now runs on)
    vi.advanceTimersByTime(5_000);
    s.playSound('leave');
    expect(names()).toEqual(['join', 'leave']);
  });

  it('my own cue cuts a room cue still playing: never two over each other', async () => {
    const s = await import('./sounds');
    vi.advanceTimersByTime(10_000);
    s.playSound('join');
    vi.advanceTimersByTime(100);
    s.playSound('disconnect', { own: true });
    expect(names()).toEqual(['join', 'disconnect']);
    expect(made[0]?.paused).toBe(true);
    expect(made[1]?.paused).toBe(false);
  });

  it('a cue whose playback starts late (the output stalled through sleep) is stopped unheard', async () => {
    const s = await import('./sounds');
    s.playSound('message');
    vi.advanceTimersByTime(LATE_START_MS + 1);
    made[0]?.fire('playing');
    expect(made[0]?.paused).toBe(true);
    s.playSound('mention');
    vi.advanceTimersByTime(50);
    made[1]?.fire('playing');
    expect(made[1]?.paused).toBe(false);
  });
});

describe('a native-audio room holds the session (ADR-0149)', () => {
  it('rings nothing through the page while native room audio is routed, and rings again after', async () => {
    const made = vi.fn();
    vi.stubGlobal('Audio', function FakeAudio(this: Record<string, unknown>, url?: string) {
      made(url);
      Object.assign(this, { volume: 1, play: () => Promise.resolve(), pause: () => undefined, removeAttribute: () => undefined, setSinkId: () => Promise.resolve() });
    });
    try {
      const { currentRing, routeCues, startRing, stopRing } = await import('./sounds');
      const route = vi.fn();
      routeCues(route);
      startRing('call-incoming');
      expect(made).not.toHaveBeenCalled();
      expect(currentRing()).toBeNull();
      routeCues(null);
      startRing('call-incoming');
      expect(made).toHaveBeenCalledOnce();
      expect(currentRing()).toBe('call-incoming');
      stopRing();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
