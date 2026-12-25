import { describe, expect, it, vi } from 'vitest';

vi.mock('../../platform', () => ({ platform: {} }));
import { ScreenSharePreset } from '@calaba/protocol';
import { screenPublishOptions, type SenderLock } from './screenShare';
import {
  ShareModeController,
  economyOption,
  minFps,
  modeTarget,
  modeWithin,
  restoreOption,
  shareLimits,
  topLayerScale,
  type CaptureTrack,
  type SentLayer,
  type ShareEncodingContext,
  type ShareLimits,
  type ShareMode,
  type ShareModeState,
} from './shareMode';

/**
 * CBF-338 (docs/02 «Смена режима на ходу»): the mode of a running stream changes on the same
 * capture track and the same sender. The fakes below are the only two objects a switch touches;
 * the spec's acceptance checks Q3–Q5 and the resync of Q6 are the cases here.
 */

const ECONOMY: ShareMode = { preset: ScreenSharePreset.ECONOMY, fps: 5 };
const H720: ShareMode = { preset: ScreenSharePreset.H720, fps: 15 };
const H1080: ShareMode = { preset: ScreenSharePreset.H1080, fps: 15 };
const NO_LIMITS: ShareLimits = { roomMax: ScreenSharePreset.ORIGINAL, planMax: undefined, fpsMax: undefined };
const H264: ShareEncodingContext = { codec: 'h264', hint: 'detail', layout: { width: 1920, height: 1080, scales: [3] } };
const AV1: ShareEncodingContext = { codec: 'av1', hint: 'detail', layout: null };

const tick = (ms = 1): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A display capture: `applyConstraints` settles later, the settings report the frame rate cap. */
function fakeTrack(width: number, height: number, fps: number) {
  let constraints: MediaTrackConstraints = { width: { exact: width }, height: { exact: height }, frameRate: { ideal: fps, max: fps } };
  const t = {
    /** The frame size now: a shared window that was resized changes it. */
    size: { width, height },
    /** Chromium restarts a tab capture on a new frame rate: the settings name this size until `settle()`. */
    transient: null as { width: number; height: number } | null,
    restarting: false,
    settle: () => void (t.restarting = false),
    calls: [] as MediaTrackConstraints[],
    /** Return true to reject this call. */
    refuse: (_c: MediaTrackConstraints, _n: number): boolean => false,
    gate: null as Promise<void> | null,
    getConstraints: () => structuredClone(constraints),
    getSettings: () => ({ ...(t.restarting && t.transient ? t.transient : t.size), frameRate: (constraints.frameRate as ConstrainDoubleRange).max }) as MediaTrackSettings,
    applyConstraints: async (c: MediaTrackConstraints = {}) => {
      t.calls.push(structuredClone(c));
      const n = t.calls.length;
      await (t.gate ?? tick());
      if (t.refuse(c, n)) throw new Error('OverconstrainedError');
      constraints = structuredClone(c);
      t.restarting = t.transient !== null;
    },
  };
  return t;
}

/** A sender with the encodings of a share published at `mode` (thumb scale 3, dynacast may switch `active`). */
function fakeSender(mode: ShareMode, ctx: ShareEncodingContext) {
  const o = screenPublishOptions(ctx.codec, mode.preset, ctx.hint, mode.fps, ctx.layout);
  const thumb = o.screenShareSimulcastLayers?.[0]?.encoding;
  let applied: RTCRtpEncodingParameters[] = [
    { rid: 'q', active: true, scaleResolutionDownBy: 3, maxBitrate: thumb?.maxBitrate, maxFramerate: thumb?.maxFramerate },
    { rid: 'h', active: true, scaleResolutionDownBy: 1, maxBitrate: o.screenShareEncoding?.maxBitrate, maxFramerate: o.screenShareEncoding?.maxFramerate },
  ];
  const s = {
    writes: 0,
    /** 'reject' — throws, nothing applied; 'ignore' — resolves, nothing applied. */
    fault: (_n: number): 'reject' | 'ignore' | null => null,
    get applied() {
      return applied;
    },
    set applied(v: RTCRtpEncodingParameters[]) {
      applied = v;
    },
    getParameters: () => ({ encodings: applied.map((e) => ({ ...e })) }) as unknown as RTCRtpSendParameters,
    setParameters: async (p: RTCRtpSendParameters) => {
      s.writes++;
      const f = s.fault(s.writes);
      await tick();
      if (f === 'reject') throw new Error('InvalidModificationError');
      if (f === null) applied = p.encodings.map((e) => ({ ...e }));
    },
  };
  return s;
}

