import { describe, expect, it } from 'vitest';
import type { InboundVideoStats } from './stats';
import type { PresenterSummary } from './streamQualityWire';
import {
  HOLD_TICKS,
  MIN_SAMPLES,
  VerdictTracker,
  sampleOf,
  streamVerdict,
  windowOf,
  type InboundWindow,
  type VerdictInput,
} from './streamVerdict';

function summary(o: Partial<PresenterSummary> = {}): PresenterSummary {
  return {
    sid: 'TR_x',
    codec: 'H264',
    profile: 'High',
    encoder: 'VideoToolbox',
    hw: true,
    captureWidth: 1104,
    captureHeight: 720,
    preset: 2,
    fpsCap: 15,
    hint: 'detail',
    limitation: 'none',
    uplinkKbps: 4000,
    rttMs: 30,
    lossPct: 0,
    sfu: ['h', 'q'],
    mismatch: false,
    layers: [
      { rid: 'h', on: true, width: 1104, height: 720, fps: 15, kbps: 900, targetKbps: 1400 },
      { rid: 'q', on: true, width: 552, height: 360, fps: 15, kbps: 120, targetKbps: 350 },
    ],
    ...o,
  };
}

function win(o: Partial<InboundWindow> = {}): InboundWindow {
  return {
    spanSec: 10,
    lossPct: 0,
    jitterMs: 5,
    frozenShare: 0,
    freezes: 0,
    droppedPct: 0,
    undecodedPct: 0,
    decodeMsPerFrame: 3,
    nackPerSec: 0,
    height: 720,
    maxHeight: null,
    framesReceived: 150,
    fps: 15,
    kbps: 900,
    ...o,
  };
}

function inp(o: Partial<VerdictInput> = {}): VerdictInput {
  return { inbound: win(), summary: summary(), elementHeightPx: 1000, viewerCapped: false, ...o };
}

