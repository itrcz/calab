/**
 * The presenter's send-state summary for the viewers' «Качество стрима» panel (CBF-257, ADR-0183,
 * docs/02 «Стрим: диагностика качества»). The presenter builds it from the existing 2 s stats tick
 * and sends it on change (the ChangeGate of streamDiag) as LiveKit data on its own topic to the
 * viewers of the stream; a viewer who starts watching gets the current one in reply to its watch
 * announcement. Diagnostics only: no ids beyond the stream's track sid, which every participant
 * already knows.
 *
 * It comes from another client: `decodeSummary` treats it as untrusted — size-bounded before
 * parsing, numbers clamped, strings capped to printable ASCII, unknown fields ignored, the result a
 * fresh object of known fields only. Never rendered as HTML (React text only). Pure, unit-tested.
 */

import { BWE_CEILING_KBPS, type CandidatePairInfo, type OutboundVideoLayer } from './stats';
import { ChangeGate, fpsBucket, kbpsBucket } from './streamDiag';

/** LiveKit data topic of the summary (reliable, to the stream's viewers only). */
export const STREAM_QUALITY_TOPIC = 'calaba.sq';
/** A packet over this is dropped unread; a real summary is ≈ 300–400 bytes. */
export const SUMMARY_MAX_BYTES = 1024;
/** Wire version: a viewer ignores any other (a newer presenter's format it does not know). */
export const SUMMARY_VERSION = 1;
/** Packets from one sender closer than this are dropped (the presenter sends ≤ 12 a minute). */
export const SUMMARY_MIN_GAP_MS = 250;
/** A presenter answers one viewer's watch announcements with its summary at most this often. */
export const SUMMARY_REPLY_GAP_MS = 2_000;

export type Limitation = 'none' | 'cpu' | 'bandwidth' | 'other';
export type ContentHint = 'detail' | 'motion';

export interface SummaryLayer {
  /** Simulcast rid: 'q' (thumb), 'h', 'f'. */
  rid: string;
  on: boolean;
  width: number | null;
  height: number | null;
  fps: number | null;
  kbps: number | null;
  targetKbps: number | null;
}

export interface PresenterSummary {
  sid: string;
  codec: string;
  /** H.264 profile label («High», «CB»), null for other codecs. */
  profile: string | null;
  /** `encoderImplementation` («VideoToolbox», «libaom», «OpenH264»). */
  encoder: string;
  /** Hardware encoder: getStats `powerEfficientEncoder`, else by implementation name; null = unknown. */
  hw: boolean | null;
  captureWidth: number | null;
  captureHeight: number | null;
  /** ScreenSharePreset enum value (1 economy … 4 original); null = unknown. */
  preset: number | null;
  /** The frame rate the stream is capped at (preset and plan). */
  fpsCap: number | null;
  hint: ContentHint | null;
  /** The worst `qualityLimitationReason` of the layers that are on. */
  limitation: Limitation;
  /** Send-side bandwidth estimate (candidate pair `availableOutgoingBitrate`), null at its ceiling. */
  uplinkKbps: number | null;
  rttMs: number | null;
  /** The worst loss the SFU reports for a layer, %. */
  lossPct: number | null;
  /** The layers the SFU asks for (dynacast), null = no request yet. */
  sfu: string[] | null;
  /** A requested layer that is not encoded (or the reverse) for over 4 s: streamDiag MISMATCH. */
  mismatch: boolean;
  /** Largest first. */
  layers: SummaryLayer[];
}

// ---------------------------------------------------------------- building (presenter)

export interface SummaryInput {
  sid: string;
  layers: readonly OutboundVideoLayer[];
  pair: CandidatePairInfo | null;
  capture: { width: number | null; height: number | null } | null;
  preset: number | null;
  fpsCap: number | null;
  hint: ContentHint | null;
  sfu: readonly string[] | null;
  mismatch: boolean;
}

const HW_IMPL = /videotoolbox|mediafoundation|\bmf\b|vaapi|v4l2|nvenc|nvdec|qsv|amf|d3d11|dxva|mediacodec|externalencoder|externaldecoder|vda|vea|gpu/i;
const SW_IMPL = /libvpx|libaom|openh264|dav1d|ffmpeg|libx264|svt/i;