function mutex(): SenderLock & { taken: number } {
  let tail = Promise.resolve();
  const m = {
    taken: 0,
    lock() {
      m.taken++;
      let release!: () => void;
      const prev = tail;
      tail = new Promise<void>((r) => (release = r));
      return prev.then(() => release);
    },
  };
  return m;
}

function setup(start: ShareMode, ctx: ShareEncodingContext = H264, size = { width: 1920, height: 1080 }) {
  const track = fakeTrack(size.width, size.height, start.fps);
  const env = {
    track,
    sender: fakeSender(start, ctx),
    /** Backup-codec senders. */
    backups: [] as ReturnType<typeof fakeSender>[],
    lock: mutex(),
    limits: NO_LIMITS,
    states: [] as ShareModeState[],
    applied: 0,
    failures: [] as boolean[],
  };
  const ctl = new ShareModeController(
    {
      track,
      senders: () => [env.sender, ...env.backups],
      lock: env.lock,
      ctx,
      limits: () => env.limits,
      onChange: (s) => env.states.push(s),
      onApplied: () => env.applied++,
      onFailure: (_e, undone) => env.failures.push(undone),
    },
    start,
  );
  return { ...env, env, ctl };
}

const top = (s: { applied: RTCRtpEncodingParameters[] }): RTCRtpEncodingParameters => s.applied.find((e) => e.rid === 'h') as RTCRtpEncodingParameters;
const thumb = (s: { applied: RTCRtpEncodingParameters[] }): RTCRtpEncodingParameters => s.applied.find((e) => e.rid === 'q') as RTCRtpEncodingParameters;

describe('target parameters come from screenPublishOptions', () => {
  it('«Экономия» in H.264 «Текст» carries the +40 % caps of a share started in it', () => {
    const t = modeTarget(ECONOMY, H264, { width: 1280, height: 720 });
    expect(t.top).toEqual({ maxBitrate: 560_000, maxFramerate: 5, scale: 1 });
    expect(t.thumb).toEqual({ maxBitrate: 350_000, maxFramerate: 5 });
  });

  it('AV1 and «Видео» take the plain caps', () => {
    expect(modeTarget(ECONOMY, AV1, { width: 1280, height: 720 }).top.maxBitrate).toBe(400_000);
    expect(modeTarget(H720, { ...H264, hint: 'motion' }, { width: 1280, height: 720 }).top.maxBitrate).toBe(1_000_000);
  });

  it('a capture larger than the preset is brought into its box by the encoder, the native preset never', () => {
    expect(topLayerScale('av1', ScreenSharePreset.ECONOMY, 1920, 1080)).toBe(1.5);
    expect(topLayerScale('h264', ScreenSharePreset.ECONOMY, 1920, 1080)).toBe(1.5);
    expect(topLayerScale('av1', ScreenSharePreset.H720, 1280, 720)).toBe(1);
    expect(topLayerScale('av1', ScreenSharePreset.H1080, 1104, 720)).toBe(1);
    expect(topLayerScale('av1', ScreenSharePreset.ORIGINAL, 2560, 1600)).toBe(1);
    expect(topLayerScale('av1', ScreenSharePreset.ECONOMY, 2560, 1600)).toBeCloseTo(1600 / 720);
  });

  it('H.264 keeps the scaled full layer even (hardware encoders take nothing else)', () => {
    const s = topLayerScale('h264', ScreenSharePreset.ECONOMY, 1656, 1076);
    for (const side of [1656 / s, 1076 / s]) {
      expect(Math.floor(side) % 2).toBe(0);
      expect(side - Math.floor(side)).toBeLessThan(0.5);
    }
    // «До 720p» is a limit: the even size is looked for below it only.
    expect(1076 / s).toBeLessThanOrEqual(720);
    expect(1656 / s).toBeLessThanOrEqual(1280);
  });
});

