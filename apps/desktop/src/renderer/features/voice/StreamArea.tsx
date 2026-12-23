import * as Dropdown from '../../components/radix/dropdown-menu';
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  Columns2,
  Ellipsis,
  Maximize2,
  MessageCircle,
  Mic,
  MicOff,
  Minimize,
  Minimize2,
  MonitorPlay,
  Fullscreen,
  PanelLeftClose,
  PanelLeftOpen,
  SquareArrowOutUpRight,
  TriangleAlert,
  Video,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Avatar } from '../../components/Avatar';
import { Badge, CloseButton, CountBadge, IconButton, Slider, cx } from '../../components/ui';
import { plural, t } from '../../i18n';
import { platform } from '../../platform';
import { useMobile } from '../../lib/mobile';
import { audibleSid, audioOptions, canPairWith, pairLayout, pairOrder, slotOf, viewSwitchShown, type AudioOption, type PairSlot, type PairState, type SlotStatus } from '../../lib/sharePair';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { voice } from '../../services/voice';
import { useMessages } from '../../stores/messages';
import { showsUnread, useRooms } from '../../stores/rooms';
import { useUi } from '../../stores/ui';
import { useVoice, type RemoteStream, type StreamQuality } from '../../stores/voice';
import { useMemberName, useWorkspaces } from '../../stores/workspaces';
import { menuBox, menuItem } from '../shell/menu';
import { AnnotLayer, AnnotTools } from './Annotations';
import { CameraGrid, CameraPip, CameraStripTile, useAnyCamera, useStripCameras } from './CameraTiles';
import { FullscreenState, domHost, isExitKey, mainFullscreen, useIdle, useStreamFullscreen, windowHost } from './fullscreen';
import { PIP_SHADOW, WELCOME_ROW, layerLabel, pipSize, presetText, qualityOptions } from './streamFormat';
import { isTouchPrimary } from '../../lib/phone';
import { bindPopoutVideo } from './popoutVideo';
import { ZoomSurface } from './ZoomSurface';
import { ShareViewSwitch } from './ShareViewSwitch';
import { StreamQualityButton } from './StreamQualityPanel';

/**
 * <video> bound to a stream track: a remote one (its on-screen size drives adaptive stream, the
 * layer choice) or my own local one (docs/09 #18a: no subscription, the captured track itself).
 * Until the first frame arrives it shows the streamer's avatar on the video background instead
 * of a black box (review 2: black strip previews next to a grey stage).
 */
function StreamVideo({
  stream,
  wsId,
  avatarSize,
  className,
  annotate,
  zoom,
  onSize,
}: {
  stream: RemoteStream;
  wsId: string | null;
  avatarSize: number;
  className?: string;
  /** Viewer-side zoom and pan (issue #33): stage and full screen, not the PiP / strip tiles. */
  zoom?: boolean;
  /** Annotations over the video (ADR-0028): shown only, or shown and drawn on. */
  annotate?: 'view' | 'edit';
  /** The frame's size, when a frame arrives or its size changes (the pair's layout, CBF-339). */
  onSize?: (width: number, height: number) => void;
}): ReactNode {
  const ref = useRef<HTMLVideoElement>(null);
  const epoch = useVoice((s) => s.trackEpoch);
  const [hasFrame, setHasFrame] = useState(false);
  const trackSid = stream.trackSid;
  const sizeRef = useRef(onSize);
  useEffect(() => {
    sizeRef.current = onSize;
  }, [onSize]);
  useEffect(() => {
    const el = ref.current;
    const track = voice.streamVideo(trackSid);
    if (!el || !track) return;
    const onFrame = (): void => {
      setHasFrame(el.videoWidth > 0);
      if (el.videoWidth > 0 && el.videoHeight > 0) sizeRef.current?.(el.videoWidth, el.videoHeight);
    };
    el.addEventListener('loadeddata', onFrame);
    el.addEventListener('resize', onFrame);
    track.attach(el);
    onFrame();
    return () => {
      el.removeEventListener('loadeddata', onFrame);
      el.removeEventListener('resize', onFrame);
      track.detach(el);
    };
  }, [trackSid, epoch]);
  const body = (
    <>
      <video ref={ref} muted playsInline autoPlay className={cx('bg-[var(--color-video-bg)] object-contain', className)} />
      {hasFrame ? null : <StreamPlaceholder stream={stream} wsId={wsId} size={avatarSize} />}
      {annotate ? <AnnotLayer stream={stream} video={ref} interactive={annotate === 'edit'} /> : null}
    </>
  );
  return zoom ? (
    <ZoomSurface video={ref} resetKey={trackSid}>
      {body}
    </ZoomSurface>
  ) : (
    body
  );
}

function StreamPlaceholder({ stream, wsId, size }: { stream: RemoteStream; wsId: string | null; size: number }): ReactNode {
  const name = useMemberName(wsId, stream.userId);
  const avatar = useWorkspaces((s) => s.users[stream.userId]?.avatarFileId);
  return (
    <span className="pointer-events-none absolute inset-0 grid place-items-center bg-[var(--color-video-bg)]" aria-hidden data-testid="stream-placeholder">
      <Avatar userId={stream.userId} name={name} fileId={avatar || undefined} size={size} />
    </span>
  );
}

/**
 * Pop-out window: same-origin child window, React portal; video shows the same MediaStreamTrack.
 * It has the full-screen layout's overlay and its own «На весь экран» (docs/09 #18): the child
 * window's preload bridge puts *that* window in full screen (main answers the sender's window).
 */
function Popout({ stream, wsId, title, onClose }: { stream: RemoteStream; wsId: string | null; title: string; onClose: () => void }): ReactNode {
  const trackSid = stream.trackSid;
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const [child, setChild] = useState<Window | null>(null);
  const epoch = useVoice((s) => s.trackEpoch);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const w = window.open('about:blank', `calaba-popout-${trackSid}`, 'popup,width=960,height=580');
    if (!w) {
      onClose();
      return;
    }
    w.document.title = title;
    for (const node of Array.from(document.head.querySelectorAll('style, link[rel="stylesheet"]'))) {
      w.document.head.appendChild(node.cloneNode(true));
    }
    w.document.documentElement.dataset['theme'] = document.documentElement.dataset['theme'] ?? 'dark';
    w.document.body.style.margin = '0';
    w.document.body.style.background = '#000';
    const root = w.document.createElement('div');
    root.style.cssText = 'position:fixed;inset:0';
    w.document.body.appendChild(root);
    // The portal target lives in a window created here, so state must be set from the effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setContainer(root);
    setChild(w);
    w.addEventListener('pagehide', onClose);
    return () => {
      w.removeEventListener('pagehide', onClose);
      if (!w.closed) w.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackSid]);

  // Only the detached window renders this track; it also owns adaptive-stream visibility.
  useEffect(() => {
    const el = videoRef.current;
    const track = voice.streamVideo(trackSid);
    if (!el || !track || !child) return;
    return bindPopoutVideo(track, el, child);
  }, [container, child, trackSid, epoch]);

  if (!container || !child) return null;
  return createPortal(
    <PopoutView stream={stream} wsId={wsId} win={child}>
      <ZoomSurface video={videoRef} resetKey={trackSid}>
        <video ref={videoRef} muted playsInline autoPlay className="size-full bg-[var(--color-video-bg)] object-contain" />
        <AnnotLayer stream={stream} video={videoRef} win={child} interactive />
      </ZoomSurface>
    </PopoutView>,
    container,
  );
}

