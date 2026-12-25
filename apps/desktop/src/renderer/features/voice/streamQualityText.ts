import { SCREEN_SHARE_PRESETS, ScreenSharePreset, type ConcreteScreenSharePreset } from '@calaba/protocol';
import { numberFormat, plural, t, type MessageKey } from '../../i18n';
import { economyOption, restoreOption, type ActualParams, type ShareLimits, type ShareMode, type ShareModeState } from '../../lib/media/shareModeState';
import type { InboundVideoStats } from '../../lib/media/stats';
import type { PresenterSummary, SummaryLayer } from '../../lib/media/streamQualityWire';
import type { InboundWindow, Verdict } from '../../lib/media/streamVerdict';
import { streamPresetLock } from '../../lib/plan';
import { PRESETS, PRESET_LABEL } from './streamFormat';

/** Words of the «Качество стрима» panel (CBF-257) and its plain-text report. Pure, unit-tested. */

export type PanelRole = 'viewer' | 'presenter';

/**
 * The verdict line and what to do, for a viewer or for the presenter about their own stream.
 * `economyOn` (the presenter's stream is already in «Экономия», CBF-338): the advice no longer
 * says to turn it on.
 */
export function verdictLines(v: Verdict, role: PanelRole, economyOn = false): { title: string; advice: string } {
  const own = role === 'presenter';
  const code = v.primary;
  if (code === 'as_configured') {
    const raise = v.raise === 'preset' ? 'sq.raise.preset' : v.raise === 'motion' ? 'sq.raise.motion' : 'sq.raise.none';
    return { title: t(own ? 'sq.own.as_configured' : 'sq.v.as_configured'), advice: t(own ? (`${raise}Own` as MessageKey) : raise) };
  }
  const ownable = own && (code === 'presenter_cpu' || code === 'presenter_network' || code === 'wrong_layer');
  const base = ownable ? `sq.own.${code}` : `sq.v.${code}`;
  const lower = own && (code === 'presenter_cpu' || code === 'presenter_network');
  const doKey = lower && economyOn ? `sq.ownDoEco.${code}` : ownable ? `sq.ownDo.${code}` : `sq.do.${code}`;
  return { title: t(base as MessageKey), advice: t(doKey as MessageKey) };
}

/**
 * Is the verdict shown? While my stream's mode is applied only partly (`diverged`, CBF-338) the
 * mode block's warning goes first: «всё в порядке» with the advice to raise the quality would
 * contradict it, «измеряем» would only announce that. A real cause (computer, link) stays.
 */
export function verdictShown(v: Verdict, diverged: boolean): boolean {
  return !diverged || (v.primary !== 'as_configured' && v.primary !== 'measuring');
}

// ---------------------------------------------------------------- the stream's mode (CBF-338)

const fpsUpTo = (fps: number): string => t('sq.upTo', { v: plural('sq.fpsGen', Math.round(fps)) });

/**
 * The selected mode in words: «720p · 15 кадров/с», «Экономия · до 5 кадров/с» (a limit — on a
 * static screen the real rate is lower; what a viewer really gets is in «Вы получаете»).
 */
export function modeWords(mode: ShareMode): string {
  const fps = mode.preset === ScreenSharePreset.ECONOMY ? fpsUpTo(mode.fps) : plural('sq.fps', Math.round(mode.fps));
  return `${t(PRESET_LABEL[mode.preset])} · ${fps}`;
}

function actualWords(a: ActualParams): string {
  const parts: string[] = [];
  if (a.frame) parts.push(`${a.frame.width}×${a.frame.height}`);
  if (a.captureFps !== null) parts.push(t('sq.mode.actualCapture', { fps: fpsUpTo(a.captureFps) }));
  if (a.maxFramerate !== null && a.maxBitrate !== null) parts.push(t('sq.mode.actualEncoder', { fps: fpsUpTo(a.maxFramerate), rate: t('sq.upTo', { v: rateWords(a.maxBitrate / 1000) }) }));
  return parts.join(' · ') || '—';
}

/** What the presenter's mode block shows: the mode, at most one action, and what it means. */
export interface ModeControlView {
  /** «Выбранный режим: 720p · 15 кадров/с». */
  label: string;
  /** The only button. `busy`: a switch runs — «Применяем…», disabled. */
  action: { kind: 'economy' | 'restore' | 'retry'; label: string } | null;
  busy: boolean;
  /** Under the button: whom the action touches and how. */
  hint: string | null;
  /** Why the starting mode cannot be returned to, or why nothing can be switched. */
  note: string | null;
  /** The last switch failed; «changed only partly» stays while its retry runs. */
  error: string | null;
}