describe('limits (the picker’s rule)', () => {
  it('lowers the preset to the room and the plan, the frame rate to the cap', () => {
    expect(modeWithin(ScreenSharePreset.H1080, NO_LIMITS)).toEqual(H1080);
    expect(modeWithin(ScreenSharePreset.H1080, shareLimits(ScreenSharePreset.H720, undefined, undefined))).toEqual(H720);
    expect(modeWithin(ScreenSharePreset.ORIGINAL, shareLimits(undefined, undefined, undefined))).toEqual(H1080);
    expect(modeWithin(ScreenSharePreset.ORIGINAL, shareLimits(ScreenSharePreset.ORIGINAL, ScreenSharePreset.H720, 10))).toEqual({ preset: ScreenSharePreset.H720, fps: 10 });
    expect(modeWithin(ScreenSharePreset.ECONOMY, shareLimits(undefined, undefined, 3))).toEqual({ preset: ScreenSharePreset.ECONOMY, fps: 3 });
  });

  it('minFps: 0 and undefined mean no cap', () => {
    expect(minFps(0, undefined)).toBeUndefined();
    expect(minFps(15, 0)).toBe(15);
    expect(minFps(undefined, 10)).toBe(10);
    expect(minFps(15, 10)).toBe(10);
  });
});

describe('ShareModeController', () => {
  it('1080p → «Экономия» → 1080p three times on the same track and sender (Q1)', async () => {
    const { ctl, track, sender, lock, env } = setup(H1080);
    const before = sender.applied.map((e) => ({ ...e }));
    for (let i = 0; i < 3; i++) {
      expect(await ctl.economy()).toBe(true);
      expect(ctl.state).toMatchObject({ current: ECONOMY, original: H1080, pending: null, error: null });
      expect(top(sender)).toEqual({ rid: 'h', active: true, scaleResolutionDownBy: 1.5, maxBitrate: 560_000, maxFramerate: 5 });
      expect(thumb(sender)).toEqual({ rid: 'q', active: true, scaleResolutionDownBy: 3, maxBitrate: 350_000, maxFramerate: 5 });
      expect(track.getSettings().frameRate).toBe(5);
      expect(await ctl.restore()).toBe(true);
      expect(ctl.state).toMatchObject({ current: H1080, pending: null, error: null });
      expect(sender.applied).toEqual(before);
      expect(track.getSettings().frameRate).toBe(15);
    }
    // Only the frame rate of the capture was asked to change: the size constraints went back as they were.
    expect(track.calls).toHaveLength(6);
    for (const c of track.calls) expect(c).toMatchObject({ width: { exact: 1920 }, height: { exact: 1080 } });
    expect(sender.writes).toBe(6);
    expect(lock.taken).toBe(6);
    expect(env.applied).toBe(6);
  });

  it('720p → «Экономия»: the capture size and the layer scale stay, frame rate and bitrate caps change (Q2)', async () => {
    const { ctl, sender, env } = setup(H720, AV1, { width: 1280, height: 720 });
    expect(top(sender)).toMatchObject({ maxBitrate: 1_000_000, maxFramerate: 15 });
    await ctl.economy();
    expect(top(sender)).toMatchObject({ scaleResolutionDownBy: 1, maxBitrate: 400_000, maxFramerate: 5 });
    expect(thumb(sender)).toMatchObject({ scaleResolutionDownBy: 3, maxBitrate: 250_000, maxFramerate: 5 });
    await ctl.restore();
    expect(top(sender)).toMatchObject({ scaleResolutionDownBy: 1, maxBitrate: 1_000_000, maxFramerate: 15 });
    // pending → confirmed, twice.
    expect(env.states.map((s) => [s.pending?.preset ?? null, s.current.preset])).toEqual([
      [ScreenSharePreset.ECONOMY, ScreenSharePreset.H720],
      [null, ScreenSharePreset.ECONOMY],
      [ScreenSharePreset.H720, ScreenSharePreset.ECONOMY],
      [null, ScreenSharePreset.H720],
    ]);
  });

  it('a layer dynacast switched off stays off, and a dynacast write waiting on the lock is not lost', async () => {
    const { ctl, sender, lock } = setup(H1080);
    sender.applied = sender.applied.map((e) => (e.rid === 'h' ? { ...e, active: false } : e));
    const switching = ctl.economy();
    // Dynacast enables the full layer while the switch runs: it waits for the lock, then applies on top.
    const dynacast = (async () => {
      const unlock = await lock.lock();
      const p = sender.getParameters();
      for (const e of p.encodings) if (e.rid === 'h') e.active = true;
      await sender.setParameters(p);
      unlock();
    })();
    await Promise.all([switching, dynacast]);
    expect(top(sender)).toMatchObject({ active: true, maxBitrate: 560_000, maxFramerate: 5 });
  });

  it('the encoder refuses after the capture changed: the previous mode is put back, no success is reported (Q3)', async () => {
    const { ctl, track, sender, env } = setup(H1080);
    const before = sender.applied.map((e) => ({ ...e }));
    sender.fault = (n) => (n === 1 ? 'reject' : null);
    expect(await ctl.economy()).toBe(false);
    expect(ctl.state).toMatchObject({ current: H1080, pending: null, error: 'failed', actual: null });
    expect(sender.applied).toEqual(before);
    expect(track.getSettings().frameRate).toBe(15);
    expect(track.calls).toHaveLength(2); // changed, then put back
    expect(env.failures).toEqual([true]);
    expect(env.applied).toBe(0);
    // The same button works again.
    expect(await ctl.economy()).toBe(true);
    expect(ctl.state).toMatchObject({ current: ECONOMY, error: null });
  });

  it('a sender that resolves without taking the parameters is a failure, not a success (Q3)', async () => {
    const { ctl, sender } = setup(H1080);
    sender.fault = (n) => (n === 1 ? 'ignore' : null);
    expect(await ctl.economy()).toBe(false);
    expect(ctl.state).toMatchObject({ current: H1080, error: 'failed' });
  });

  it('the capture refuses the new frame rate: nothing changed, the stream goes on in its mode', async () => {
    const { ctl, track, sender } = setup(H1080);
    track.refuse = (_c, n) => n === 1;
    expect(await ctl.economy()).toBe(false);
    expect(ctl.state).toMatchObject({ current: H1080, error: 'failed' });
    expect(sender.writes).toBe(0);
    expect(track.getSettings().frameRate).toBe(15);
    // A capture that refused was not changed: it is not asked to take its own constraints back.
    expect(track.calls).toHaveLength(1);
    // Even a capture that now refuses everything (a window that changed size under its pin) is «failed», not «diverged».
    track.refuse = () => true;
    expect(await ctl.economy()).toBe(false);
    expect(ctl.state).toMatchObject({ current: H1080, error: 'failed', actual: null });
  });

  it('the undo fails too: the state says what is really set and «Повторить» finishes the switch (Q3)', async () => {
    const { ctl, track, sender, env } = setup(H1080);
    sender.fault = () => 'reject';
    track.refuse = (_c, n) => n === 2; // the capture took 5 fps and refuses to go back
    expect(await ctl.economy()).toBe(false);
    expect(ctl.state).toMatchObject({
      current: H1080,
      pending: null,
      error: 'diverged',
      actual: { captureFps: 5, maxFramerate: 15, maxBitrate: 2_800_000, frame: { width: 1920, height: 1080 } },
    });
    expect(env.failures).toEqual([false]);
    // No other action while it is like this; the retry repeats the switch that was asked for.
    sender.fault = () => null;
    track.refuse = () => false;
    expect(await ctl.retry()).toBe(true);
    expect(ctl.state).toMatchObject({ current: ECONOMY, error: null, actual: null });
    expect(top(sender)).toMatchObject({ maxBitrate: 560_000, maxFramerate: 5 });
    expect(await ctl.retry()).toBe(false); // nothing to retry any more
  });

  it('a second press while the switch runs starts nothing (Q4)', async () => {
    const { ctl, track, sender, env } = setup(H1080);
    const first = ctl.economy();
    expect(ctl.state.pending).toEqual(ECONOMY);
    expect(await ctl.economy()).toBe(false);
    expect(await ctl.restore()).toBe(false);
    expect(await first).toBe(true);
    expect(track.calls).toHaveLength(1);
    expect(sender.writes).toBe(1);
    expect(env.states).toHaveLength(2);
  });

  it('the stream stopped mid-switch: the late result changes nothing and is not reported (Q4)', async () => {
    const { ctl, track, sender, env } = setup(H1080);
    let release!: () => void;
    track.gate = new Promise<void>((r) => (release = r));
    const switching = ctl.economy();
    await tick();
    expect(env.states).toHaveLength(1); // «Применяем…»
    ctl.dispose(); // stop / another window / left the room
    release();
    expect(await switching).toBe(false);
    expect(env.states).toHaveLength(1);
    expect(sender.writes).toBe(0);
    expect(env.failures).toEqual([]);
    // Nothing starts on a disposed share either.
    expect(await ctl.economy()).toBe(false);
    expect(await ctl.resync()).toBe(false);
  });

  it('another window mid-switch: the new share starts in its own mode, the old result does not reach it (Q4)', async () => {
    const old = setup(H1080);
    let release!: () => void;
    old.track.gate = new Promise<void>((r) => (release = r));
    const switching = old.ctl.economy();
    await tick();
    old.ctl.dispose();
    const next = setup(H1080);
    release();
    await switching;
    await tick(5);
    expect(next.ctl.state).toMatchObject({ original: H1080, current: H1080, pending: null, error: null });
    expect(next.env.states).toEqual([]);
    expect(next.sender.writes).toBe(0);
  });

  it('started in «Экономия»: no earlier mode is invented, there is nothing to return to (Q5)', async () => {
    const { ctl, track } = setup(ECONOMY, H264, { width: 1280, height: 720 });
    expect(economyOption(ctl.state, NO_LIMITS)).toBeNull();
    expect(restoreOption(ctl.state, NO_LIMITS)).toEqual({ kind: 'none' });
    expect(await ctl.restore()).toBe(false);
    expect(await ctl.economy()).toBe(false);
    expect(track.calls).toHaveLength(0);
  });

  it('«Максимум» → «Экономия» → «Максимум»: the native capture is scaled by the encoder and comes back whole (Q5)', async () => {
    const original: ShareMode = { preset: ScreenSharePreset.ORIGINAL, fps: 30 };
    const { ctl, sender, track } = setup(original, AV1, { width: 2560, height: 1600 });
    await ctl.economy();
    expect(top(sender).scaleResolutionDownBy).toBeCloseTo(1600 / 720);
    expect(top(sender)).toMatchObject({ maxBitrate: 400_000, maxFramerate: 5 });
    await ctl.restore();
    expect(top(sender)).toMatchObject({ scaleResolutionDownBy: 1, maxBitrate: 4_000_000, maxFramerate: 30 });
    expect(track.getSettings().frameRate).toBe(30);
    expect(ctl.state.current).toEqual(original);
  });

  it('the limits changed before the return: the best allowed mode is offered and applied, never above it (Q5)', async () => {
    const { ctl, env, sender } = setup(H1080);
    await ctl.economy();
    env.limits = shareLimits(ScreenSharePreset.H720, undefined, undefined);
    expect(restoreOption(ctl.state, env.limits)).toEqual({ kind: 'restore', mode: H720, limited: true });
    expect(await ctl.restore()).toBe(true);
    expect(ctl.state).toMatchObject({ current: H720, original: H1080 });
    // 720p out of the 1080p capture: the encoder scales, the caps are 720p's.
    expect(top(sender)).toMatchObject({ scaleResolutionDownBy: 1.5, maxBitrate: 1_400_000, maxFramerate: 15 });
    // Still not the starting mode: nothing above 720p to return to while the limit stands…
    expect(restoreOption(ctl.state, env.limits)).toEqual({ kind: 'blocked' });
    expect(await ctl.restore()).toBe(false);
    // …and the way back opens when the limit is lifted.
    env.limits = NO_LIMITS;
    expect(restoreOption(ctl.state, env.limits)).toEqual({ kind: 'restore', mode: H1080, limited: false });
    expect(await ctl.restore()).toBe(true);
    expect(top(sender)).toMatchObject({ scaleResolutionDownBy: 1, maxBitrate: 2_800_000, maxFramerate: 15 });
  });

  it('limits down to «Экономия» or a lower frame rate: blocked, or a slower version of the starting mode', async () => {
    const { ctl, env } = setup(H1080);
    await ctl.economy();
    expect(restoreOption(ctl.state, shareLimits(ScreenSharePreset.ECONOMY, undefined, undefined))).toEqual({ kind: 'blocked' });
    expect(restoreOption(ctl.state, shareLimits(undefined, ScreenSharePreset.ECONOMY, undefined))).toEqual({ kind: 'blocked' });
    expect(restoreOption(ctl.state, shareLimits(undefined, undefined, 10))).toEqual({ kind: 'restore', mode: { preset: ScreenSharePreset.H1080, fps: 10 }, limited: true });
    // A stricter frame rate cap bounds «Экономия» itself.
    env.limits = shareLimits(undefined, undefined, 3);
    await ctl.restore();
    expect(economyOption(ctl.state, env.limits)).toEqual({ preset: ScreenSharePreset.ECONOMY, fps: 3 });
  });

  it('a reconnect republished the track: the current mode is applied to the new sender (Q6)', async () => {
    const { ctl, env, track } = setup(H1080);
    expect(await ctl.resync()).toBe(false); // nothing switched: the republished encodings are the mode
    await ctl.economy();
    env.sender = fakeSender(H1080, H264); // the new sender starts from the publish options
    expect(await ctl.resync()).toBe(true);
    expect(ctl.state).toMatchObject({ current: ECONOMY, pending: null, error: null });
    expect(top(env.sender)).toMatchObject({ scaleResolutionDownBy: 1.5, maxBitrate: 560_000, maxFramerate: 5 });
    expect(track.getSettings().frameRate).toBe(5);
    expect(await ctl.resync()).toBe(false); // in sync now
  });

  it('the shared window was resized in «Экономия»: the full layer is refitted to the preset, by the encoder only', async () => {
    const { ctl, env, sender, track } = setup(H1080, AV1);
    expect(await ctl.check()).toBe(false); // the starting mode at the starting size: nothing to do
    await ctl.economy();
    expect(top(sender).scaleResolutionDownBy).toBe(1.5);
    expect(await ctl.check()).toBe(false); // the first tick after the switch: all as it should be
    const calls = track.calls.length;
    const states = env.states.length;
    // Shrunk to 1280×720: at the old scale the layer would be 853×480.
    track.size = { width: 1280, height: 720 };
    sender.applied = sender.applied.map((e) => (e.rid === 'h' ? { ...e, active: false } : e));
    expect(await ctl.check()).toBe(true);
    expect(top(sender)).toMatchObject({ active: false, scaleResolutionDownBy: 1, maxBitrate: 400_000, maxFramerate: 5 });
    // Grown to 2560×1440: «до 720p» still holds.
    track.size = { width: 2560, height: 1440 };
    expect(await ctl.check()).toBe(true);
    expect(top(sender).scaleResolutionDownBy).toBe(2);
    expect(thumb(sender).scaleResolutionDownBy).toBe(3);
    expect(await ctl.check()).toBe(false);
    expect(track.calls.length).toBe(calls); // the capture is not touched
    expect(env.states.length).toBe(states); // and the panel sees nothing
    expect(ctl.state).toMatchObject({ current: ECONOMY, pending: null, error: null });
  });

  it('a refit waiting behind a switch does not put the old mode’s scale back; none after the stream stopped', async () => {
    const { ctl, sender, track } = setup(H1080, AV1);
    await ctl.economy();
    await ctl.check();
    track.size = { width: 2560, height: 1440 };
    const back = ctl.restore();
    expect(await ctl.check()).toBe(false); // a switch runs: it computes the scale itself
    await back;
    expect(top(sender).scaleResolutionDownBy).toBeCloseTo(2560 / 1920); // 1080p's own scale at this size, not «Экономия»'s 2
    await ctl.economy();
    track.size = { width: 1920, height: 1080 };
    ctl.dispose();
    expect(await ctl.check()).toBe(false);
    expect(top(sender).scaleResolutionDownBy).toBe(2);
  });

  it('a resync that fails shows what is set and offers the retry; one asked during a switch runs after it', async () => {
    const { ctl, env } = setup(H1080);
    await ctl.economy();
    env.sender = fakeSender(H1080, H264);
    env.sender.fault = (n) => (n === 1 ? 'reject' : null);
    expect(await ctl.resync()).toBe(false);
    expect(ctl.state).toMatchObject({ current: ECONOMY, error: 'diverged', actual: { captureFps: 5, maxFramerate: 15, maxBitrate: 2_800_000 } });
    expect(await ctl.retry()).toBe(true);
    expect(ctl.state).toMatchObject({ current: ECONOMY, error: null });

    const switching = ctl.restore();
    const fresh = fakeSender(H1080, H264);
    expect(await ctl.resync()).toBe(false); // queued
    await switching;
    env.sender = fresh;
    await tick(20);
    expect(ctl.state).toMatchObject({ current: H1080, pending: null, error: null });
  });

  it('a client whose capture track cannot be changed: unsupported, the stream is left alone', async () => {
    const sender = fakeSender(H1080, H264);
    const states: ShareModeState[] = [];
    const ctl = new ShareModeController(
      { track: { getSettings: () => ({}) } as unknown as CaptureTrack, senders: () => [sender], lock: null, ctx: H264, limits: () => NO_LIMITS, onChange: (s) => states.push(s) },
      H1080,
    );
    expect(ctl.state.supported).toBe(false);
    expect(await ctl.economy()).toBe(false);
    expect(states).toEqual([]);
    expect(sender.writes).toBe(0);
  });
});