/** Call-scoped host: changing rooms, calendar or workspace must not close the stream window. */
export function StreamPopout(): ReactNode {
  const current = useVoice((s) => s.stage === 'popout' ? s.streams.find((stream) => stream.trackSid === s.watching) : undefined);
  const wsId = useVoice((s) => s.workspaceId);
  const name = useMemberName(wsId, current?.userId ?? '');
  const onClose = useCallback(() => voice.setStage('expanded'), []);
  return current ? <Popout key={current.trackSid} stream={current} wsId={wsId} title={`${name} — Calab`} onClose={onClose} /> : null;
}

/** The pop-out's full-screen state, on the pop-out window's own bridge (or its Fullscreen API). */
function PopoutView({ stream, wsId, win, children }: { stream: RemoteStream; wsId: string | null; win: Window; children: ReactNode }): ReactNode {
  const [on, setOn] = useState(false);
  const [fs] = useState(() => {
    // The pop-out's own preload bridge (the child window gets it too); the DOM API otherwise.
    const bridge = (win as Partial<Pick<Window, 'calaba'>>).calaba?.window;
    return new FullscreenState(bridge ? windowHost(bridge) : domHost(win.document), setOn);
  });
  useEffect(() => () => fs.dispose(), [fs]);
  const onToggle = useCallback(() => fs.toggle(), [fs]);
  const containerRef = useCallback((el: HTMLDivElement | null) => fs.attach(el), [fs]);
  return (
    <FullscreenView stream={stream} wsId={wsId} win={win} fullscreen={on} onToggle={onToggle} containerRef={containerRef}>
      {children}
    </FullscreenView>
  );
}

/**
 * Video-only layout with a thin overlay (docs/09 #18b): streamer, quality / fps, sound and
 * «Свернуть» on one bar at the top; the bar and the cursor hide after 2 s without movement. Esc
 * and ⌃⌘F leave full screen. Used by the main window's full screen and by the pop-out.
 */
function FullscreenView({
  stream,
  wsId,
  win,
  fullscreen,
  onToggle,
  containerRef,
  children,
}: {
  stream: RemoteStream;
  wsId: string | null;
  /** The window the view lives in (keys are listened to there: the pop-out is another window). */
  win: Window;
  fullscreen: boolean;
  onToggle: () => void;
  containerRef: (el: HTMLDivElement | null) => void;
  children: ReactNode;
}): ReactNode {
  const { idle, poke } = useIdle(FULLSCREEN_IDLE_MS);
  const name = useMemberName(wsId, stream.userId);
  const quality = useStreamQualityText(stream);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      poke();
      if (fullscreen && isExitKey(e)) {
        e.preventDefault();
        onToggle();
      }
    };
    win.addEventListener('keydown', onKey);
    return () => win.removeEventListener('keydown', onKey);
  }, [win, fullscreen, poke, onToggle]);
  const hidden = idle;
  return (
    <div
      ref={containerRef}
      data-testid="stream-fullscreen"
      data-fullscreen={fullscreen ? 'true' : 'false'}
      role="region"
      aria-label={t('streamView.of', { name })}
      onPointerMove={poke}
      onPointerDown={poke}
      // no-drag: over the title bar's drag region, clicks must reach the overlay (docs/09 #1).
      className={cx('no-drag fixed inset-0 z-[var(--z-modal)] overflow-hidden bg-[var(--color-video-bg)]', hidden && 'cursor-none')}
    >
      {children}
      <AnnotTools stream={stream} win={win} visible={!hidden} />
      <div
        data-testid="stream-fullscreen-bar"
        className={cx(
          'absolute inset-x-0 top-0 flex h-11 items-center gap-2 bg-black/60 px-3 text-white transition-opacity duration-[var(--motion-fast)] focus-within:opacity-100',
          hidden ? 'pointer-events-none opacity-0' : 'opacity-100',
        )}
      >
        <span className="flex min-w-0 shrink">
          <StreamerChip stream={stream} wsId={wsId} />
        </span>
        {quality ? <span className="shrink-0 text-[12px] font-medium text-white/80">{quality}</span> : null}
        <span className="flex-1" />
        <OverlayMic />
        {stream.local ? null : <VolumeControl stream={stream} />}
        <button
          type="button"
          onClick={onToggle}
          className="flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-white/15 px-2.5 text-[12px] font-medium text-white transition-colors duration-[var(--motion-fast)] hover:bg-white/25"
          title={fullscreen ? t('streamView.leaveFullscreenHint') : undefined}
        >
          {fullscreen ? <Minimize className="size-3.5" aria-hidden /> : <Fullscreen className="size-3.5" aria-hidden />}
          {fullscreen ? t('streamView.leaveFullscreen') : t('stream.fullscreen')}
        </button>
      </div>
    </div>
  );
}

const FULLSCREEN_IDLE_MS = 2000;

/** «1080p · 30 fps»: what is received (remote, from getStats) or what I send (my stream's preset). */
function useStreamQualityText(stream: RemoteStream): string | null {
  const watching = useVoice((s) => (stream.local ? null : s.stats?.watching));
  const preset = useVoice((s) => (stream.local ? s.myStream?.preset : undefined));
  if (stream.local) return preset === undefined ? null : presetText(preset);
  if (!watching?.height) return null;
  return watching.fps ? `${layerLabel(watching.height)} · ${Math.round(watching.fps)} fps` : layerLabel(watching.height);
}

/** The main window's full-screen stage: the window goes full screen (desktop) or the container (web). */
function FullscreenStage({ stream, wsId }: { stream: RemoteStream; wsId: string | null }): ReactNode {
  const fs = mainFs();
  const onToggle = useCallback(() => fs.exit(), [fs]);
  const containerRef = useCallback((el: HTMLDivElement | null) => fs.attach(el), [fs]);
  return createPortal(
    <FullscreenView stream={stream} wsId={wsId} win={window} fullscreen onToggle={onToggle} containerRef={containerRef}>
      <StreamVideo stream={stream} wsId={wsId} avatarSize={96} className="size-full" annotate="edit" zoom />
    </FullscreenView>,
    document.body,
  );
}