/**
 * Hardware or software by an `encoderImplementation` / `decoderImplementation` name when the
 * browser does not give `powerEfficient*` (it is behind a capture permission). A simulcast adapter
 * lists its encoders: «SimulcastEncoderAdapter (VideoToolbox, VideoToolbox)». null = unknown.
 */
export function implIsHardware(name: string | null | undefined): boolean | null {
  if (!name || name === '—') return null;
  if (HW_IMPL.test(name)) return true;
  if (SW_IMPL.test(name)) return false;
  return null;
}

const LIM_RANK: Record<Limitation, number> = { none: 0, other: 1, bandwidth: 2, cpu: 3 };

function limitationOf(reason: string): Limitation {
  return reason === 'none' || reason === 'cpu' || reason === 'bandwidth' ? reason : reason === '—' || reason === '' ? 'none' : 'other';
}

function maxOf(values: Array<number | null | undefined>): number | null {
  const v = values.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  return v.length ? Math.max(...v) : null;
}

export function buildSummary(i: SummaryInput): PresenterSummary {
  const layers = [...i.layers].sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.width ?? 0) - (a.width ?? 0));
  const on = layers.filter((l) => l.active !== false);
  const top = on[0] ?? layers[0];
  let limitation: Limitation = 'none';
  for (const l of on) {
    const lim = limitationOf(l.qualityLimitation);
    if (LIM_RANK[lim] > LIM_RANK[limitation]) limitation = lim;
  }
  const up = i.pair?.availableOutKbps ?? null;
  return {
    sid: i.sid,
    codec: top?.codec ?? '—',
    profile: top?.profile ?? null,
    encoder: top?.encoder ?? '—',
    hw: top ? (top.powerEfficient ?? implIsHardware(top.encoder)) : null,
    captureWidth: i.capture?.width ?? null,
    captureHeight: i.capture?.height ?? null,
    preset: i.preset,
    fpsCap: i.fpsCap,
    hint: i.hint,
    limitation,
    uplinkKbps: up !== null && up < BWE_CEILING_KBPS ? up : null,
    rttMs: maxOf(layers.map((l) => l.rttMs)) ?? i.pair?.rttMs ?? null,
    lossPct: maxOf(layers.map((l) => l.lossPct)),
    sfu: i.sfu ? [...i.sfu] : null,
    mismatch: i.mismatch,
    layers: layers.map((l) => ({
      rid: l.rid ?? '-',
      on: l.active !== false,
      width: l.width,
      height: l.height,
      fps: l.fps,
      kbps: l.kbps,
      targetKbps: l.targetKbps,
    })),
  };
}

/**
 * Sends a summary only when it changed, on the `stream out` line's throttle (streamDiag
 * ChangeGate): layers on/off, sizes, limitation, encoder, SFU request, mismatch at once (then
 * ≤ every 10 s); fps, bitrates, uplink, loss, RTT by coarse steps ≤ every 30 s.
 */
export class SummaryGate {
  private readonly gate = new ChangeGate();

  pass(s: PresenterSummary, now: number): boolean {
    const major = [
      s.sid,
      s.codec,
      s.encoder,
      String(s.hw),
      s.limitation,
      s.sfu?.join(',') ?? '?',
      String(s.mismatch),
      `${s.captureWidth}x${s.captureHeight}`,
      String(s.preset),
      ...s.layers.map((l) => (l.on ? `${l.rid}:${l.width}x${l.height}` : `${l.rid}:off`)),
    ].join('|');
    const minor = [
      ...s.layers.map((l) => `${fpsBucket(l.fps)}/${kbpsBucket(l.kbps)}/${kbpsBucket(l.targetKbps)}`),
      kbpsBucket(s.uplinkKbps),
      lossBucket(s.lossPct),
      kbpsBucket(s.rttMs),
    ].join('|');
    return this.gate.pass(major, minor, now);
  }

  reset(): void {
    this.gate.reset();
  }
}

function lossBucket(pct: number | null): number {
  return pct === null ? -1 : pct < 1 ? 0 : pct < 3 ? 1 : pct < 10 ? 2 : 3;
}

// ---------------------------------------------------------------- wire

type WireLayer = [string, 0 | 1, number | null, number | null, number | null, number | null, number | null];