export function modeControl(state: ShareModeState, limits: ShareLimits): ModeControlView {
  const view: ModeControlView = { label: t('sq.mode.own', { mode: modeWords(state.current) }), action: null, busy: false, hint: null, note: null, error: null };
  if (!state.supported) return { ...view, note: t('sq.mode.unsupported') };
  const economyHint = (m: ShareMode): string => t('sq.mode.enableHint', { res: `${SCREEN_SHARE_PRESETS[m.preset].height}p`, fps: plural('sq.fpsGen', m.fps) });
  const diverged = state.error === 'diverged' ? t('sq.mode.diverged', { actual: state.actual ? actualWords(state.actual) : '—' }) : null;
  if (state.pending) {
    const toEconomy = state.pending.preset === ScreenSharePreset.ECONOMY;
    return { ...view, busy: true, action: { kind: toEconomy ? 'economy' : 'restore', label: t('sq.mode.applying') }, hint: toEconomy && !diverged ? economyHint(state.pending) : null, error: diverged };
  }
  if (diverged) return { ...view, action: { kind: 'retry', label: t('common.retry') }, error: diverged };
  view.error = state.error === 'failed' ? t('sq.mode.failed') : null;
  const back = restoreOption(state, limits);
  if (back.kind === 'blocked' || (back.kind === 'restore' && back.limited)) {
    const lock = streamPresetLock(state.original.preset, limits.roomMax, limits.planMax);
    view.note = t(lock === 'room' ? 'sq.mode.limited.room' : 'sq.mode.limited.plan', { mode: modeWords(state.original) });
  }
  const economy = economyOption(state, limits);
  if (economy) return { ...view, action: { kind: 'economy', label: t('sq.mode.enable') }, hint: economyHint(economy) };
  if (back.kind === 'restore') view.action = { kind: 'restore', label: t('sq.mode.restore', { mode: modeWords(back.mode) }) };
  return view;
}

const isPreset = (p: number | null): p is ConcreteScreenSharePreset => PRESETS.some((x) => x === p);

/** «Ещё: интернет ведущего» for the secondary cause, null without one. */
export function secondaryLine(v: Verdict): string | null {
  return v.secondary ? t('sq.also', { cause: t(`sq.short.${v.secondary}` as MessageKey) }) : null;
}

const fmt0 = (): Intl.NumberFormat => numberFormat({ maximumFractionDigits: 0 });
const fmt1 = (): Intl.NumberFormat => numberFormat({ maximumFractionDigits: 1 });

/** «850 кбит/с», «1,2 Мбит/с»; «—» when unknown. */
export function rateWords(kbps: number | null | undefined): string {
  if (kbps === null || kbps === undefined || !Number.isFinite(kbps) || kbps < 0) return '—';
  return kbps >= 1000 ? t('sq.rate.mbps', { n: fmt1().format(kbps / 1000) }) : t('sq.rate.kbps', { n: fmt0().format(kbps) });
}

function frameWords(w: number | null, h: number | null, fps: number | null): string {
  const size = w && h ? `${Math.round(w)}×${Math.round(h)}` : '—';
  return t('sq.frame', { size, fps: fps === null ? '—' : fmt0().format(fps) });
}

function hwWords(hw: boolean | null, kind: 'decoder' | 'encoder'): string | null {
  if (hw === null) return null;
  return t(kind === 'decoder' ? (hw ? 'sq.hwDecoder' : 'sq.swDecoder') : hw ? 'sq.hwEncoder' : 'sq.swEncoder');
}

const pct = (v: number): string => fmt1().format(v);

