/**
 * «Качество стрима» verdict (CBF-257, docs/02 «Стрим: диагностика качества»): from the viewer's
 * inbound stats over a short window, the presenter's summary (lib/media/streamQualityWire.ts; may be
 * absent — an old client) and the on-screen size of the `<video>`, one primary cause and an
 * optional secondary one, as stable codes. The UI words them; the codes go into the copied report.
 * Pure, unit-tested. `VerdictTracker` adds the window and the hysteresis; it lives in the open panel
 * only (nothing runs while the panel is closed).
 */

import type { InboundVideoStats } from './stats';
import type { PresenterSummary } from './streamQualityWire';

export type VerdictCode =
  /** Not enough ticks yet. */
  | 'measuring'
  /** The presenter's encoder is CPU-bound (`qualityLimitationReason: cpu`). */
  | 'presenter_cpu'
  /** The presenter's uplink: limited by bandwidth, a low estimate or loss towards the SFU. */
  | 'presenter_network'
  /** The viewer's downlink: loss, jitter, freezes, or the SFU serves a lower layer because of it. */
  | 'viewer_network'
  /** The viewer's computer: dropped / undecoded frames, a slow decoder. */
  | 'viewer_cpu'
  /** A lower layer than the element deserves with a healthy link, or a stuck dynacast (MISMATCH): our bug. */
  | 'wrong_layer'
  /** The viewer capped the layer in the quality menu. */
  | 'viewer_cap'
  /** No presenter summary: an older app on the other side. */
  | 'no_presenter_data'
  /** Everything healthy: the quality is what the preset / bitrate ceiling allows. */
  | 'as_configured';

/** The setting that would raise an `as_configured` stream. */
export type RaiseHint = 'preset' | 'motion' | null;

export interface Verdict {
  primary: VerdictCode;
  secondary: VerdictCode | null;
  raise: RaiseHint;
}

/** One tick of the viewer's inbound video as rates (deltas between two 2 s stats samples). */
export interface InboundSample {
  dtSec: number;
  packetsLost: number;
  packetsReceived: number;
  framesReceived: number | null;
  framesDecoded: number | null;
  framesDropped: number | null;
  freezeCount: number | null;
  freezesSec: number | null;
  decodeSec: number | null;
  nack: number | null;
  pli: number | null;
  jitterMs: number | null;
  height: number | null;
  fps: number | null;
  kbps: number;
}

/** The window the verdict sees: sums and averages over the last ticks. */
export interface InboundWindow {
  spanSec: number;
  lossPct: number;
  jitterMs: number | null;
  /** Share of the window spent frozen, 0…1 (null: the browser has no freeze stats). */
  frozenShare: number | null;
  freezes: number;
  droppedPct: number | null;
  /** Frames received but not decoded, %. */
  undecodedPct: number | null;
  decodeMsPerFrame: number | null;
  nackPerSec: number | null;
  /** The received frame height (the layer the SFU forwards), the latest tick. */
  height: number | null;
  /** The largest received frame height over the window: a lower layer counts only if it held all of it. */
  maxHeight: number | null;
  /** Frames received over the window (null: not reported): the ratios below mean little on a few frames. */
  framesReceived: number | null;
  fps: number | null;
  kbps: number;
}

export interface VerdictInput {
  /** Viewer's inbound window; null on the presenter's own panel. */
  inbound: InboundWindow | null;
  summary: PresenterSummary | null;
  /** The `<video>` on screen, device pixels (the largest attached element); null = unknown. */
  elementHeightPx: number | null;
  /** The viewer chose a layer in the quality menu (not «Авто»). */
  viewerCapped: boolean;
}

// ---------------------------------------------------------------- thresholds

/**
 * Packet loss that visibly hurts video, %: GCC (draft-ietf-rmcat-gcc §6) keeps the rate under 2 %,
 * holds it at 2–10 % and cuts above 10 %; at ≥ 2 % NACK/PLI recovery shows as smears and stalls.
 */
export const LOSS_BAD_PCT = 2;
/** Jitter that the receive buffer can no longer hide without delay or freezes, ms (ITU-T G.114 / common VoIP guidance: 30 ms). */
export const JITTER_BAD_MS = 30;
/** Share of time frozen (W3C `totalFreezesDuration` / window) a viewer notices: 5 % = 0.5 s in 10 s. */
export const FROZEN_SHARE_BAD = 0.05;
/** Frames dropped before render, % of received (a decoder / renderer that cannot keep up). */
export const DROPPED_BAD_PCT = 10;
/** Frames received but not decoded, % (decoder behind or discarding). */
export const UNDECODED_BAD_PCT = 15;
/**
 * Decode time per frame that leaves no room at 15–30 fps, ms: the frame budget is 33 ms at 30 fps
 * and the decoder shares the core with the rest of the renderer — over 25 ms it falls behind.
 */
