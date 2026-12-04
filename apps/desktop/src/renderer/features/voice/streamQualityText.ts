import { numberFormat, t, type MessageKey } from '../../i18n';
import type { InboundVideoStats } from '../../lib/media/stats';
import type { PresenterSummary, SummaryLayer } from '../../lib/media/streamQualityWire';
import type { InboundWindow, Verdict } from '../../lib/media/streamVerdict';
import { PRESETS, PRESET_LABEL } from './streamFormat';

/** Words of the «Качество стрима» panel (CBF-257) and its plain-text report. Pure, unit-tested. */

export type PanelRole = 'viewer' | 'presenter';

/** The verdict line and what to do, for a viewer or for the presenter about their own stream. */
export function verdictLines(v: Verdict, role: PanelRole): { title: string; advice: string } {
  const own = role === 'presenter';
  const code = v.primary;
  if (code === 'as_configured') {
    const raise = v.raise === 'preset' ? 'sq.raise.preset' : v.raise === 'motion' ? 'sq.raise.motion' : 'sq.raise.none';
    return { title: t(own ? 'sq.own.as_configured' : 'sq.v.as_configured'), advice: t(own ? (`${raise}Own` as MessageKey) : raise) };
  }
  const ownable = own && (code === 'presenter_cpu' || code === 'presenter_network' || code === 'wrong_layer');
  const base = ownable ? `sq.own.${code}` : `sq.v.${code}`;
  const doKey = ownable ? `sq.ownDo.${code}` : `sq.do.${code}`;
  return { title: t(base as MessageKey), advice: t(doKey as MessageKey) };
}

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

function frameWords(w: number | null, h: number | null, fps: number | null, rate: string): string {
  const size = w && h ? `${Math.round(w)}×${Math.round(h)}` : '—';
  return t('sq.frame', { size, fps: fps === null ? '—' : fmt0().format(fps), rate });
}

function hwWords(hw: boolean | null, kind: 'decoder' | 'encoder'): string | null {
  if (hw === null) return null;
  return t(kind === 'decoder' ? (hw ? 'sq.hwDecoder' : 'sq.swDecoder') : hw ? 'sq.hwEncoder' : 'sq.swEncoder');
}

const pct = (v: number): string => fmt1().format(v);

/** «Вы получаете»: a handful of human-readable lines. */
export function receivedLines(v: InboundVideoStats | null, w: InboundWindow | null, decoderHw: boolean | null, element: { width: number; height: number } | null): string[] {
  if (!v) return [t('sq.waiting')];
  const out = [frameWords(v.width, v.height, v.fps, rateWords(v.kbps))];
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
  if (top) out.push(frameWords(top.width, top.height, top.fps, t('sq.rateOf', { rate: rateWords(top.kbps), target: rateWords(top.targetKbps) })));
  const offs = s.layers.filter((l) => !l.on).map((l) => t('sq.layerOff', { layer: layerName(l.rid) }));
  if (on.length > 1 || offs.length) out.push([...on.slice(1).map((l) => layerLine(l)), ...offs].join(' · '));
  out.push(t(`sq.limit.${s.limitation}` as MessageKey));
  out.push([s.codec + (s.profile ? ` ${s.profile}` : ''), hwWords(s.hw, 'encoder')].filter(Boolean).join(' · '));
  const net = [s.uplinkKbps !== null ? t('sq.uplink', { rate: rateWords(s.uplinkKbps) }) : null, s.lossPct !== null ? t('sq.loss', { n: pct(s.lossPct) }) : null, s.rttMs !== null ? t('sq.rtt', { n: fmt0().format(s.rttMs) }) : null].filter(Boolean);
  if (net.length) out.push(net.join(' · '));
  const preset = PRESETS.find((p) => p === s.preset);
  const setup = [
    preset ? t('sq.preset', { preset: t(PRESET_LABEL[preset]) }) : null,
    s.captureWidth && s.captureHeight ? t('sq.capture', { size: `${Math.round(s.captureWidth)}×${Math.round(s.captureHeight)}` }) : null,
  ].filter(Boolean);
  if (setup.length) out.push(setup.join(' · '));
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
}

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
  if (r.viewers !== null) lines.push(`viewers ${r.viewers}`);
  return lines.join('\n');
}