/** «Вы получаете»: a handful of human-readable lines. */
export function receivedLines(v: InboundVideoStats | null, w: InboundWindow | null, decoderHw: boolean | null, element: { width: number; height: number } | null): string[] {
  if (!v) return [t('sq.waiting')];
  const out = [frameWords(v.width, v.height, v.fps), rateWords(v.kbps)];
  const link = [t('sq.loss', { n: pct(w?.lossPct ?? 0) })];
  if (w?.jitterMs !== null && w?.jitterMs !== undefined) link.push(t('sq.jitter', { n: fmt0().format(w.jitterMs) }));
  out.push(link.join(' · '));
  const smooth: string[] = [];
  if (w && w.freezes > 0) smooth.push(t('sq.freezes', { n: w.freezes }));
  if (w?.droppedPct) smooth.push(t('sq.dropped', { n: pct(w.droppedPct) }));
  if (w?.decodeMsPerFrame !== null && w?.decodeMsPerFrame !== undefined) smooth.push(t('sq.decodeMs', { n: fmt1().format(w.decodeMsPerFrame) }));
  if (smooth.length) out.push(smooth.join(' · '));
  const dec = [v.codec, hwWords(decoderHw, 'decoder')].filter(Boolean).join(' · ');
  if (dec) out.push(dec);
  if (element) out.push(t('sq.onScreen', { size: `${element.width}×${element.height}` }));
  return out;
}

const RID_KEY: Record<string, MessageKey> = { q: 'sq.layer.thumb', h: 'sq.layer.full', f: 'sq.layer.full' };

function layerName(rid: string): string {
  return t(RID_KEY[rid] ?? 'sq.layer.full');
}

/** «Ведущий отправляет» / «Вы отправляете»: lines of the presenter's summary. */
export function sentLines(s: PresenterSummary | null, role: PanelRole): string[] {
  if (!s) return [t(role === 'viewer' ? 'sq.noData' : 'sq.waiting')];
  const on = s.layers.filter((l) => l.on);
  const out: string[] = [];
  const top = on[0];
  if (top) out.push(frameWords(top.width, top.height, top.fps), t('sq.rateOf', { rate: rateWords(top.kbps), target: rateWords(top.targetKbps) }));
  const offs = s.layers.filter((l) => !l.on).map((l) => t('sq.layerOff', { layer: layerName(l.rid) }));
  if (on.length > 1 || offs.length) out.push([...on.slice(1).map((l) => layerLine(l)), ...offs].join(' · '));
  out.push(t(`sq.limit.${s.limitation}` as MessageKey));
  out.push([s.codec + (s.profile ? ` ${s.profile}` : ''), hwWords(s.hw, 'encoder')].filter(Boolean).join(' · '));
  if (s.uplinkKbps !== null) out.push(t('sq.uplink', { rate: rateWords(s.uplinkKbps) }));
  const net = [s.lossPct !== null ? t('sq.loss', { n: pct(s.lossPct) }) : null, s.rttMs !== null ? t('sq.rtt', { n: fmt0().format(s.rttMs) }) : null].filter(Boolean);
  if (net.length) out.push(net.join(' · '));
  if (s.captureWidth && s.captureHeight) out.push(t('sq.capture', { size: `${Math.round(s.captureWidth)}×${Math.round(s.captureHeight)}` }));
  // The mode the presenter chose, on its own line: a limit, not what arrives (that is «Вы получаете»).
  // The presenter's own panel shows it in the mode block, from the stream's state.
  if (role === 'viewer' && isPreset(s.preset)) {
    out.push(t('sq.mode.presenter', { mode: s.fpsCap ? modeWords({ preset: s.preset, fps: s.fpsCap }) : t(PRESET_LABEL[s.preset]) }));
  }
  return out;
}

function layerLine(l: SummaryLayer): string {
  return `${layerName(l.rid)}: ${l.width && l.height ? `${Math.round(l.width)}×${Math.round(l.height)}` : '—'}`;
}

/** «Сервер просит: полный, превью» for the presenter (dynacast). */
export function sfuLine(s: PresenterSummary | null): string | null {
  if (!s?.sfu) return null;
  if (s.sfu.length === 0) return t('sq.sfuNone');
  return t('sq.sfu', { layers: [...new Set(s.sfu.map(layerName))].join(', ') });
}

// ---------------------------------------------------------------- report

export interface ReportInput {
  role: PanelRole;
  app: string;
  platform: string;
  at: Date;
  trackSid: string;
  verdict: Verdict;
  inbound: InboundVideoStats | null;
  window: InboundWindow | null;
  decoderHw: boolean | null;
  element: { width: number; height: number } | null;
  viewerCap: string;
  ice: string | null;
  rttMs: number | null;
  downKbps: number | null;
  summary: PresenterSummary | null;
  /** Seconds since the summary arrived (viewer), null on the presenter's side. */
  summaryAgeSec: number | null;
  viewers: number | null;
  /** The presenter's own stream: its mode state (CBF-338). */
  mode?: ShareModeState | null;
}