export const DECODE_SLOW_MS = 25;
/** NACKs per second that mean retransmissions all the time (a lossy last mile even if loss is repaired). */
export const NACK_BAD_PER_SEC = 10;
/**
 * The presenter's uplink estimate under this (kbps) cannot carry even the thumb layer's 250 kbps
 * ceiling (350 for H.264 text, lib/media/screenShare.ts) plus audio and overhead.
 */
export const UPLINK_LOW_KBPS = 400;
/**
 * A received layer «too small for the element»: the element is this many times taller than the
 * frame (device px). 1.5: a 360p thumb on a ≥ 540 px tall element, while adaptive stream switches
 * by its own ×~1.5 steps — a PiP (≈ 180–360 px) on the thumb stays fine.
 */
export const ELEMENT_DESERVES_RATIO = 1.5;
/** The presenter encodes something meaningfully bigger than what arrives: frame < 75 % of the top layer. */
export const LAYER_GAP_RATIO = 0.75;
/**
 * Frames in the window under which the dropped / undecoded / decode-time ratios are not judged: a
 * static `detail` screen sends a frame only on change (one dropped frame of three is not a slow
 * computer, and a lone keyframe's decode time is not a decoder that falls behind). 20 = 2 fps over 10 s.
 */
export const MIN_FRAMES_FOR_RATIOS = 20;
/**
 * Freezes alone do not mean a bad link: on a static screen the next frame after a burst of typing is
 * a «freeze» by the W3C rule (gap > 3 × the average). They count as the viewer's network only with
 * packet-level evidence: loss of at least this, % …
 */
export const FREEZE_LOSS_PCT = 0.5;
/** … or NACKs at least this often, per second. */
export const FREEZE_NACK_PER_SEC = 2;
/** ScreenSharePreset.ORIGINAL: no preset above it. */
const MAX_PRESET = 4;
/** fps cap under which a text stream could switch to «Видео / игра» for smoothness. */
const SMOOTH_FPS = 20;

// ---------------------------------------------------------------- window

/** One sample's rates from two cumulative readings; null without a previous one or on a counter reset. */
export function sampleOf(prev: InboundVideoStats, cur: InboundVideoStats, dtSec: number): InboundSample | null {
  if (!(dtSec > 0)) return null;
  const d = (a: number | null | undefined, b: number | null | undefined): number | null => (typeof a === 'number' && typeof b === 'number' && b >= a ? b - a : null);
  const lost = cur.packetsLost - prev.packetsLost;
  const recv = d(prev.packetsReceived, cur.packetsReceived);
  // A new inbound (a layer / track switch) restarts the counters: skip that tick.
  if (recv === null || lost < 0) return null;
  return {
    dtSec,
    packetsLost: lost,
    packetsReceived: recv,
    framesReceived: d(prev.framesReceived, cur.framesReceived),
    framesDecoded: d(prev.framesDecoded, cur.framesDecoded),
    framesDropped: d(prev.framesDropped, cur.framesDropped),
    freezeCount: d(prev.freezeCount, cur.freezeCount),
    freezesSec: d(prev.freezesSec, cur.freezesSec),
    decodeSec: d(prev.decodeSec, cur.decodeSec),
    nack: d(prev.nackCount, cur.nackCount),
    pli: d(prev.pliCount, cur.pliCount),
    jitterMs: cur.jitterMs,
    height: cur.height,
    fps: cur.fps,
    kbps: cur.kbps,
  };
}

function sumOf(samples: readonly InboundSample[], key: keyof InboundSample): number | null {
  let total = 0;
  for (const s of samples) {
    const v = s[key];
    if (typeof v !== 'number') return null;
    total += v;
  }
  return total;
}