describe('streamVerdict', () => {
  const cases: Array<[string, Partial<VerdictInput>, string, string | null]> = [
    ['healthy → as configured', {}, 'as_configured', null],
    ['presenter encoder CPU-bound', { summary: summary({ limitation: 'cpu' }) }, 'presenter_cpu', null],
    ['presenter limited by bandwidth', { summary: summary({ limitation: 'bandwidth' }) }, 'presenter_network', null],
    ['presenter low uplink estimate', { summary: summary({ uplinkKbps: 250 }) }, 'presenter_network', null],
    ['presenter loss towards the SFU', { summary: summary({ lossPct: 6 }) }, 'presenter_network', null],
    ['viewer loss', { inbound: win({ lossPct: 4 }) }, 'viewer_network', null],
    ['viewer jitter', { inbound: win({ jitterMs: 60 }) }, 'viewer_network', null],
    ['viewer freezes with packet loss', { inbound: win({ frozenShare: 0.2, freezes: 3, lossPct: 1 }) }, 'viewer_network', null],
    ['viewer freezes with NACKs', { inbound: win({ frozenShare: 0.2, freezes: 3, nackPerSec: 3 }) }, 'viewer_network', null],
    ['static screen: «freezes» on a clean link are content gaps', { inbound: win({ frozenShare: 0.3, freezes: 2, fps: 1, kbps: 40 }) }, 'as_configured', null],
    ['static screen: one dropped frame of a few is not a slow computer', { inbound: win({ framesReceived: 6, droppedPct: 17, decodeMsPerFrame: 40, fps: 1 }) }, 'as_configured', null],
    ['viewer NACK storm', { inbound: win({ nackPerSec: 40 }) }, 'viewer_network', null],
    ['viewer drops frames', { inbound: win({ droppedPct: 25 }) }, 'viewer_cpu', null],
    ['viewer slow decoder', { inbound: win({ decodeMsPerFrame: 40 }) }, 'viewer_cpu', null],
    ['viewer decodes too few', { inbound: win({ undecodedPct: 30 }) }, 'viewer_cpu', null],
    ['thumb on a large element, link healthy → our bug', { inbound: win({ height: 360 }) }, 'wrong_layer', null],
    ['thumb on a large element with loss → viewer network', { inbound: win({ height: 360, lossPct: 5 }) }, 'viewer_network', null],
    ['thumb in a small PiP is right', { inbound: win({ height: 360 }), elementHeightPx: 360 }, 'as_configured', null],
    ['thumb because the viewer chose it', { inbound: win({ height: 360 }), viewerCapped: true }, 'viewer_cap', null],
    ['presenter-side MISMATCH', { summary: summary({ mismatch: true }) }, 'wrong_layer', null],
    ['no presenter data, viewer healthy', { summary: null }, 'no_presenter_data', null],
    ['no presenter data + viewer loss', { summary: null, inbound: win({ lossPct: 5 }) }, 'viewer_network', 'no_presenter_data'],
    ['no presenter data: a lower layer is not blamed on us (cannot tell the presenter side)', { summary: null, inbound: win({ height: 360 }) }, 'no_presenter_data', null],
    ['lower layer for part of the window (ramp after an enlarge) is not a bug', { inbound: win({ height: 360, maxHeight: 720 }) }, 'as_configured', null],
    ['top layer stalled by the presenter encoder (0 fps) is not a bug', {
      inbound: win({ height: 360 }),
      summary: summary({ layers: [{ rid: 'h', on: true, width: 1104, height: 720, fps: 0, kbps: 0, targetKbps: 0 }, { rid: 'q', on: true, width: 552, height: 360, fps: 15, kbps: 120, targetKbps: 350 }] }),
    }, 'as_configured', null],
    ['top layer off by dynacast (nobody watched large yet): the thumb is the top', {
      inbound: win({ height: 360 }),
      summary: summary({ layers: [{ rid: 'h', on: false, width: 1104, height: 720, fps: 0, kbps: 0, targetKbps: 0 }, { rid: 'q', on: true, width: 552, height: 360, fps: 15, kbps: 120, targetKbps: 350 }] }),
    }, 'as_configured', null],
    ['lower layer while the presenter is bandwidth-limited → presenter, not our bug', { inbound: win({ height: 360 }), summary: summary({ limitation: 'bandwidth' }) }, 'presenter_network', null],
    ['SVC (L1T3): one spatial layer, lower fps is a temporal layer, not a wrong layer', {
      inbound: win({ height: 720, fps: 7 }),
      summary: summary({ codec: 'AV1', layers: [{ rid: '-', on: true, width: 1104, height: 720, fps: 15, kbps: 900, targetKbps: 1400 }] }),
    }, 'as_configured', null],
    ['presenter CPU and viewer loss: presenter first', { summary: summary({ limitation: 'cpu' }), inbound: win({ lossPct: 5 }) }, 'presenter_cpu', 'viewer_network'],
    ['presenter own panel, healthy', { inbound: null }, 'as_configured', null],
    ['presenter own panel, CPU', { inbound: null, summary: summary({ limitation: 'cpu' }) }, 'presenter_cpu', null],
  ];
  it.each(cases)('%s', (_name, o, primary, secondary) => {
    const v = streamVerdict(inp(o));
    expect(v.primary).toBe(primary);
    expect(v.secondary).toBe(secondary);
  });

  it('says which setting raises an as-configured stream', () => {
    expect(streamVerdict(inp()).raise).toBe('preset');
    expect(streamVerdict(inp({ summary: summary({ preset: 4, fpsCap: 15, hint: 'detail' }) })).raise).toBe('motion');
    expect(streamVerdict(inp({ summary: summary({ preset: 4, fpsCap: 30, hint: 'detail' }) })).raise).toBeNull();
    expect(streamVerdict(inp({ summary: summary({ limitation: 'cpu' }) })).raise).toBeNull();
  });
});

function stats(o: Partial<InboundVideoStats> = {}): InboundVideoStats {
  return {
    kbps: 900,
    codec: 'H264',
    profile: null,
    decoder: 'VideoToolbox',
    powerEfficient: true,
    width: 1104,
    height: 720,
    fps: 15,
    packetsLost: 0,
    framesDropped: 0,
    jitterMs: 5,
    packetsReceived: 0,
    framesReceived: 0,
    framesDecoded: 0,
    freezeCount: 0,
    freezesSec: 0,
    decodeSec: 0,
    pliCount: 0,
    nackCount: 0,
    ...o,
  };
}