/**
 * The reopened CBF-338: AV1, a tab capture of 1860×1080, «Экономия» went out at 1488×864 in 4 of 9
 * switches — the scale (1.25) was computed from the size a restarting capture reports.
 */
describe('«Экономия» fits 1280×720 whatever the capture and livekit do', () => {
  const TAB = { width: 1860, height: 1080 };
  const layer = (width: number, height: number, over: Partial<SentLayer> = {}): SentLayer[] => [
    { rid: 'h', width, height, fps: 5, active: true, ...over },
    { rid: 'q', width: 620, height: 360, fps: 5, active: true },
  ];

  it('the capture reports a transient size right after the frame rate changed: ten cycles, always 1.5 and back to 1', async () => {
    const { ctl, track, sender } = setup(H1080, AV1, TAB);
    for (let i = 0; i < 10; i++) {
      // 1550×900 — the tab's own size (900 / 720 = 1.25, the report); 1920×1080 — the constraints' maximum (measured).
      track.transient = i % 2 ? { width: 1920, height: 1080 } : { width: 1550, height: 900 };
      expect(await ctl.economy()).toBe(true);
      expect(top(sender)).toMatchObject({ scaleResolutionDownBy: 1.5, maxBitrate: 400_000, maxFramerate: 5 });
      if (i % 3 === 0) track.settle(); // else the next press comes before the capture settled
      expect(await ctl.restore()).toBe(true);
      expect(top(sender)).toMatchObject({ scaleResolutionDownBy: 1, maxBitrate: 2_000_000, maxFramerate: 15 });
      if (i % 3 === 1) track.settle();
    }
  });

  it('a stats tick that falls into the restart does not take the transient size either', async () => {
    const { ctl, track, sender } = setup(H1080, AV1, TAB);
    track.transient = { width: 1550, height: 900 };
    await ctl.economy();
    expect(await ctl.check()).toBe(false);
    track.settle();
    expect(await ctl.check()).toBe(false);
    expect(top(sender).scaleResolutionDownBy).toBe(1.5);
    expect(sender.writes).toBe(1);
  });

  it('a real resize during the switch is followed at the second tick', async () => {
    const { ctl, track, sender } = setup(H1080, AV1, TAB);
    await ctl.economy();
    track.size = { width: 1280, height: 720 };
    expect(await ctl.check()).toBe(false);
    expect(await ctl.check()).toBe(true);
    expect(top(sender).scaleResolutionDownBy).toBe(1);
  });

  it('one encoding for all layers (SVC, no rid): it is the full layer', async () => {
    const { ctl, track, sender } = setup(H1080, AV1, TAB);
    sender.applied = [{ active: true, maxBitrate: 2_000_000, maxFramerate: 15 }];
    track.transient = { width: 1550, height: 900 };
    expect(await ctl.economy()).toBe(true);
    expect(sender.applied).toEqual([{ active: true, scaleResolutionDownBy: 1.5, maxBitrate: 400_000, maxFramerate: 5 }]);
    expect(await ctl.restore()).toBe(true);
    expect(sender.applied).toEqual([{ active: true, scaleResolutionDownBy: 1, maxBitrate: 2_000_000, maxFramerate: 15 }]);
  });

  it('a backup codec’s sender follows the mode, also one that appears later; its refusal undoes both', async () => {
    const { ctl, sender, env } = setup(H1080, AV1, TAB);
    const backup = fakeSender(H1080, AV1);
    env.backups.push(backup);
    await ctl.economy();
    expect(top(sender).scaleResolutionDownBy).toBe(1.5);
    expect(top(backup)).toMatchObject({ scaleResolutionDownBy: 1.5, maxBitrate: 400_000, maxFramerate: 5 });
    const late = fakeSender(H1080, AV1);
    env.backups.push(late);
    expect(await ctl.check()).toBe(true);
    expect(top(late)).toMatchObject({ scaleResolutionDownBy: 1.5, maxBitrate: 400_000, maxFramerate: 5 });
    late.fault = (n) => (n === 2 ? 'ignore' : null);
    expect(await ctl.restore()).toBe(false);
    expect(ctl.state).toMatchObject({ current: ECONOMY, error: 'failed' });
    for (const s of [sender, backup, late]) expect(top(s)).toMatchObject({ scaleResolutionDownBy: 1.5, maxBitrate: 400_000 });
  });

  it('livekit rewrote the parameters after the switch: the next tick puts the mode back, `active` stays', async () => {
    const { ctl, sender, env } = setup(H1080, AV1, TAB);
    await ctl.economy();
    const states = env.states.length;
    sender.applied = sender.applied.map((e) => (e.rid === 'h' ? { ...e, active: false, scaleResolutionDownBy: 1, maxBitrate: 2_000_000, maxFramerate: 15 } : e));
    expect(await ctl.check()).toBe(true);
    expect(top(sender)).toEqual({ rid: 'h', active: false, scaleResolutionDownBy: 1.5, maxBitrate: 400_000, maxFramerate: 5 });
    expect(env.states).toHaveLength(states);
    // Firefox: a layer livekit parked at 10 bit/s is left to livekit.
    sender.applied = sender.applied.map((e) => (e.rid === 'h' ? { ...e, active: false, scaleResolutionDownBy: 4, maxBitrate: 10 } : e));
    expect(await ctl.check()).toBe(false);
  });

  it('the encoder keeps refusing the mode: «diverged» with what is set, and «Повторить» finishes it', async () => {
    const { ctl, sender, env } = setup(H1080, AV1, TAB);
    await ctl.economy();
    sender.applied = sender.applied.map((e) => (e.rid === 'h' ? { ...e, scaleResolutionDownBy: 1.25 } : e));
    sender.fault = () => 'ignore';
    await ctl.check();
    expect(ctl.state.error).toBeNull(); // one failure is retried quietly
    await ctl.check();
    expect(ctl.state).toMatchObject({ current: ECONOMY, error: 'diverged', actual: { maxFramerate: 5, maxBitrate: 400_000, frame: { width: 1488, height: 864 } } });
    expect(env.failures).toEqual([false]);
    // A retry that fails too is still not a success, nor «the previous mode is back».
    const from = env.states.length;
    expect(await ctl.retry()).toBe(false);
    expect(ctl.state.error).toBe('diverged');
    // While it ran, the warning and the actual parameters stood: nothing was confirmed yet.
    expect(env.states[from]).toMatchObject({ pending: ECONOMY, error: 'diverged', actual: { frame: { width: 1488, height: 864 } } });
    expect(env.states.slice(from).every((s) => s.error === 'diverged')).toBe(true);
    sender.fault = () => null;
    expect(await ctl.retry()).toBe(true);
    expect(ctl.state).toMatchObject({ current: ECONOMY, error: null, actual: null });
    expect(top(sender).scaleResolutionDownBy).toBe(1.5);
  });

  it('the parameters are right but the frames sent stay above 720p: two ticks in a row → «diverged»', async () => {
    const { ctl } = setup(H1080, AV1, TAB);
    await ctl.economy();
    // A static screen or a layer nobody watches still names its last size: not an evidence.
    for (const over of [{ fps: 0 }, { fps: null }, { active: false }]) {
      await ctl.check(layer(1860, 1080, over));
      await ctl.check(layer(1860, 1080, over));
    }
    await ctl.check(layer(1488, 864));
    await ctl.check(layer(1240, 720));
    await ctl.check(layer(1488, 864));
    expect(ctl.state.error).toBeNull();
    await ctl.check(layer(1488, 864));
    expect(ctl.state).toMatchObject({ current: ECONOMY, error: 'diverged', actual: { frame: { width: 1488, height: 864 } } });
  });

  it('a share whose mode was never switched is left as published', async () => {
    const { ctl, sender } = setup(H1080, AV1, TAB);
    sender.applied = sender.applied.map((e) => ({ ...e, maxBitrate: 1 }));
    expect(await ctl.check(layer(1860, 1080))).toBe(false);
    expect(sender.writes).toBe(0);
  });
});
