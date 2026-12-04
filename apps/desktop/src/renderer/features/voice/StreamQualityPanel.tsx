import { Activity } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import * as Popover from '../../components/radix/popover';
import { Button, IconButton, Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { log } from '../../lib/log';
import type { InboundVideoStats } from '../../lib/media/stats';
import { implIsHardware, type PresenterSummary } from '../../lib/media/streamQualityWire';
import { VerdictTracker, type InboundWindow, type Verdict } from '../../lib/media/streamVerdict';
import { toast } from '../../stores/toasts';
import { voice } from '../../services/voice';
import { useSession } from '../../stores/session';
import { useStreamQuality } from '../../stores/streamQuality';
import { useVoice, type RemoteStream, type VoiceStats } from '../../stores/voice';
import { popoverBox } from '../shell/menu';
import { qualityReport, receivedLines, secondaryLine, sentLines, sfuLine, verdictLines, type PanelRole } from './streamQualityText';

/**
 * «Качество стрима» (CBF-257, ADR-0183, docs/02 «Стрим: диагностика качества»): a button in the
 * stream's control bar and a popover that says what arrives, on whose side the problem is and what
 * it is. Closed, it costs nothing: the popover body (and its one subscription to the 2 s stats
 * tick) is mounted only while open, and nothing else in the call re-renders.
 */
export function StreamQualityButton({ stream, className, onOpenChange }: { stream: RemoteStream; className?: string; onOpenChange?: (open: boolean) => void }): ReactNode {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  // Unmounted while open (another stream on the stage, the stream ended): the control bar may hide again.
  useEffect(() => () => onOpenChange?.(false), [onOpenChange]);
  return (
    <Popover.Root
      open={open}
      modal={false}
      onOpenChange={(o) => {
        setOpen(o);
        onOpenChange?.(o);
      }}
    >
      <Tip label={t('sq.button')}>
        <Popover.Trigger asChild>
          <IconButton tip={false} size="sm" label={t('sq.button')} className={cx(className, open && 'bg-white/15')} data-testid="stream-quality-button">
            <Activity className="size-4" aria-hidden />
          </IconButton>
        </Popover.Trigger>
      </Tip>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="center"
          sideOffset={8}
          collisionPadding={12}
          aria-labelledby={titleId}
          data-testid="stream-quality"
          className={cx(popoverBox, 'selectable max-h-[var(--radix-popover-content-available-height)] w-[480px] max-w-[calc(100vw-24px)] overflow-y-auto p-4')}
        >
          <StreamQualityBody stream={stream} titleId={titleId} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

interface View {
  role: PanelRole;
  verdict: Verdict;
  inbound: InboundVideoStats | null;
  window: InboundWindow | null;
  decoderHw: boolean | null;
  element: { width: number; height: number } | null;
  summary: PresenterSummary | null;
  summaryAt: number | null;
  viewers: number | null;
  stats: VoiceStats | null;
}

const MEASURING: Verdict = { primary: 'measuring', secondary: null, raise: null };

/**
 * The displayed box of the stream's largest `<video>` on screen (object-contain), device pixels:
 * what adaptive stream sizes the layer by. null while nothing is attached.
 */
function elementSize(trackSid: string): { width: number; height: number } | null {
  let best: { width: number; height: number } | null = null;
  for (const el of voice.streamVideo(trackSid)?.attachedElements ?? []) {
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (!w || !h) continue;
    const dpr = el.ownerDocument.defaultView?.devicePixelRatio ?? 1;
    const v = el instanceof HTMLVideoElement && el.videoWidth && el.videoHeight ? el : null;
    const k = v ? Math.min(w / v.videoWidth, h / v.videoHeight) : 1;
    const box = v ? { width: Math.round(v.videoWidth * k * dpr), height: Math.round(v.videoHeight * k * dpr) } : { width: Math.round(w * dpr), height: Math.round(h * dpr) };
    if (!best || box.height > best.height) best = box;
  }
  return best;
}

/** The panel's state: one update per 2 s stats tick, through its own subscription (a leaf). */
function useQualityView(stream: RemoteStream): View {
  const sid = stream.trackSid;
  const local = stream.local === true;
  const [view, setView] = useState<View>(() => ({
    role: local ? 'presenter' : 'viewer',
    verdict: MEASURING,
    inbound: null,
    window: null,
    decoderHw: null,
    element: null,
    summary: null,
    summaryAt: null,
    viewers: null,
    stats: null,
  }));
  useEffect(() => {
    const tracker = new VerdictTracker();
    const update = (stats: VoiceStats | null): void => {
      const v = useVoice.getState();
      if (local) {
        const summary = voice.streamSummary();
        setView({
          role: 'presenter',
          verdict: tracker.pushPresenter(summary),
          inbound: null,
          window: null,
          decoderHw: null,
          element: null,
          summary,
          summaryAt: null,
          viewers: v.myStream?.viewers ?? 0,
          stats,
        });
        return;
      }
      const inbound = stats?.watching ?? null;
      const rec = useStreamQuality.getState().byStream[sid];
      const element = elementSize(sid);
      const verdict = tracker.push(inbound, performance.now(), {
        summary: rec?.summary ?? null,
        elementHeightPx: element?.height ?? null,
        publishedTopHeight: voice.streamLayers(sid)[0]?.height ?? null,
        viewerCapped: (v.streamQuality[sid] ?? 'auto') !== 'auto',
      });
      setView({
        role: 'viewer',
        verdict,
        inbound,
        window: tracker.inboundWindow,
        decoderHw: inbound ? (inbound.powerEfficient ?? implIsHardware(inbound.decoder)) : null,
        element,
        summary: rec?.summary ?? null,
        summaryAt: rec?.at ?? null,
        viewers: null,
        stats,
      });
    };
    update(useVoice.getState().stats);
    return useVoice.subscribe((s, prev) => {
      if (s.stats !== prev.stats) update(s.stats);
    });
  }, [sid, local]);
  return view;
}

function StreamQualityBody({ stream, titleId }: { stream: RemoteStream; titleId: string }): ReactNode {
  const view = useQualityView(stream);
  const { title, advice } = verdictLines(view.verdict, view.role);
  const also = secondaryLine(view.verdict);
  const tone = view.verdict.primary === 'measuring' ? 'text-muted' : view.verdict.primary === 'as_configured' ? 'text-ok' : 'text-warn';
  const copy = (): void => {
    const info = useSession.getState().appInfo;
    const report = qualityReport({
      role: view.role,
      app: info?.version ?? '?',
      platform: info?.platform ?? '?',
      at: new Date(),
      trackSid: stream.trackSid,
      verdict: view.verdict,
      inbound: view.inbound,
      window: view.window,
      decoderHw: view.decoderHw,
      element: view.element,
      viewerCap: useVoice.getState().streamQuality[stream.trackSid] ?? 'auto',
      ice: voice.connectionPath(),
      rttMs: useVoice.getState().rttMs,
      downKbps: view.stats?.totalInKbps ?? null,
      summary: view.summary,
      summaryAgeSec: view.summaryAt === null ? null : (Date.now() - view.summaryAt) / 1000,
      viewers: view.viewers,
    });
    // The same text in main.log: a report sent without the clipboard can still be found.
    log.info(`stream quality report\n${report}`);
    void navigator.clipboard.writeText(report).then(
      () => toast.success(t('sq.copied')),
      () => toast.error(t('sq.copyFailed')),
    );
  };
  return (
    <div className="flex flex-col gap-3" data-verdict={view.verdict.primary}>
      <div className="flex items-center gap-3">
        <div id={titleId} className="min-w-0 flex-1 text-[15px] font-semibold">
          {t('sq.title')}
        </div>
        <Button size="sm" variant="secondary" onClick={copy} data-testid="stream-quality-copy">
          {t('sq.copy')}
        </Button>
      </div>
      <div className="flex gap-2.5" role="status" data-testid="stream-quality-verdict">
        <span className={cx('mt-[7px] size-2 shrink-0 rounded-full bg-current', tone)} aria-hidden />
        <div className="min-w-0">
          <div className="font-medium text-fg">{title}</div>
          <div className="text-[13px] text-muted">{advice}</div>
          {also ? <div className="mt-0.5 text-[13px] text-muted">{also}</div> : null}
        </div>
      </div>
      {view.role === 'viewer' ? (
        <div className="grid grid-cols-2 gap-x-5 gap-y-3 mobile:grid-cols-1">
          <Column title={t('sq.received')} lines={receivedLines(view.inbound, view.window, view.decoderHw, view.element)} testId="stream-quality-received" />
          <Column title={t('sq.sent')} lines={sentLines(view.summary, 'viewer')} testId="stream-quality-sent" />
        </div>
      ) : (
        <Column
          title={t('sq.ownSent')}
          lines={[...sentLines(view.summary, 'presenter'), t('sq.viewers', { n: view.viewers ?? 0 }), ...(sfuLine(view.summary) ? [sfuLine(view.summary) as string] : [])]}
          testId="stream-quality-sent"
        />
      )}
    </div>
  );
}

function Column({ title, lines, testId }: { title: string; lines: string[]; testId: string }): ReactNode {
  return (
    <section className="min-w-0" data-testid={testId}>
      <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">{title}</h3>
      <ul className="flex flex-col text-[12px] leading-[18px] text-fg">
        {lines.map((l, i) => (
          <li key={i} className="break-words">
            {l}
          </li>
        ))}
      </ul>
    </section>
  );
}