function mainFs(): FullscreenState {
  return mainFullscreen(() => (platform.kind === 'web' ? domHost(document) : windowHost(platform.window)));
}

export interface Box {
  /** Offset of the message area's top inside the chat column (below header / pinned bar). */
  top: number;
  /** Height between that top and the composer. */
  height: number;
}

/**
 * Where the message area is: StreamArea renders a zero-height anchor right before the message
 * list, so its offsetTop is the list's top whatever sits above it (pinned bar, search panel).
 */
function useMessageBox(anchor: RefObject<HTMLDivElement | null>): Box {
  const [box, setBox] = useState<Box>({ top: 0, height: 0 });
  useLayoutEffect(() => {
    const el = anchor.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    const measure = (): void => {
      const composer = parseFloat(getComputedStyle(el).getPropertyValue('--composer-height')) || 64;
      const next = { top: el.offsetTop, height: Math.max(0, parent.clientHeight - el.offsetTop - composer) };
      setBox((b) => (b.top === next.top && b.height === next.height ? b : next));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(parent);
    for (let s = el.previousElementSibling; s; s = s.previousElementSibling) ro.observe(s);
    const composer = parent.querySelector('[data-testid="composer"]');
    if (composer) ro.observe(composer);
    return () => ro.disconnect();
  });
  return box;
}

const PIP_GAP = 16;

/** The same pill LIVE badge as in the room list (one style for every badge). */
function LiveBadge(): ReactNode {
  return <Badge tone="danger">{t('shell.live')}</Badge>;
}

/** Streamer chip over the video: avatar (speaking ring), name, LIVE. */
/** The mic on the full-screen / pop-out bar (CBF-4): same VoiceService call, a Tip like its neighbours. */
function OverlayMic(): ReactNode {
  const inVoice = useVoice((s) => s.roomId !== null);
  const muted = useVoice((s) => s.muted);
  const label = useVoice((s) => (s.serverMuted ? t('voiceUi.serverMuted') : s.muted ? t('voice.unmute') : t('voice.mute')));
  if (!inVoice) return null;
  return (
    <IconButton
      size="sm"
      label={label}
      className={cx(overlayBtn, muted && 'bg-[var(--color-danger)] hover:bg-[color-mix(in_srgb,var(--color-danger)_85%,white)]')}
      onClick={() => voice.toggleMute()}
      data-testid="stream-mic"
      data-muted={muted ? 'true' : 'false'}
    >
      {muted ? <MicOff className="size-4" aria-hidden /> : <Mic className="size-4" aria-hidden />}
    </IconButton>
  );
}

function StreamerChip({ stream, wsId, size = 'md' }: { stream: RemoteStream; wsId: string | null; size?: 'sm' | 'md' }): ReactNode {
  const name = useMemberName(wsId, stream.userId);
  const avatar = useWorkspaces((s) => s.users[stream.userId]?.avatarFileId);
  const speaking = useVoice((s) => s.speaking[stream.userId] ?? false);
  return (
    <span
      className={cx(
        'pointer-events-none flex min-w-0 items-center gap-1.5 rounded-full bg-black/60 py-0.5 pl-0.5 pr-1.5 text-white',
        size === 'sm' ? 'text-[11px]' : 'text-[12px]',
      )}
    >
      <Avatar userId={stream.userId} name={name} fileId={avatar || undefined} size={size === 'sm' ? 16 : 20} speaking={speaking} />
      <span className="min-w-0 truncate font-semibold" title={name}>
        {name}
      </span>
      {stream.local ? (
        <span data-testid="stream-self-badge" className="flex">
          <Badge tone="danger">{t('streamView.self')}</Badge>
        </span>
      ) : (
        <LiveBadge />
      )}
    </span>
  );
}

const overlayBtn = 'text-white hover:bg-white/15 hover:text-white';

// ---------------------------------------------------------------- PiP

function Pip({ stream, others, wsId, box }: { stream: RemoteStream; others: number; wsId: string | null; box: Box }): ReactNode {
  const wide = useMediaQuery('(min-width: 1200px)');
  const { w, h } = pipSize(wide, box.height, PIP_GAP);
  const name = useMemberName(wsId, stream.userId);
  return (
    <div
      data-testid="stream-pip"
      className="mat-popover group absolute right-4 z-[var(--z-pip)] overflow-hidden rounded-[var(--radius-panel)]"
      // Top-right of the message area (docs/08 layout): clear of the composer, the latest
      // messages and the bottom-aligned empty state. The black video background is inline: the
      // (unlayered) .mat-popover material would override a bg utility → light letterbox bars.
      // A visible edge + deeper shadow so the tile doesn't float unanchored over an empty feed (#56).
      style={{
        top: box.top + PIP_GAP,
        width: w,
        height: h,
        background: 'var(--color-video-bg)',
        boxShadow: PIP_SHADOW,
      }}
      aria-label={t('streamView.of', { name })}
      role="region"
    >
      <StreamVideo stream={stream} wsId={wsId} avatarSize={w < 240 ? 32 : 48} className="size-full" annotate="view" />
      <button type="button" className="absolute inset-0 rounded-[var(--radius-panel)]" onClick={() => voice.setStage('expanded')} aria-label={t('stream.expand')} />
      <span className="absolute bottom-2 left-2 flex max-w-[calc(100%-16px)]">
        <StreamerChip stream={stream} wsId={wsId} size={w < 240 ? 'sm' : 'md'} />
      </span>
      {others > 0 ? (
        <span className="pointer-events-none absolute left-2 top-2 rounded-full bg-black/60 px-2 text-[11px] font-medium leading-5 text-white">{t('streamView.more', { n: others })}</span>
      ) : null}
      <span className="absolute right-1.5 top-1.5 flex gap-0.5 rounded-[var(--radius-card)] bg-black/60 p-0.5 opacity-0 transition-opacity duration-[var(--motion-fast)] group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
        <IconButton size="sm" label={t('stream.expand')} className={overlayBtn} onClick={() => voice.setStage('expanded')}>
          <Maximize2 className="size-4" aria-hidden />
        </IconButton>
        <CloseButton label={t('stream.close')} shortcut="" className={overlayBtn} onClick={() => voice.watch(null)} />
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- expanded stage

function QualityMenu({ stream, onOpenChange }: { stream: RemoteStream; onOpenChange: (open: boolean) => void }): ReactNode {
  const current = useVoice((s) => s.streamQuality[stream.trackSid] ?? 'auto');
  const [options, setOptions] = useState(() => qualityOptions(voice.streamLayers(stream.trackSid)));
  const label = options.find((o) => o.value === current)?.label ?? t('streamView.qualityAuto');
  return (
    <Dropdown.Root
      modal={false}
      onOpenChange={(open) => {
        // Layers come from the SFU's track info, which may arrive after the first render.
        if (open) setOptions(qualityOptions(voice.streamLayers(stream.trackSid)));
        onOpenChange(open);
      }}
    >
      <Dropdown.Trigger asChild>
        <button
          type="button"
          aria-label={t('streamView.quality', { q: label })}
          className="flex h-7 items-center gap-1 rounded-[var(--radius-control)] px-2 text-[12px] font-medium text-white transition-colors duration-[var(--motion-fast)] hover:bg-white/15 data-[state=open]:bg-white/15"
        >
          {label}
          <ChevronDown className="size-3.5" aria-hidden />
        </button>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={cx(menuBox, 'min-w-36')} side="top" align="start" sideOffset={8}>
          <Dropdown.RadioGroup value={current} onValueChange={(v) => voice.setStreamQuality(stream.trackSid, v as StreamQuality)}>
            {options.map((o) => (
              <Dropdown.RadioItem key={o.value} value={o.value} className={menuItem}>
                <span className="grid size-4 place-items-center">
                  <Dropdown.ItemIndicator>
                    <Check className="size-4" aria-hidden />
                  </Dropdown.ItemIndicator>
                </span>
                {o.label}
              </Dropdown.RadioItem>
            ))}
          </Dropdown.RadioGroup>
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** My stream's control bar: the preset I send («1080p · 15 fps»), as plain text. */
function OwnQuality(): ReactNode {
  const preset = useVoice((s) => s.myStream?.preset);
  if (preset === undefined) return null;
  return <span className="flex h-7 items-center px-2 text-[12px] font-medium text-white">{presetText(preset)}</span>;
}

/** Stream audio volume: the stream's own <audio> element (docs/02 echo rule 1 — no WebAudio). */
function VolumeControl({ stream }: { stream: RemoteStream }): ReactNode {
  const volume = useVoice((s) => s.streamVolume[stream.userId] ?? 1);
  // Not played at all by my choice (CBF-339): another share of the pair is the audible one, shares
  // are silenced, or this stream was left large when a pair ended. The volume is untouched.
  const off = useVoice((s) => (s.compare ? audibleSid(s.compare) !== stream.trackSid : s.streamAudioHeld === stream.trackSid));
  const comparing = useVoice((s) => s.compare !== null);
  const [before, setBefore] = useState(1);
  if (!stream.hasAudio) {
    return (
      <IconButton size="sm" label={t('streamView.noAudio')} className={cx(overlayBtn, 'opacity-60')} aria-disabled onClick={() => undefined}>
        <VolumeX className="size-4" aria-hidden />
      </IconButton>
    );
  }
  if (off) {
    return (
      <IconButton
        size="sm"
        label={t('streamView.unmute')}
        className={overlayBtn}
        data-testid="stream-audio-off"
        onClick={() => (comparing ? voice.compareAudio(stream.trackSid) : voice.releaseStreamAudio())}
      >
        <VolumeX className="size-4" aria-hidden />
      </IconButton>
    );
  }
  const muted = volume === 0;
  return (
    // The slider slides out on hover / keyboard focus of the volume group (YouTube, Discord).
    <span className="group/vol flex items-center">
      <IconButton
        size="sm"
        label={muted ? t('streamView.unmute') : t('streamView.mute')}
        className={overlayBtn}
        onClick={() => {
          if (!muted) setBefore(volume);
          voice.setStreamVolume(stream.userId, muted ? before || 1 : 0);
        }}
      >
        {muted ? <VolumeX className="size-4" aria-hidden /> : <Volume2 className="size-4" aria-hidden />}
      </IconButton>
      <span className="w-0 overflow-hidden opacity-0 transition-opacity duration-[var(--motion-fast)] group-focus-within/vol:ml-1 group-focus-within/vol:w-20 group-focus-within/vol:opacity-100 group-hover/vol:ml-1 group-hover/vol:w-20 group-hover/vol:opacity-100">
        <Slider label={t('streamView.volume')} value={Math.round(volume * 100)} min={0} max={100} onChange={(v) => voice.setStreamVolume(stream.userId, v / 100)} />
      </span>
    </span>
  );
}

/**
 * A stream's thumbnail in the strip: a click opens it large. Another share's thumbnail also has a
 * menu — «…» (keyboard) and the right click open the same one — with «Показать два экрана рядом» (CBF-339).
 */
const PreviewTile = memo(function PreviewTile({
  stream,
  wsId,
  current,
  detached,
  compareMenu,
}: {
  stream: RemoteStream;
  wsId: string | null;
  current: boolean;
  detached: boolean;
  /** The share can be put next to the one open large. */
  compareMenu: boolean;
}): ReactNode {
  const name = useMemberName(wsId, stream.userId);
  const [menu, setMenu] = useState(false);
  return (
    <div
      className="group/tile relative shrink-0"
      data-testid="stream-preview"
      onContextMenu={
        compareMenu
          ? (e) => {
              e.preventDefault();
              setMenu(true);
            }
          : undefined
      }
    >
      <button
        type="button"
        aria-pressed={current}
        title={current ? t('streamView.watching') : name}
        onClick={() => voice.watch(stream.trackSid)}
        className={cx(
          'relative block h-[90px] w-[160px] overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-video-bg)] transition-shadow duration-[var(--motion-fast)]',
          current ? 'ring-2 ring-accent' : 'ring-1 ring-[var(--color-border-popover)] hover:ring-2 hover:ring-[var(--color-fill-hover)]',
        )}
      >
        {/* Named by its content — «Стрим: » + the visible chip (name, LIVE) — so the accessible name holds the visible text. */}
        <span className="sr-only">{t('streamView.of', { name: '' })}</span>
        {detached ? <StreamPlaceholder stream={stream} wsId={wsId} size={32} /> : <StreamVideo stream={stream} wsId={wsId} avatarSize={32} className="size-full" />}
        <span className="absolute bottom-1 left-1 flex max-w-[calc(100%-8px)]">
          <StreamerChip stream={stream} wsId={wsId} size="sm" />
        </span>
      </button>
      {compareMenu ? (
        <Dropdown.Root modal={false} open={menu} onOpenChange={setMenu}>
          <Dropdown.Trigger asChild>
            <IconButton
              size="sm"
              tip={false}
              label={t('compare.menu', { name })}
              data-testid="stream-preview-menu"
              className={cx(
                overlayBtn,
                'absolute right-1 top-1 rounded-full bg-black/60 transition-opacity duration-[var(--motion-fast)] focus-visible:opacity-100 group-hover/tile:opacity-100 [@media(hover:none)]:opacity-100',
                menu ? 'opacity-100' : 'opacity-0',
              )}
            >
              <Ellipsis className="size-4" aria-hidden />
            </IconButton>
          </Dropdown.Trigger>
          <Dropdown.Portal>
            <Dropdown.Content className={menuBox} side="top" align="end" sideOffset={6}>
              <Dropdown.Item className={menuItem} onSelect={() => voice.compareWith(stream.trackSid)}>
                <Columns2 className="size-4" aria-hidden />
                {t('compare.start')}
              </Dropdown.Item>
            </Dropdown.Content>
          </Dropdown.Portal>
        </Dropdown.Root>
      ) : null}
    </div>
  );
});

/**
 * Under the stage: the other streams and the cameras (docs/09 #42). The two shares of a pair have
 * no thumbnail — they are on the stage, or paused (CBF-339). The view switch (CBF-344) is always
 * in the bottom right corner: at the end of the thumbnails, or of the pair's bar without them.
 */
function Strip({
  streams,
  wsId,
  currentSid,
  detachedSid,
  compare,
  bar,
}: {
  streams: RemoteStream[];
  wsId: string | null;
  currentSid: string;
  detachedSid: string | null;
  compare: PairState | null;
  /** The pair's common bar, above the thumbnails. */
  bar?: ReactNode;
}): ReactNode {
  const cameras = useStripCameras(wsId);
  const phone = useMobile();
  const tiles = compare ? streams.filter((s) => slotOf(compare, s.trackSid) === null) : streams.length > 1 ? streams : [];
  const thumbs = tiles.length > 0 || cameras.length > 0;
  const viewSwitch = !phone && viewSwitchShown(streams, currentSid, compare) ? <ShareViewSwitch streams={streams} currentSid={currentSid} compare={compare} wsId={wsId} /> : null;
  const strip = thumbs ? (
    <div className="flex min-w-0 flex-1 justify-center-safe gap-2 overflow-x-auto p-0.5" role="group" aria-label={t('streamView.others')} data-testid="stream-strip">
      {tiles.map((s) => (
        <PreviewTile
          key={s.trackSid}
          stream={s}
          wsId={wsId}
          current={!compare && s.trackSid === currentSid}
          detached={s.trackSid === detachedSid}
          // One share is open large and this is another one; not offered on the phone layout.
          compareMenu={!compare && !phone && canPairWith(s, currentSid)}
        />
      ))}
      {cameras.map((id) => (
        <CameraStripTile key={`cam:${id}`} userId={id} wsId={wsId} />
      ))}
    </div>
  ) : null;
  return (
    <>
      {/* Too narrow for the bar and the switch: the switch wraps to its own line, still on the right. */}
      {bar || (viewSwitch && !thumbs) ? (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          {bar}
          {thumbs ? null : viewSwitch}
        </div>
      ) : null}
      {strip ? (
        <div className="flex shrink-0 items-end gap-2">
          {strip}
          {viewSwitch}
        </div>
      ) : null}
    </>
  );
}



/**
 * The room's chat unread while the stage hides the feed (issue #35): the mention counter as in
 * the room rows (it survives a muted room), else the unread counter, else — when the count is
 * unknown (no read state yet) — a plain dot; a quiet room shows only mentions (docs/09 #22).
 */
function ChatUnreadBadge(): ReactNode {
  const roomId = useVoice((s) => s.roomId);
  const mentions = useRooms((s) => (roomId ? (s.mentions[roomId] ?? 0) : 0));
  const unread = useRooms((s) => (roomId ? (s.unread[roomId] ?? 0) : 0));
  const dot = useRooms((s) => (roomId ? showsUnread(roomId, s) : false));
  if (mentions > 0) {
    return (
      <CountBadge count={mentions} aria-label={plural('shell.unreadMentions', mentions)} data-testid="stream-chat-unread" />
    );
  }
  if (unread > 0 && dot) {
    return (
      <CountBadge count={unread} tone="accent" aria-label={plural('stream.chatUnread', unread)} data-testid="stream-chat-unread" />
    );
  }
  return dot ? <span aria-label={t('ws.unread')} data-testid="stream-chat-unread" className="size-1.5 shrink-0 rounded-full bg-white" /> : null;
}

function Stage({
  stream,
  streams,
  wsId,
  box,
  emptyFeed,
  compare,
}: {
  stream: RemoteStream;
  streams: RemoteStream[];
  wsId: string | null;
  box: Box;
  emptyFeed: boolean;
  /** The stream is one share of a pair, enlarged (CBF-339): «К паре» and «Вернуться к одному экрану». */
  compare: PairState | null;
}): ReactNode {
  const stage = useVoice((s) => s.stage);
  const [menuOpen, setMenuOpen] = useState(false);
  const [qualityOpen, setQualityOpen] = useState(false);
  const name = useMemberName(wsId, stream.userId);
  return (
    <div
      data-testid="stream-stage"
      role="region"
      aria-label={t('streamView.of', { name })}
      className="absolute inset-x-0 z-[var(--z-sticky)] flex flex-col gap-2 bg-feed px-3 pb-3 pt-3"
      // Over the message area only: header and composer stay usable.
      // An empty room keeps its one-row welcome visible under the stage (docs/09 #56).
      style={{ top: box.top, bottom: emptyFeed ? `calc(var(--composer-height) + ${WELCOME_ROW}px)` : 'var(--composer-height)' }}
    >
      <div
        className="mat-popover group relative min-h-0 flex-1 overflow-hidden rounded-[var(--radius-panel)]"
        // Inline, as in the PiP: the unlayered .mat-popover material overrides a bg utility.
        style={{ background: 'var(--color-video-bg)' }}
      >
        {stage !== 'popout' ? <StreamVideo stream={stream} wsId={wsId} avatarSize={80} className="size-full" annotate="edit" zoom /> : null}
        {stage !== 'popout' ? <AnnotTools stream={stream} /> : null}
        <span className={cx('absolute left-3 top-3 flex', compare ? 'max-w-[calc(100%-230px)]' : 'max-w-[calc(100%-120px)]')}>
          <StreamerChip stream={stream} wsId={wsId} />
        </span>
        <span className="absolute right-3 top-3 flex items-center gap-1.5">
          {/* One share of a pair, enlarged (CBF-339): the way back to both, always visible. */}
          {compare ? (
            <button type="button" onClick={() => voice.compareBack()} className={pillBtn} data-testid="compare-back">
              <Columns2 className="size-3.5" aria-hidden />
              {t('compare.back')}
            </button>
          ) : null}
          {/* Focus mode hides the chat: an always-visible way back (the stream goes to the PiP). */}
          <button type="button" onClick={() => voice.setStage('pip')} className={pillBtn} title={t('stream.showChatHint')}>
            <MessageCircle className="size-3.5" aria-hidden />
            {t('stream.showChat')}
            <ChatUnreadBadge />
          </button>
        </span>
        {stage === 'popout' ? (
          <div className="absolute inset-0 grid place-items-center bg-black/80 text-white">
            <div className="text-center">
              <div className="font-semibold">{t('stream.inPopout')}</div>
              <button type="button" className="mt-2 rounded-[var(--radius-control)] px-2 py-1 text-white underline hover:bg-white/15" onClick={() => voice.setStage('expanded')}>
                {t('stream.returnHere')}
              </button>
            </div>
          </div>
        ) : null}
        {/* Control bar: shows on hover / keyboard focus (and while its menu is open); always on touch, where there is no hover. */}
        <div
          data-testid="stream-controls"
          className={cx(
            'absolute bottom-3 left-1/2 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-1 rounded-[var(--radius-card)] bg-black/70 p-1 ring-1 ring-white/10 transition-opacity duration-[var(--motion-fast)] group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100',
            menuOpen || qualityOpen ? 'opacity-100' : 'opacity-0',
          )}
        >
          {/* My own stream: what I send (the preset), nothing to choose or to hear (docs/09 #18a). */}
          {stream.local ? (
            <OwnQuality />
          ) : (
            <>
              <QualityMenu stream={stream} onOpenChange={setMenuOpen} />
              <span className="mx-0.5 h-4 w-px bg-white/25" aria-hidden />
              <VolumeControl stream={stream} />
            </>
          )}
          {/* What arrives and why it looks the way it does (CBF-257); mine: what I send. */}
          <StreamQualityButton key={stream.trackSid} stream={stream} className={overlayBtn} onOpenChange={setQualityOpen} />
          <span className="mx-0.5 h-4 w-px bg-white/25" aria-hidden />
          <IconButton size="sm" label={t('stream.collapse')} className={overlayBtn} onClick={() => voice.setStage('pip')}>
            <Minimize2 className="size-4" aria-hidden />
          </IconButton>
          {/* A phone browser has no second window (window.open leaves the page). */}
          {isTouchPrimary() ? null : (
            <IconButton size="sm" label={t('stream.popout')} className={overlayBtn} onClick={() => voice.setStage(stage === 'popout' ? 'expanded' : 'popout')}>
              <SquareArrowOutUpRight className="size-4" aria-hidden />
            </IconButton>
          )}
          <IconButton size="sm" label={t('stream.fullscreen')} className={overlayBtn} onClick={() => mainFs().request()}>
            <Fullscreen className="size-4" aria-hidden />
          </IconButton>
          {compare ? (
            <button type="button" onClick={() => voice.compareFinish()} className={barTextBtn} data-testid="compare-finish">
              {t('compare.finish')}
            </button>
          ) : (
            <CloseButton label={t('stream.close')} shortcut="" className={overlayBtn} onClick={() => voice.watch(null)} />
          )}
        </div>
      </div>
      {/* The stream is the main picture; other streams and the cameras line up underneath (docs/09 #42). */}
      <Strip streams={streams} wsId={wsId} currentSid={stream.trackSid} detachedSid={stage === 'popout' ? stream.trackSid : null} compare={compare} />
    </div>
  );
}

const pillBtn =
  'flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-black/60 px-2.5 text-[12px] font-medium text-white transition-colors duration-[var(--motion-fast)] hover:bg-black/75';
const barTextBtn =
  'flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-control)] px-2 text-[12px] font-medium text-white transition-colors duration-[var(--motion-fast)] hover:bg-white/15 data-[state=open]:bg-white/15';
const barBox = 'flex items-center gap-1 rounded-[var(--radius-card)] bg-black/70 p-1 ring-1 ring-white/10';
const PAIR_GAP = 8;
/** A tile narrower than this shows «Увеличить» as an icon: a full name + LIVE + three controls need about 420 px. */
const PAIR_COMPACT_BELOW = 440;

// ---------------------------------------------------------------- two shares side by side (CBF-339)

/** Whose share audio plays: one presenter of the pair, or «Без звука показов». */
function PairAudioMenu({ compare, wsId }: { compare: PairState; wsId: string | null }): ReactNode {
  const audible = audibleSid(compare);
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <button type="button" aria-label={t('compare.audio')} title={t('compare.audio')} className={barTextBtn} data-testid="compare-audio">
          {audible ? <Volume2 className="size-4" aria-hidden /> : <VolumeX className="size-4" aria-hidden />}
          <ChevronDown className="size-3.5" aria-hidden />
        </button>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={cx(menuBox, 'min-w-56')} side="top" align="center" sideOffset={8} data-testid="compare-audio-menu">
          <Dropdown.RadioGroup value={compare.audio ?? ''} onValueChange={(v) => voice.compareAudio(v || null)}>
            {audioOptions(compare).map((o) => (
              <PairAudioItem key={o.slot} option={o} wsId={wsId} />
            ))}
            <Dropdown.RadioItem value="" className={menuItem}>
              <RadioMark />
              {t('compare.audioNone')}
            </Dropdown.RadioItem>
          </Dropdown.RadioGroup>
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

function RadioMark(): ReactNode {
  return (
    <span className="grid size-4 shrink-0 place-items-center">
      <Dropdown.ItemIndicator>
        <Check className="size-4" aria-hidden />
      </Dropdown.ItemIndicator>
    </span>
  );
}

function PairAudioItem({ option, wsId }: { option: AudioOption; wsId: string | null }): ReactNode {
  const name = useMemberName(wsId, option.share.userId);
  const why = option.disabled === 'own' ? t('compare.audioOwn') : option.disabled === 'no-audio' ? t('compare.audioMissing') : null;
  return (
    // Unavailable: Radix makes it non-interactive (`aria-disabled`, skipped by the keys) and it looks
    // it — the name dimmed like any disabled item; the reason beside it stays at full muted strength.
    <Dropdown.RadioItem value={option.share.sid} disabled={why !== null} className={cx(menuItem, 'data-[disabled]:opacity-100')} data-testid="compare-audio-option">
      <RadioMark />
      <span className={cx('min-w-0 truncate', why && 'opacity-40')}>{name}</span>
      {why ? <span className="ml-auto pl-3 text-[12px] italic text-muted">{why}</span> : null}
    </Dropdown.RadioItem>
  );
}

/** «Оставить один показ»: which of the two stays. */
function KeepOneMenu({ compare, wsId }: { compare: PairState; wsId: string | null }): ReactNode {
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <button type="button" className="flex h-7 shrink-0 items-center gap-1 rounded-full bg-active px-2.5 text-[12px] font-medium text-fg hover:bg-hover" data-testid="compare-keep-one">
          {t('compare.keepOne')}
          <ChevronDown className="size-3.5" aria-hidden />
        </button>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={menuBox} side="bottom" align="end" sideOffset={6}>
          {pairOrder(compare).map((slot) => (
            <KeepOneItem key={slot} userId={compare[slot].userId} sid={compare[slot].sid} wsId={wsId} />
          ))}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

function KeepOneItem({ userId, sid, wsId }: { userId: string; sid: string; wsId: string | null }): ReactNode {
  const name = useMemberName(wsId, userId);
  return (
    <Dropdown.Item className={menuItem} onSelect={() => voice.compareKeep(sid)}>
      {name}
    </Dropdown.Item>
  );
}

/**
 * One of the two equal areas: the video whole and in its proportions, the presenter, whether its
 * audio plays, its own quality panel and «Увеличить». Keyed by the slot, placed by CSS `order`:
 * swapping never remounts the <video> (no re-attach, no re-subscription).
 */
const PairTile = memo(function PairTile({
  stream,
  slot,
  order,
  status,
  audible,
  compact,
  wsId,
  onRatio,
}: {
  stream: RemoteStream;
  slot: PairSlot;
  order: number;
  status: SlotStatus;
  audible: boolean;
  /** The tile is narrow: «Увеличить» is an icon, so the presenter's name fits. */
  compact: boolean;
  wsId: string | null;
  onRatio: (slot: PairSlot, ratio: number) => void;
}): ReactNode {
  const name = useMemberName(wsId, stream.userId);
  const onSize = useCallback((w: number, h: number) => onRatio(slot, w / h), [onRatio, slot]);
  const audioLabel = stream.local ? t('compare.audioOwn') : !stream.hasAudio ? t('compare.audioMissing') : audible ? t('compare.audioOn') : t('compare.audioOff');
  return (
    <div
      data-testid={`compare-tile-${slot}`}
      data-sid={stream.trackSid}
      data-status={status}
      role="group"
      aria-label={t('streamView.of', { name })}
      className="mat-popover relative min-h-0 min-w-0 flex-1 basis-0 overflow-hidden rounded-[var(--radius-panel)]"
      // Inline, as in the PiP: the unlayered .mat-popover material overrides a bg utility.
      style={{ order, background: 'var(--color-video-bg)' }}
    >
      {status === 'failed' ? (
        <div className="absolute inset-0 grid place-items-center px-4 text-center text-white" data-testid="compare-failed">
          <div>
            <div className="text-[13px] font-medium">{t('compare.failed')}</div>
            <button type="button" className="mt-2 inline-flex h-7 items-center rounded-full bg-white/15 px-3 text-[12px] font-medium text-white hover:bg-white/25" onClick={() => voice.compareRetry(stream.trackSid)}>
              {t('common.retry')}
            </button>
          </div>
        </div>
      ) : (
        <StreamVideo stream={stream} wsId={wsId} avatarSize={64} className="size-full" annotate="view" onSize={onSize} />
      )}
      {/* One row: the presenter's name has the room and truncates last, the controls never shrink. */}
      <span className="absolute inset-x-2 top-2 flex items-center gap-1">
        <span className="flex min-w-0 flex-1">
          <StreamerChip stream={stream} wsId={wsId} />
        </span>
        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-black/60 text-white" role="img" aria-label={audioLabel} title={audioLabel} data-testid="compare-tile-audio" data-audible={audible ? 'true' : 'false'}>
          {audible ? <Volume2 className="size-4" aria-hidden /> : <VolumeX className="size-4 opacity-70" aria-hidden />}
        </span>
        {/* Quality and diagnostics are per share: each tile opens its own panel. */}
        {stream.local || status === 'failed' ? null : (
          <span className="flex shrink-0 rounded-full bg-black/60">
            <StreamQualityButton key={stream.trackSid} stream={stream} className={cx(overlayBtn, 'rounded-full')} />
          </span>
        )}
        {/* A narrow tile (side by side in a small window): the icon alone, the words in the tooltip and the name. */}
        <button
          type="button"
          onClick={() => voice.compareEnlarge(stream.trackSid)}
          className={cx(pillBtn, compact && 'w-7 justify-center px-0')}
          aria-label={t('compare.enlargeOf', { name })}
          title={compact ? t('compare.enlargeOf', { name }) : undefined}
          data-testid="compare-enlarge"
          data-compact={compact ? 'true' : 'false'}
        >
          <Maximize2 className="size-3.5" aria-hidden />
          {compact ? null : t('compare.enlarge')}
        </button>
      </span>
    </div>
  );
});

/** The pair's area: its size picks side by side or stacked (one ResizeObserver, no polling). */
function usePairLayout(): { ref: RefObject<HTMLDivElement | null>; layout: 'row' | 'column'; compact: boolean; onRatio: (slot: PairSlot, ratio: number) => void } {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [ratios, setRatios] = useState<Record<PairSlot, number>>({ a: 16 / 9, b: 16 / 9 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = (): void => {
      const next = { w: el.clientWidth, h: el.clientHeight };
      setSize((s) => (s.w === next.w && s.h === next.h ? s : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // A frame size that moved by under 1 % (an odd pixel after a layer switch) is the same picture.
  const onRatio = useCallback((slot: PairSlot, ratio: number) => {
    setRatios((r) => (Math.abs(r[slot] - ratio) / r[slot] < 0.01 ? r : { ...r, [slot]: ratio }));
  }, []);
  const layout = pairLayout(size.w, size.h, ratios.a, ratios.b, PAIR_GAP);
  // From the same measurement (no observer per tile): side by side, each tile is half the area.
  const compact = layout === 'row' && (size.w - PAIR_GAP) / 2 < PAIR_COMPACT_BELOW;
  return { ref, layout, compact, onRatio };
}

/**
 * Two shares in two equal areas with one common bar. Personal: only my subscriptions, my audio
 * choice and my `calaba.watch` announcements change (services/voice.ts); the state and its rules
 * are lib/sharePair.ts. Drawing, the pop-out and full screen belong to a single enlarged share.
 */
function PairStage({ compare, streams, wsId, box, emptyFeed }: { compare: PairState; streams: RemoteStream[]; wsId: string | null; box: Box; emptyFeed: boolean }): ReactNode {
  const { ref, layout, compact, onRatio } = usePairLayout();
  const panelsHidden = useUi((s) => s.comparePanelsHidden);
  const a = streams.find((s) => s.trackSid === compare.a.sid);
  const b = streams.find((s) => s.trackSid === compare.b.sid);
  const nameA = useMemberName(wsId, compare.a.userId);
  const nameB = useMemberName(wsId, compare.b.userId);
  const audible = audibleSid(compare);
  const first = pairOrder(compare)[0];
  if (!a || !b) return null;
  return (
    <div
      data-testid="stream-stage"
      data-compare="pair"
      role="region"
      aria-label={first === 'a' ? t('compare.region', { a: nameA, b: nameB }) : t('compare.region', { a: nameB, b: nameA })}
      className="absolute inset-x-0 z-[var(--z-sticky)] flex flex-col gap-2 bg-feed px-3 pb-3 pt-3"
      style={{ top: box.top, bottom: emptyFeed ? `calc(var(--composer-height) + ${WELCOME_ROW}px)` : 'var(--composer-height)' }}
    >
      {compare.overload ? (
        <div role="status" className="flex shrink-0 items-center gap-2 rounded-[var(--radius-card)] bg-hover py-1 pl-3 pr-1 text-[12px] text-fg" data-testid="compare-overload">
          <TriangleAlert className="size-4 shrink-0 text-warn" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{t('compare.overload')}</span>
          <KeepOneMenu compare={compare} wsId={wsId} />
          <CloseButton shortcut="" onClick={() => voice.compareDismissOverload()} />
        </div>
      ) : null}
      <div ref={ref} data-testid="compare-pair" data-layout={layout} className={cx('flex min-h-0 flex-1', layout === 'row' ? 'flex-row' : 'flex-col')} style={{ gap: PAIR_GAP }}>
        <PairTile stream={a} slot="a" order={first === 'a' ? 0 : 1} status={compare.status.a} audible={audible === a.trackSid} compact={compact} wsId={wsId} onRatio={onRatio} />
        <PairTile stream={b} slot="b" order={first === 'b' ? 0 : 1} status={compare.status.b} audible={audible === b.trackSid} compact={compact} wsId={wsId} onRatio={onRatio} />
      </div>
      <Strip
        streams={streams}
        wsId={wsId}
        currentSid=""
        detachedSid={null}
        compare={compare}
        bar={
          <div className={cx(barBox, 'mx-auto max-w-full flex-wrap justify-center')} data-testid="compare-bar" role="toolbar" aria-label={t('compare.bar')}>
            <button type="button" onClick={() => voice.compareSwap()} className={barTextBtn} data-testid="compare-swap">
              <ArrowLeftRight className="size-4" aria-hidden />
              {t('compare.swap')}
            </button>
            <PairAudioMenu compare={compare} wsId={wsId} />
            <IconButton
              size="sm"
              label={panelsHidden ? t('compare.showPanels') : t('compare.hidePanels')}
              className={overlayBtn}
              data-testid="compare-panels"
              onClick={() => useUi.getState().setComparePanelsHidden(!panelsHidden)}
            >
              {panelsHidden ? <PanelLeftOpen className="size-4" aria-hidden /> : <PanelLeftClose className="size-4" aria-hidden />}
            </IconButton>
            {/* The island with the mic went with the panels: the mic stays one click away. */}
            {panelsHidden ? <OverlayMic /> : null}
            <span className="mx-0.5 h-4 w-px bg-white/25" aria-hidden />
            <button type="button" onClick={() => voice.setStage('pip')} className={barTextBtn} title={t('stream.showChatHint')}>
              <MessageCircle className="size-4" aria-hidden />
              {t('stream.showChat')}
              <ChatUnreadBadge />
            </button>
            <button type="button" onClick={() => voice.compareFinish()} className={barTextBtn} data-testid="compare-finish">
              {t('compare.finish')}
            </button>
          </div>
        }
      />
    </div>
  );
}

/** Live streams as chips (click = watch). */
function LiveChips({ streams, wsId }: { streams: RemoteStream[]; wsId: string | null }): ReactNode {
  if (!streams.length) return null;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px]">
      <MonitorPlay className="size-4 text-danger" aria-hidden />
      <span className="text-muted">{t('stream.live')}:</span>
      {streams.map((s) => (
        <LiveChip key={s.trackSid} stream={s} wsId={wsId} />
      ))}
    </span>
  );
}

/** Nothing on the stage: a slim bar with who is live and, with the camera PiP closed, «Камеры». */
function LiveBar({ streams, wsId, cameras }: { streams: RemoteStream[]; wsId: string | null; cameras: boolean }): ReactNode {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line px-4 py-1.5 text-[12px]" data-testid="stream-live-bar">
      <LiveChips streams={streams} wsId={wsId} />
      {cameras ? (
        <button type="button" onClick={() => voice.showVideo()} className="flex items-center gap-1.5 rounded-full bg-active px-2 py-0.5 text-fg hover:bg-hover">
          <Video className="size-3.5" aria-hidden />
          {t('video.grid')}
        </button>
      ) : null}
    </div>
  );
}

function LiveChip({ stream, wsId }: { stream: RemoteStream; wsId: string | null }): ReactNode {
  const name = useMemberName(wsId, stream.userId);
  return (
    <button type="button" onClick={() => voice.watch(stream.trackSid)} className="max-w-48 truncate rounded-full bg-active px-2 py-0.5 text-fg hover:bg-hover" title={name}>
      {name}
    </button>
  );
}

export function StreamArea(): ReactNode {
  const streams = useVoice((s) => s.streams);
  const watching = useVoice((s) => s.watching);
  const stage = useVoice((s) => s.stage);
  // Replaced only by a transition of the pair (lib/sharePair.ts), never by a tick.
  const compare = useVoice((s) => s.compare);
  const wsId = useVoice((s) => s.workspaceId);
  const anchor = useRef<HTMLDivElement>(null);
  const box = useMessageBox(anchor);
  const current = streams.find((s) => s.trackSid === watching);
  const roomId = useVoice((s) => s.roomId);
  const emptyFeed = useMessages((s) => {
    const r = roomId ? s.rooms[roomId] : undefined;
    return !!r && r.loaded && r.items.length === 0 && !r.hasMoreBefore && !r.hasMoreAfter;
  });
  const anyCamera = useAnyCamera();
  const videoPip = useVoice((s) => s.videoPip);
  const fullscreen = useStreamFullscreen((s) => s.on);
  // The stream on full screen ended (or I stopped watching / left): leave full screen.
  useEffect(() => {
    if (fullscreen && !current) mainFs().exit();
  }, [fullscreen, current]);

  let view: ReactNode = null;
  if (current)
    view =
      stage === 'pip' ? (
        <Pip stream={current} others={streams.length - 1} wsId={wsId} box={box} />
      ) : compare && compare.enlarged === null ? (
        <PairStage compare={compare} streams={streams} wsId={wsId} box={box} emptyFeed={emptyFeed} />
      ) : (
        <Stage stream={current} streams={streams} wsId={wsId} box={box} emptyFeed={emptyFeed} compare={compare} />
      );
  else if (anyCamera && stage !== 'pip') view = <CameraGrid box={box} wsId={wsId} emptyFeed={emptyFeed} top={<LiveChips streams={streams} wsId={wsId} />} />;
  else if (streams.length || anyCamera)
    view = (
      <>
        {streams.length || !videoPip ? <LiveBar streams={streams} wsId={wsId} cameras={anyCamera && !videoPip} /> : null}
        {anyCamera && videoPip ? <CameraPip box={box} wsId={wsId} /> : null}
      </>
    );

  return (
    <>
      <div ref={anchor} aria-hidden className="h-0 shrink-0" />
      {view}
      {current && fullscreen ? <FullscreenStage stream={current} wsId={wsId} /> : null}
    </>
  );
}