export function windowOf(samples: readonly InboundSample[]): InboundWindow | null {
  const last = samples[samples.length - 1];
  if (!last) return null;
  const span = samples.reduce((a, s) => a + s.dtSec, 0);
  const lost = samples.reduce((a, s) => a + s.packetsLost, 0);
  const recv = samples.reduce((a, s) => a + s.packetsReceived, 0);
  const framesRecv = sumOf(samples, 'framesReceived');
  const framesDec = sumOf(samples, 'framesDecoded');
  const dropped = sumOf(samples, 'framesDropped');
  const freezesSec = sumOf(samples, 'freezesSec');
  const decodeSec = sumOf(samples, 'decodeSec');
  const nack = sumOf(samples, 'nack');
  const jitters = samples.map((s) => s.jitterMs).filter((j): j is number => j !== null);
  const heights = samples.map((s) => s.height).filter((h): h is number => h !== null);
  return {
    spanSec: span,
    lossPct: recv + lost > 0 ? (lost / (recv + lost)) * 100 : 0,
    jitterMs: jitters.length ? jitters.reduce((a, j) => a + j, 0) / jitters.length : null,
    frozenShare: freezesSec === null || span <= 0 ? null : Math.min(1, freezesSec / span),
    freezes: sumOf(samples, 'freezeCount') ?? 0,
    droppedPct: dropped !== null && framesRecv ? (dropped / framesRecv) * 100 : null,
    undecodedPct: framesDec !== null && framesRecv ? (Math.max(0, framesRecv - framesDec - (dropped ?? 0)) / framesRecv) * 100 : null,
    decodeMsPerFrame: decodeSec !== null && framesDec ? (decodeSec / framesDec) * 1000 : null,
    nackPerSec: nack !== null && span > 0 ? nack / span : null,
    height: last.height,
    maxHeight: heights.length ? Math.max(...heights) : null,
    framesReceived: framesRecv,
    fps: last.fps,
    kbps: last.kbps,
  };
}

// ---------------------------------------------------------------- verdict

/** Order of causes when several hold: a stuck layer first (it never heals), then the presenter (all viewers), then this viewer. */
const ORDER: readonly VerdictCode[] = ['wrong_layer', 'presenter_cpu', 'presenter_network', 'viewer_network', 'viewer_cpu', 'viewer_cap', 'no_presenter_data'];

function presenterNetwork(s: PresenterSummary): boolean {
  return s.limitation === 'bandwidth' || (s.lossPct !== null && s.lossPct >= LOSS_BAD_PCT) || (s.uplinkKbps !== null && s.uplinkKbps < UPLINK_LOW_KBPS);
}

/** The viewer's link is the trouble (also read by lib/sharePair.ts PairLoad). */
export function viewerLinkBad(w: InboundWindow): boolean {
  const packetTrouble = w.lossPct >= FREEZE_LOSS_PCT || (w.nackPerSec !== null && w.nackPerSec >= FREEZE_NACK_PER_SEC);
  return (
    w.lossPct >= LOSS_BAD_PCT ||
    (w.jitterMs !== null && w.jitterMs >= JITTER_BAD_MS) ||
    (packetTrouble && w.frozenShare !== null && w.frozenShare >= FROZEN_SHARE_BAD) ||
    (w.nackPerSec !== null && w.nackPerSec >= NACK_BAD_PER_SEC)
  );
}

/** The viewer's computer does not keep up with decoding (also read by lib/sharePair.ts PairLoad). */
export function viewerCpu(w: InboundWindow): boolean {
  if (w.framesReceived === null || w.framesReceived < MIN_FRAMES_FOR_RATIOS) return false;
  return (
    (w.droppedPct !== null && w.droppedPct >= DROPPED_BAD_PCT) ||
    (w.undecodedPct !== null && w.undecodedPct >= UNDECODED_BAD_PCT) ||
    (w.decodeMsPerFrame !== null && w.decodeMsPerFrame >= DECODE_SLOW_MS)
  );
}

/**
 * The top layer the presenter really sends right now (summary): on, with a size, and not stalled —
 * under a bandwidth limit the encoder stops a simulcast layer that stays `active` (0 fps / 0 kbps).
 * Without a summary (an older presenter) null: the published layers (track info) list layers that
 * dynacast or the encoder paused, so «a lower layer arrives» could not be told from the presenter's side.
 */
function encodedTop(i: VerdictInput): number | null {
  const on = i.summary?.layers.find((l) => l.on && l.height && l.fps !== 0 && l.kbps !== 0);
  return on?.height ?? null;
}

/**
 * The SFU forwards a layer clearly below both what is encoded and what the element shows, for the
 * whole window (≈ 10 s: adaptive stream and the BWE ramp after an enlarge or a start settle in that).
 */
function lowerLayer(i: VerdictInput): boolean {
  const h = i.inbound?.maxHeight ?? i.inbound?.height;
  const top = encodedTop(i);
  if (!h || !top || !i.elementHeightPx) return false;
  return h < top * LAYER_GAP_RATIO && i.elementHeightPx >= h * ELEMENT_DESERVES_RATIO;
}