const r1 = (v: number | null): number | null => (v === null ? null : Math.round(v * 10) / 10);
const r0 = (v: number | null): number | null => (v === null ? null : Math.round(v));

export function encodeSummary(s: PresenterSummary): Uint8Array<ArrayBuffer> {
  const wire = {
    v: SUMMARY_VERSION,
    sid: s.sid,
    c: s.codec,
    p: s.profile,
    e: s.encoder,
    hw: s.hw,
    cw: s.captureWidth,
    ch: s.captureHeight,
    ps: s.preset,
    fc: s.fpsCap,
    ht: s.hint,
    lim: s.limitation,
    up: r0(s.uplinkKbps),
    rtt: r0(s.rttMs),
    loss: r1(s.lossPct),
    sfu: s.sfu,
    mm: s.mismatch,
    L: s.layers.slice(0, MAX_LAYERS).map((l): WireLayer => [l.rid, l.on ? 1 : 0, r0(l.width), r0(l.height), r1(l.fps), r0(l.kbps), r0(l.targetKbps)]),
  };
  return new TextEncoder().encode(JSON.stringify(wire));
}

const MAX_LAYERS = 3;
const RIDS = new Set(['q', 'h', 'f', '-']);
const SID = /^TR_[A-Za-z0-9]{1,40}$/;

/** A finite number clamped to [min, max]; anything else → null. */
function clampNum(v: unknown, min: number, max: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.min(max, Math.max(min, v));
}

/** Printable ASCII only, at most `max` characters; anything else → null. */
function capStr(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const clean = v.replace(/[^\x20-\x7e]/g, '').trim().slice(0, max);
  return clean || null;
}

function boolOrNull(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

/**
 * The summary in a packet from another participant, or null when it is not a valid one: over
 * SUMMARY_MAX_BYTES, not JSON, another version, a malformed sid or no layers. Every field is
 * clamped / capped; unknown fields are dropped.
 */
export function decodeSummary(bytes: Uint8Array): PresenterSummary | null {
  if (bytes.byteLength === 0 || bytes.byteLength > SUMMARY_MAX_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (m['v'] !== SUMMARY_VERSION) return null;
  const sid = typeof m['sid'] === 'string' && SID.test(m['sid']) ? m['sid'] : null;
  if (!sid || !Array.isArray(m['L'])) return null;
  const layers: SummaryLayer[] = [];
  for (const item of m['L'].slice(0, MAX_LAYERS)) {
    if (!Array.isArray(item)) continue;
    const rid = typeof item[0] === 'string' && RIDS.has(item[0]) ? item[0] : null;
    if (!rid) continue;
    layers.push({
      rid,
      on: item[1] === 1,
      width: clampNum(item[2], 0, 16_384),
      height: clampNum(item[3], 0, 16_384),
      fps: clampNum(item[4], 0, 240),
      kbps: clampNum(item[5], 0, 1_000_000),
      targetKbps: clampNum(item[6], 0, 1_000_000),
    });
  }
  if (layers.length === 0) return null;
  layers.sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
  const lim = m['lim'];
  const hint = m['ht'];
  const preset = clampNum(m['ps'], 1, 4);
  const sfu = Array.isArray(m['sfu']) ? [...new Set(m['sfu'].filter((r): r is string => typeof r === 'string' && RIDS.has(r)))].slice(0, MAX_LAYERS) : null;
  return {
    sid,
    codec: capStr(m['c'], 16) ?? '—',
    profile: capStr(m['p'], 16),
    encoder: capStr(m['e'], 64) ?? '—',
    hw: boolOrNull(m['hw']),
    captureWidth: clampNum(m['cw'], 0, 16_384),
    captureHeight: clampNum(m['ch'], 0, 16_384),
    preset: preset === null ? null : Math.round(preset),
    fpsCap: clampNum(m['fc'], 0, 240),
    hint: hint === 'detail' || hint === 'motion' ? hint : null,
    limitation: lim === 'none' || lim === 'cpu' || lim === 'bandwidth' || lim === 'other' ? lim : 'none',
    uplinkKbps: clampNum(m['up'], 0, BWE_CEILING_KBPS),
    rttMs: clampNum(m['rtt'], 0, 60_000),
    lossPct: clampNum(m['loss'], 0, 100),
    sfu,
    mismatch: m['mm'] === true,
    layers,
  };
}