/** Cumulative counters after `n` healthy 2 s ticks with `lossPerTick` lost packets. */
function counters(n: number, lossPerTick = 0, o: Partial<InboundVideoStats> = {}): InboundVideoStats {
  return stats({ packetsReceived: n * 200, packetsLost: n * lossPerTick, framesReceived: n * 30, framesDecoded: n * 30, decodeSec: n * 30 * 0.003, ...o });
}

describe('window', () => {
  it('turns cumulative counters into window rates', () => {
    const a = sampleOf(counters(0), counters(1, 10, { freezesSec: 0.5, freezeCount: 1, framesDropped: 3 }), 2);
    const b = sampleOf(counters(1, 10, { freezesSec: 0.5, freezeCount: 1, framesDropped: 3 }), counters(2, 10, { freezesSec: 0.5, freezeCount: 1, framesDropped: 3 }), 2);
    if (!a || !b) throw new Error('no samples');
    const w = windowOf([a, b]);
    expect(w?.lossPct).toBeCloseTo((20 / 420) * 100);
    expect(w?.frozenShare).toBeCloseTo(0.5 / 4);
    expect(w?.freezes).toBe(1);
    expect(w?.droppedPct).toBeCloseTo((3 / 60) * 100);
    expect(w?.decodeMsPerFrame).toBeCloseTo(3);
  });

  it('skips a tick where the counters restarted (a new inbound)', () => {
    expect(sampleOf(counters(5), counters(1), 2)).toBeNull();
    expect(sampleOf(counters(0), counters(1), 0)).toBeNull();
  });

  it('copes with a browser without freeze / decode stats', () => {
    const none = { freezeCount: null, freezesSec: null, decodeSec: null, framesDecoded: null };
    const s = sampleOf(counters(0, 0, none), counters(1, 0, none), 2);
    if (!s) throw new Error('no sample');
    const w = windowOf([s]);
    expect(w?.frozenShare).toBeNull();
    expect(w?.decodeMsPerFrame).toBeNull();
  });
});

describe('VerdictTracker', () => {
  const rest = { summary: summary(), elementHeightPx: 1000, viewerCapped: false };

  it('measures first, then gives a verdict', () => {
    const t = new VerdictTracker();
    expect(t.push(counters(0), 0, rest).primary).toBe('measuring');
    for (let i = 1; i < MIN_SAMPLES; i++) expect(t.push(counters(i), i * 2000, rest).primary).toBe('measuring');
    expect(t.push(counters(MIN_SAMPLES), MIN_SAMPLES * 2000, rest).primary).toBe('as_configured');
  });

  it('does not flicker on one bad tick, switches when it holds', () => {
    const t = new VerdictTracker();
    let n = 0;
    let lost = 0;
    const tick = (loss: number, s = rest): string => {
      n++;
      lost += loss;
      return t.push(counters(n, 0, { packetsLost: lost }), n * 2000, s).primary;
    };
    t.push(counters(0), 0, rest);
    tick(0);
    expect(tick(0)).toBe('as_configured');
    // A single burst of loss: the window shows it for a while, the verdict waits HOLD_TICKS.
    expect(tick(40)).toBe('as_configured');
    // The presenter flips to CPU-bound for one tick only: still as before.
    expect(tick(0, { ...rest, summary: summary({ limitation: 'cpu' }) })).toBe('as_configured');
    // Sustained loss: viewer network after HOLD_TICKS ticks in a row.
    const seen: string[] = [];
    for (let i = 0; i < HOLD_TICKS + 1; i++) seen.push(tick(30));
    expect(seen.slice(0, HOLD_TICKS - 1).every((v) => v === 'as_configured')).toBe(true);
    expect(seen[seen.length - 1]).toBe('viewer_network');
  });

  it('presenter panel: own summary alone', () => {
    const t = new VerdictTracker();
    expect(t.pushPresenter(summary({ limitation: 'cpu' })).primary).toBe('measuring');
    expect(t.pushPresenter(summary({ limitation: 'cpu' })).primary).toBe('presenter_cpu');
    expect(t.pushPresenter(summary()).primary).toBe('presenter_cpu');
    expect(t.pushPresenter(summary()).primary).toBe('presenter_cpu');
    expect(t.pushPresenter(summary()).primary).toBe('as_configured');
  });
});