function raiseOf(s: PresenterSummary | null): RaiseHint {
  if (!s) return null;
  if (s.preset !== null && s.preset < MAX_PRESET) return 'preset';
  if (s.hint === 'detail' && s.fpsCap !== null && s.fpsCap < SMOOTH_FPS) return 'motion';
  return null;
}

/** The causes that hold for one window, primary first. Pure. */
export function streamVerdict(i: VerdictInput): Verdict {
  const causes = new Set<VerdictCode>();
  const s = i.summary;
  const w = i.inbound;
  if (s?.mismatch) causes.add('wrong_layer');
  if (s?.limitation === 'cpu') causes.add('presenter_cpu');
  if (s && presenterNetwork(s)) causes.add('presenter_network');
  if (w) {
    const linkBad = viewerLinkBad(w);
    if (linkBad) causes.add('viewer_network');
    if (viewerCpu(w)) causes.add('viewer_cpu');
    // A lower layer while the presenter is limited is the presenter's cause, already listed.
    const presenterLimited = causes.has('presenter_cpu') || causes.has('presenter_network');
    if (lowerLayer(i)) {
      if (i.viewerCapped) causes.add('viewer_cap');
      else if (linkBad) causes.add('viewer_network');
      else if (!presenterLimited) causes.add('wrong_layer');
    } else if (i.viewerCapped) causes.add('viewer_cap');
    if (!s) causes.add('no_presenter_data');
  }
  const ranked = ORDER.filter((c) => causes.has(c));
  return { primary: ranked[0] ?? 'as_configured', secondary: ranked[1] ?? null, raise: ranked.length ? null : raiseOf(s) };
}

// ---------------------------------------------------------------- hysteresis

/** Ticks (2 s each) in the window: 10 s. */
export const WINDOW_TICKS = 5;
/** Samples before the first verdict (two deltas = three readings ≈ 4–6 s). */
export const MIN_SAMPLES = 2;
/** A new primary must hold this many ticks in a row before it replaces the shown one (6 s). */
export const HOLD_TICKS = 3;

/**
 * Feeds the window tick by tick and keeps the shown verdict steady: the first one after
 * MIN_SAMPLES, then a change (primary, secondary or hint) only when it held HOLD_TICKS ticks in a row. A watched
 * stream change starts over (a new tracker: the panel keys it by the track sid).
 */
export class VerdictTracker {
  private prev: { stats: InboundVideoStats; at: number } | null = null;
  private samples: InboundSample[] = [];
  private shown: Verdict = { primary: 'measuring', secondary: null, raise: null };
  private candidate: string | null = null;
  private streak = 0;
  private presenterTicks = 0;
  private window: InboundWindow | null = null;

  /** The viewer's side: one call per stats tick (`at` in ms). */
  push(stats: InboundVideoStats | null, at: number, rest: Omit<VerdictInput, 'inbound'>): Verdict {
    if (stats) {
      const s = this.prev ? sampleOf(this.prev.stats, stats, (at - this.prev.at) / 1000) : null;
      this.prev = { stats, at };
      if (s) {
        this.samples.push(s);
        if (this.samples.length > WINDOW_TICKS) this.samples.shift();
      }
    }
    this.window = windowOf(this.samples);
    if (this.samples.length < MIN_SAMPLES || !this.window) return this.shown;
    return this.settle(streamVerdict({ ...rest, inbound: this.window }));
  }

  /** The presenter's own panel: no inbound side, the summary alone (after MIN_SAMPLES ticks). */
  pushPresenter(summary: PresenterSummary | null): Verdict {
    if (++this.presenterTicks < MIN_SAMPLES) return this.shown;
    return this.settle(streamVerdict({ inbound: null, summary, elementHeightPx: null, viewerCapped: false }));
  }

  get inboundWindow(): InboundWindow | null {
    return this.window;
  }

  private settle(next: Verdict): Verdict {
    const key = (v: Verdict): string => `${v.primary}/${v.secondary ?? ''}/${v.raise ?? ''}`;
    if (this.shown.primary === 'measuring' || key(next) === key(this.shown)) {
      this.shown = next;
      this.candidate = null;
      this.streak = 0;
      return this.shown;
    }
    this.streak = key(next) === this.candidate ? this.streak + 1 : 1;
    this.candidate = key(next);
    if (this.streak >= HOLD_TICKS) {
      this.shown = next;
      this.candidate = null;
      this.streak = 0;
    }
    return this.shown;
  }
}