const modeCode = (m: ShareMode): string => `${m.preset}@${m.fps}`;

const n = (v: number | null | undefined, d = 0): string => (v === null || v === undefined || !Number.isFinite(v) ? '?' : v.toFixed(d));
const b = (v: boolean | null): string => (v === null ? '?' : v ? '1' : '0');

/** Plain text for developers: both sides' raw numbers, codes, app version, codec and ICE. */
export function qualityReport(r: ReportInput): string {
  const lines = [
    'Calab stream quality report',
    `app ${r.app} (${r.platform}) · ${r.at.toISOString()}`,
    `stream ${r.trackSid} · role ${r.role}`,
    `verdict ${r.verdict.primary}${r.verdict.secondary ? ` + ${r.verdict.secondary}` : ''}${r.verdict.raise ? ` · raise ${r.verdict.raise}` : ''}`,
    `ice ${r.ice ?? '?'} · rtt ${n(r.rttMs)} ms · in ${n(r.downKbps)} kbps`,
  ];
  if (r.role === 'viewer') {
    const v = r.inbound;
    const w = r.window;
    lines.push(
      v
        ? `recv ${n(v.width)}x${n(v.height)}@${n(v.fps)} ${v.codec}${v.profile ? ` ${v.profile}` : ''} ${n(v.kbps)} kbps dec=${v.decoder} hw=${b(r.decoderHw)} element=${r.element ? `${r.element.width}x${r.element.height}` : '?'} cap=${r.viewerCap}`
        : 'recv none',
    );
    if (w) {
      lines.push(
        `window ${n(w.spanSec)} s loss=${n(w.lossPct, 2)}% jitter=${n(w.jitterMs, 1)} ms freezes=${w.freezes} frozen=${n((w.frozenShare ?? NaN) * 100, 1)}% dropped=${n(w.droppedPct, 1)}% undecoded=${n(w.undecodedPct, 1)}% decode=${n(w.decodeMsPerFrame, 1)} ms/frame nack=${n(w.nackPerSec, 1)}/s`,
      );
    }
    if (v) lines.push(`totals lost=${v.packetsLost} recv=${n(v.packetsReceived)} framesRecv=${n(v.framesReceived)} decoded=${n(v.framesDecoded)} dropped=${n(v.framesDropped)} freezes=${n(v.freezeCount)} (${n(v.freezesSec, 1)} s) pli=${n(v.pliCount)} nack=${n(v.nackCount)}`);
  }
  const s = r.summary;
  if (s) {
    lines.push(
      `${r.role === 'viewer' ? 'presenter' : 'send'} ${s.codec}${s.profile ? ` ${s.profile}` : ''} enc=${s.encoder} hw=${b(s.hw)} capture=${n(s.captureWidth)}x${n(s.captureHeight)} preset=${n(s.preset)} fpsCap=${n(s.fpsCap)} hint=${s.hint ?? '?'} lim=${s.limitation} up=${n(s.uplinkKbps)} kbps rtt=${n(s.rttMs)} ms loss=${n(s.lossPct, 1)}% sfu=${s.sfu ? s.sfu.join(',') || 'none' : '?'}${s.mismatch ? ' MISMATCH' : ''}${r.summaryAgeSec !== null ? ` age=${n(r.summaryAgeSec)} s` : ''}`,
    );
    for (const l of s.layers) lines.push(`  ${l.rid}:${l.on ? 'on' : 'off'} ${n(l.width)}x${n(l.height)}@${n(l.fps)} ${n(l.kbps)}/${n(l.targetKbps)} kbps`);
  } else lines.push(r.role === 'viewer' ? 'presenter no summary (older app or not received yet)' : 'send no stats yet');
  const m = r.mode;
  if (m) {
    const a = m.actual;
    lines.push(
      `mode ${modeCode(m.current)} · started ${modeCode(m.original)}${m.pending ? ` · applying ${modeCode(m.pending)}` : ''}${m.error ? ` · ${m.error}` : ''}${a ? ` · actual capture=${n(a.captureFps)} fps enc=${n(a.maxFramerate)} fps/${n(a.maxBitrate === null ? null : a.maxBitrate / 1000)} kbps${a.frame ? ` ${a.frame.width}x${a.frame.height}` : ''}` : ''}${m.supported ? '' : ' · unsupported'}`,
    );
  }
  if (r.viewers !== null) lines.push(`viewers ${r.viewers}`);
  return lines.join('\n');
}
