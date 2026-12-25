import { ScreenSharePreset } from '@calaba/protocol';
import { Activity } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import * as Popover from '../../components/radix/popover';
import { Button, IconButton, Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { log } from '../../lib/log';
import { minFps, shareLimits } from '../../lib/media/shareModeState';
import type { InboundVideoStats } from '../../lib/media/stats';
import { implIsHardware, type PresenterSummary } from '../../lib/media/streamQualityWire';
import { VerdictTracker, type InboundWindow, type Verdict } from '../../lib/media/streamVerdict';
import { toast } from '../../stores/toasts';
import { voice } from '../../services/voice';
import { useRooms } from '../../stores/rooms';
import { useSession } from '../../stores/session';
import { useStreamQuality } from '../../stores/streamQuality';
import { useVoice, type RemoteStream, type VoiceStats } from '../../stores/voice';
import { useWorkspaces } from '../../stores/workspaces';
import { popoverBox } from '../shell/menu';
import { modeControl, modeWords, qualityReport, receivedLines, secondaryLine, sentLines, sfuLine, verdictLines, verdictShown, type PanelRole } from './streamQualityText';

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
      // Two shares side by side (CBF-339): this share's own inbound video, not the primary one's.
      const inbound = (stats?.shares ? stats.shares[sid] : stats?.watching) ?? null;
      const rec = useStreamQuality.getState().byStream[sid];
      const element = elementSize(sid);
      const verdict = tracker.push(inbound, performance.now(), {
        summary: rec?.summary ?? null,
        elementHeightPx: element?.height ?? null,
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

export function StreamQualityBody({ stream, titleId }: { stream: RemoteStream; titleId: string }): ReactNode {
  const view = useQualityView(stream);
  // My stream already runs in «Экономия»: the advice does not repeat «включите экономию» (CBF-338).
  const economyOn = useVoice((s) => stream.local === true && s.myStream?.mode?.current.preset === ScreenSharePreset.ECONOMY);
  // «Режим сменился не полностью» in the mode block goes before «всё в порядке» (CBF-338).
  const diverged = useVoice((s) => stream.local === true && s.myStream?.mode?.error === 'diverged');
  const { title, advice } = verdictLines(view.verdict, view.role, economyOn);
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
      mode: view.role === 'presenter' ? (useVoice.getState().myStream?.mode ?? null) : null,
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
      {verdictShown(view.verdict, diverged) ? (
        <div className="flex gap-2.5" role="status" data-testid="stream-quality-verdict">
          <span className={cx('mt-[7px] size-2 shrink-0 rounded-full bg-current', tone)} aria-hidden />
          <div className="min-w-0">
            <div className="font-medium text-fg">{title}</div>
            <div className="text-[13px] text-muted">{advice}</div>
            {also ? <div className="mt-0.5 text-[13px] text-muted">{also}</div> : null}
          </div>
        </div>
      ) : null}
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
          listTestId="stream-quality-sent-stats"
        >
          <OwnMode />
        </Column>
      )}
    </div>
  );
}

/**
 * The presenter's mode block at the top of «Вы отправляете», right under the verdict's advice
 * (CBF-338, docs/02 «Смена режима на ходу»): the selected mode and the one action there is —
 * «Включить экономию», «Вернуть …» or «Повторить». A leaf with its own subscriptions: the mode
 * state changes only on a switch, the 2 s stats tick does not render it. The switch itself lives
 * in the voice service — closing the panel does not cancel it, reopening shows where it got to.
 */
export function OwnMode(): ReactNode {
  const mode = useVoice((s) => s.myStream?.mode);
  const grantedFps = useVoice((s) => s.myStream?.grantedFps);
  const roomId = useVoice((s) => s.roomId);
  const wsId = useVoice((s) => s.workspaceId);
  const roomMax = useRooms((s) => (roomId ? s.byId[roomId]?.media?.maxStreamPreset : undefined));
  const planMax = useWorkspaces((s) => (wsId ? s.byId[wsId]?.ws.plan?.limits?.streamMaxPreset : undefined));
  const planFps = useWorkspaces((s) => (wsId ? s.byId[wsId]?.ws.plan?.limits?.streamMaxFps : undefined));
  if (!mode) return null;
  const v = modeControl(mode, shareLimits(roomMax, planMax, minFps(grantedFps, planFps)));
  const run = (): void => {
    if (v.action?.kind === 'economy') voice.streamEconomy();
    else if (v.action?.kind === 'restore') voice.streamRestoreMode();
    else if (v.action?.kind === 'retry') voice.streamRetryMode();
  };
  // The mode's value («Экономия · до 5 кадров/с») never breaks inside itself: the label may break
  // only before it, and a button that does not fit beside the label drops to its own row (left).
  const value = modeWords(mode.current);
  const head = v.label.endsWith(value) ? v.label.slice(0, -value.length) : null;
  return (
    <div className="mb-2 flex flex-col gap-1" data-testid="stream-quality-mode" data-mode={mode.current.preset} data-busy={v.busy || undefined}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 mobile:flex-col mobile:flex-nowrap mobile:items-stretch mobile:gap-2">
        <div className="min-w-0 flex-auto text-[13px] font-medium text-fg" role="status">
          {head === null ? (
            v.label
          ) : (
            <>
              {head}
              <span className="whitespace-nowrap">{value}</span>
            </>
          )}
        </div>
        {v.action ? (
          <Button size="sm" variant="secondary" busy={v.busy} onClick={run} data-testid="stream-quality-mode-action" data-action={v.action.kind}>
            {v.action.label}
          </Button>
        ) : null}
      </div>
      {v.error ? (
        <div className="text-[12px] leading-[18px] text-warn" role="alert" data-testid="stream-quality-mode-error">
          {v.error}
        </div>
      ) : null}
      {v.hint ? <div className="text-[12px] leading-[18px] text-muted">{v.hint}</div> : null}
      {v.note ? (
        <div className="text-[12px] leading-[18px] text-muted" data-testid="stream-quality-mode-note">
          {v.note}
        </div>
      ) : null}
    </div>
  );
}

function Column({ title, lines, testId, listTestId, children }: { title: string; lines: string[]; testId: string; listTestId?: string; children?: ReactNode }): ReactNode {
  return (
    <section className="min-w-0" data-testid={testId}>
      <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">{title}</h3>
      {children}
      <ul className="flex flex-col text-[12px] leading-[18px] text-fg" data-testid={listTestId}>
        {lines.map((l, i) => (
          <li key={i} className="break-words">
            {l}
          </li>
        ))}
      </ul>
    </section>
  );
}
