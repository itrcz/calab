/**
 * Switching a running screen share between its mode and «Экономия» in place (CBF-338, docs/02
 * «Смена режима на ходу»): the same captured source, the same LiveKit publication (track sid) —
 * nothing is unpublished or captured again, so viewers keep watching and get no notifications.
 *
 * What changes, and only that:
 * - the capture's frame rate — `MediaStreamTrack.applyConstraints` with the track's own
 *   constraints and a new `frameRate` (the size constraints stay as they are: a new size on a
 *   window capture makes ScreenCaptureKit refit the content, docs/02 «Чётные слои»);
 * - each simulcast layer's `maxBitrate` / `maxFramerate` and the full layer's
 *   `scaleResolutionDownBy` (a preset smaller than the capture is reached by the encoder) —
 *   `RTCRtpSender.setParameters` under livekit-client's sender lock, like `setThumbScale`:
 *   livekit-client 2.23 has no public call for a published track's bitrate or frame rate.
 *   `active` (dynacast), `scalabilityMode`, the thumb's scale and the codec are not touched.
 *
 * The numbers come from `screenPublishOptions` — the function a share is published with — so a
 * mode set here equals the same preset chosen in the picker.
 *
 * A switch is confirmed by reading the capture settings and the sender parameters back, never by
 * frames reaching viewers (a static screen sends none). A failed switch puts the previous
 * parameters back; when that fails too, the state says what is really set and offers a retry.
 * Pure of LiveKit and stores (ports), unit-tested with a fake track and sender.
 */

import { SCREEN_SHARE_PRESETS, type ConcreteScreenSharePreset, type ScreenShareContentHint } from '@calaba/protocol';
import { evenLayerScale, type H264Layout } from './h264';
import { screenPublishOptions, type ParamsSender, type ScreenCodec, type SenderLock } from './screenShare';
import { economyOption, restoreOption, type ActualParams, type ShareLimits, type ShareMode, type ShareModeState } from './shareModeState';

export * from './shareModeState';

// ---------------------------------------------------------------- target parameters

/** What a share was published with and keeps for its whole life. */
export interface ShareEncodingContext {
  codec: ScreenCodec;
  hint: ScreenShareContentHint;
  /** H.264: the even-layer layout of the capture (`alignCaptureForH264`), else null. */
  layout: H264Layout | null;
}

export interface ModeTarget {
  mode: ShareMode;
  /** The full layer. `scale` — its `scaleResolutionDownBy` against the capture (1 = as captured). */
  top: { maxBitrate: number; maxFramerate: number; scale: number };
  /** The thumb layer (rid `q`); its scale is not ours to set. */
  thumb: { maxBitrate: number; maxFramerate: number };
}

/**
 * The downscale that brings a `width × height` capture inside the preset's box (1 when it already
 * fits or the preset is the native size). H.264: a scale that keeps both sides even
 * (`evenLayerScale`) — an odd layer leaves the hardware encoder (docs/02 «Чётные слои»).
 */
export function topLayerScale(codec: ScreenCodec, preset: ConcreteScreenSharePreset, width: number, height: number): number {
  const p = SCREEN_SHARE_PRESETS[preset];
  if (!(p.width > 0 && p.height > 0 && width > 0 && height > 0)) return 1;
  const raw = Math.max(width / p.width, height / p.height);
  if (raw <= 1.001) return 1;
  if (codec !== 'h264') return raw;
  return evenLayerScale(width, height, Math.round(Math.min(width, height) / raw)) ?? raw;
}

/** The sender parameters of `mode`: `screenPublishOptions` of that preset, as at the start of a share. */
export function modeTarget(mode: ShareMode, ctx: ShareEncodingContext, capture: { width: number; height: number }): ModeTarget {
  const o = screenPublishOptions(ctx.codec, mode.preset, ctx.hint, mode.fps, ctx.layout);
  const top = o.screenShareEncoding;
  const thumb = o.screenShareSimulcastLayers?.[0]?.encoding;
  if (!top || !thumb) throw new Error('share mode: no encodings for the preset');
  return {
    mode,
    top: { maxBitrate: top.maxBitrate, maxFramerate: top.maxFramerate ?? mode.fps, scale: topLayerScale(ctx.codec, mode.preset, capture.width, capture.height) },
    thumb: { maxBitrate: thumb.maxBitrate, maxFramerate: thumb.maxFramerate ?? mode.fps },
  };
}

// ---------------------------------------------------------------- applying

/** What the controller needs of the captured `MediaStreamTrack` (a fake one in tests). */
export type CaptureTrack = Pick<MediaStreamTrack, 'applyConstraints' | 'getConstraints' | 'getSettings'>;

type Encoding = RTCRtpEncodingParameters;

const isThumb = (e: Encoding, all: readonly Encoding[]): boolean => all.length > 1 && e.rid === 'q';
const FPS_SLACK = 0.5;
const SCALE_SLACK = 0.001;
const scaleOf = (e: Encoding): number => e.scaleResolutionDownBy ?? 1;

/** Writes the target onto the encodings in place; `active`, `rid`, the thumb's scale stay. */
export function writeTarget(encodings: Encoding[], target: ModeTarget): void {
  for (const e of encodings) {
    if (isThumb(e, encodings)) {
      e.maxBitrate = target.thumb.maxBitrate;
      e.maxFramerate = target.thumb.maxFramerate;
    } else {
      e.maxBitrate = target.top.maxBitrate;
      e.maxFramerate = target.top.maxFramerate;
      e.scaleResolutionDownBy = target.top.scale;
    }
  }
}

/** The encodings carry exactly the target (read back after `setParameters`). */
export function encodingsMatch(encodings: readonly Encoding[] | undefined, target: ModeTarget): boolean {
  if (!encodings?.length) return false;
  return encodings.every((e) =>
    isThumb(e, encodings)
      ? e.maxBitrate === target.thumb.maxBitrate && e.maxFramerate === target.thumb.maxFramerate
      : e.maxBitrate === target.top.maxBitrate && e.maxFramerate === target.top.maxFramerate && Math.abs(scaleOf(e) - target.top.scale) < SCALE_SLACK,
  );
}

interface EncodingSnapshot {
  rid: string | undefined;
  maxBitrate: number | undefined;
  maxFramerate: number | undefined;
  scaleResolutionDownBy: number | undefined;
}

interface Snapshot {
  constraints: MediaTrackConstraints;
  captureFps: number | null;
  encodings: EncodingSnapshot[];
}

function put(e: Encoding, key: 'maxBitrate' | 'maxFramerate' | 'scaleResolutionDownBy', value: number | undefined): void {
  if (value === undefined) delete e[key];
  else e[key] = value;
}

/** The sender's encodings now; a sender that was never negotiated may report none at all. */
const encodingsOf = (sender: ParamsSender): Encoding[] => (sender.getParameters() as Partial<RTCRtpSendParameters>).encodings ?? [];

const sameSnapshot = (e: Encoding, s: EncodingSnapshot): boolean =>
  e.maxBitrate === s.maxBitrate && e.maxFramerate === s.maxFramerate && Math.abs(scaleOf(e) - (s.scaleResolutionDownBy ?? 1)) < SCALE_SLACK;

export interface ShareModePorts {
  track: CaptureTrack;
  /** The share's current RTCRtpSender (a full reconnect makes a new one), null = not published. */
  sender(): ParamsSender | null;
  /** livekit-client's sender mutex (`livekitSenderLock`), null if it is gone. */
  lock: SenderLock | null;
  ctx: ShareEncodingContext;
  /** The limits as of now (room, plan, the granted frame rate). */
  limits(): ShareLimits;
  /** Every state change of a live share; never called after `dispose()`. */
  onChange(state: ShareModeState): void;
  /** After a confirmed switch: livekit-client's own copy of the encodings follows (best effort). */
  onApplied?(target: ModeTarget): void;
  /** A switch of a live share failed (for the log); `undone` = the previous parameters are back. */
  onFailure?(err: unknown, undone: boolean): void;
}

/**
 * The mode state machine of one share. One per share: a new share (another window, a restart)
 * gets a new controller and the old one is disposed, so a late result of the old share's
 * operation can change nothing — every step after an `await` checks the operation id.
 */
export class ShareModeController {
  private st: ShareModeState;
  /** Bumped by every operation and by `dispose()`: a step that sees another id stops silently. */
  private opId = 0;
  private disposed = false;
  private lastTarget: ShareMode | null = null;
  private resyncQueued = false;

  constructor(
    private readonly ports: ShareModePorts,
    original: ShareMode,
  ) {
    const t = ports.track as Partial<CaptureTrack>;
    const supported = typeof t.applyConstraints === 'function' && typeof t.getConstraints === 'function' && typeof t.getSettings === 'function';
    this.st = { original, current: original, pending: null, error: null, actual: null, supported };
  }

  get state(): ShareModeState {
    return this.st;
  }

  /** The share is over (stopped, another source, left the room): in-flight results are dropped. */
  dispose(): void {
    this.disposed = true;
    this.opId++;
  }

  /** «Включить экономию». False = not started (already there, a switch is running, unsupported). */
  economy(): Promise<boolean> {
    const mode = economyOption(this.st, this.ports.limits());
    return mode ? this.switchTo(mode) : Promise.resolve(false);
  }

  /** «Вернуть …»: the starting mode, or the best the limits allow now. */
  restore(): Promise<boolean> {
    const opt = restoreOption(this.st, this.ports.limits());
    return opt.kind === 'restore' ? this.switchTo(opt.mode) : Promise.resolve(false);
  }

  /** «Повторить» after a switch that could not be undone. */
  retry(): Promise<boolean> {
    const mode = this.lastTarget;
    return mode && this.st.error === 'diverged' ? this.switchTo(mode) : Promise.resolve(false);
  }

  /**
   * After a reconnect that republished the track (a new sender with the encodings of the start):
   * compares the live capture and sender with the current mode and applies it again when they
   * differ. Nothing to undo to here — a failure shows what is set and offers the retry.
   */
  resync(): Promise<boolean> {
    if (this.disposed || !this.st.supported) return Promise.resolve(false);
    if (this.st.pending) {
      this.resyncQueued = true;
      return Promise.resolve(false);
    }
    if (this.matches(this.st.current)) return Promise.resolve(false);
    return this.switchTo(this.st.current, false);
  }

  /**
   * The capture changed size while the share runs (the shared window was resized): the full
   * layer's scale was computed for the old size, so the layer may now be above the preset's box
   * or needlessly small (a 1080p window in «Экономия» shrunk to 720p would go out at 480p). Sets
   * the scale the current mode needs at the size of now — the encoder only, the capture is not
   * touched, `active` (dynacast) stays. Quiet: no state change; the caller retries a failure at
   * the next size change. True = the scale was written.
   */
  async refit(): Promise<boolean> {
    const current = this.st.current;
    const idle = (): boolean => !this.disposed && !this.st.pending && !this.st.error && this.st.current === current;
    if (!idle() || !this.st.supported) return false;
    const sender = this.ports.sender();
    if (!sender) return false;
    const size = this.captureSize();
    // No size reported (no frame yet): nothing to fit to.
    if (!(size.width > 0 && size.height > 0)) return false;
    const target = modeTarget(current, this.ports.ctx, size);
    const off = (encodings: readonly Encoding[]): Encoding | undefined =>
      encodings.find((e) => !isThumb(e, encodings) && Math.abs(scaleOf(e) - target.top.scale) >= SCALE_SLACK);
    if (!off(encodingsOf(sender))) return false;
    const written = await this.writeSender(sender, (encodings) => {
      // A switch may have run while this waited for the lock: its scale is the right one.
      const e = idle() ? off(encodings) : undefined;
      if (!e) return false;
      e.scaleResolutionDownBy = target.top.scale;
      return true;
    });
    if (written && idle()) this.ports.onApplied?.(target);
    return written;
  }

  private set(patch: Partial<ShareModeState>): void {
    this.st = { ...this.st, ...patch };
    this.ports.onChange(this.st);
  }

  private captureSize(): { width: number; height: number } {
    const s = this.ports.track.getSettings();
    return { width: s.width ?? 0, height: s.height ?? 0 };
  }

  private captureFps(): number | null {
    const f = this.ports.track.getSettings().frameRate;
    return typeof f === 'number' && Number.isFinite(f) ? f : null;
  }

  private matches(mode: ShareMode): boolean {
    const sender = this.ports.sender();
    if (!sender) return false;
    const fps = this.captureFps();
    if (fps !== null && fps > mode.fps + FPS_SLACK) return false;
    return encodingsMatch(sender.getParameters().encodings, modeTarget(mode, this.ports.ctx, this.captureSize()));
  }

  private snapshot(sender: ParamsSender): Snapshot {
    return {
      constraints: structuredClone(this.ports.track.getConstraints()),
      captureFps: this.captureFps(),
      encodings: encodingsOf(sender).map((e) => ({ rid: e.rid, maxBitrate: e.maxBitrate, maxFramerate: e.maxFramerate, scaleResolutionDownBy: e.scaleResolutionDownBy })),
    };
  }

  /** Read-modify-write of the sender under livekit's lock (never across dynacast's own, `setThumbScale`). True = written. */
  private async writeSender(sender: ParamsSender, edit: (encodings: Encoding[]) => boolean): Promise<boolean> {
    const unlock = this.ports.lock ? await this.ports.lock.lock() : null;
    try {
      const params = sender.getParameters();
      const encodings = (params as Partial<RTCRtpSendParameters>).encodings;
      if (!encodings?.length) throw new Error('share mode: the sender has no encodings');
      if (!edit(encodings)) return false;
      await sender.setParameters(params);
      return true;
    } finally {
      unlock?.();
    }
  }

  private async switchTo(mode: ShareMode, undoOnFailure = true): Promise<boolean> {
    // A second press while one switch runs starts nothing.
    if (this.disposed || this.st.pending || !this.st.supported) return false;
    const op = ++this.opId;
    const live = (): boolean => !this.disposed && this.opId === op;
    this.lastTarget = mode;
    this.set({ pending: mode, error: null, actual: null });
    let before: Snapshot | null = null;
    // A rejected applyConstraints leaves the capture as it was: nothing of it to put back then.
    let captureChanged = false;
    let ok = false;
    try {
      const sender = this.ports.sender();
      if (!sender) throw new Error('share mode: the stream has no sender');
      before = this.snapshot(sender);
      // 1) capture: the same constraints with the new frame rate.
      await this.ports.track.applyConstraints({ ...structuredClone(before.constraints), frameRate: { ideal: mode.fps, max: mode.fps } });
      captureChanged = true;
      if (!live()) return false;
      const fps = this.captureFps();
      if (fps !== null && fps > mode.fps + FPS_SLACK) throw new Error(`share mode: the capture stayed at ${fps} fps`);
      // Raising: a capture still at the lower cap would be a false «вернули».
      if (fps !== null && before.captureFps !== null && mode.fps > before.captureFps + FPS_SLACK && fps <= before.captureFps + FPS_SLACK) throw new Error(`share mode: the capture did not go above ${fps} fps`);
      // 2) encoder: bitrate and frame rate caps of both layers, the full layer's size.
      const target = modeTarget(mode, this.ports.ctx, this.captureSize());
      await this.writeSender(sender, (encodings) => {
        writeTarget(encodings, target);
        return true;
      });
      if (!live()) return false;
      // 3) confirmed by what the sender now says, not by frames.
      if (!encodingsMatch(sender.getParameters().encodings, target)) throw new Error('share mode: the sender did not take the parameters');
      this.ports.onApplied?.(target);
      this.set({ current: mode, pending: null, error: null, actual: null });
      ok = true;
    } catch (err) {
      if (!live()) return false;
      const undone = undoOnFailure && before ? await this.undo(before, captureChanged).catch(() => false) : false;
      if (!live()) return false;
      this.set(undone ? { pending: null, error: 'failed', actual: null } : { pending: null, error: 'diverged', actual: this.readActual() });
      this.ports.onFailure?.(err, undone);
    }
    if (live() && this.resyncQueued) {
      this.resyncQueued = false;
      void this.resync();
    }
    return ok;
  }

  /** Puts the snapshot back; true only when the capture and the sender read back as before. */
  private async undo(before: Snapshot, captureChanged: boolean): Promise<boolean> {
    let ok = true;
    try {
      if (captureChanged) await this.ports.track.applyConstraints(structuredClone(before.constraints));
      const fps = this.captureFps();
      if (fps !== null && before.captureFps !== null && Math.abs(fps - before.captureFps) > FPS_SLACK) ok = false;
    } catch {
      ok = false;
    }
    const sender = this.ports.sender();
    if (!sender) return false;
    const find = (e: Encoding, i: number): EncodingSnapshot | undefined => before.encodings.find((s) => s.rid === e.rid) ?? before.encodings[i];
    try {
      await this.writeSender(sender, (encodings) => {
        let changed = false;
        encodings.forEach((e, i) => {
          const s = find(e, i);
          if (!s || sameSnapshot(e, s)) return;
          put(e, 'maxBitrate', s.maxBitrate);
          put(e, 'maxFramerate', s.maxFramerate);
          put(e, 'scaleResolutionDownBy', s.scaleResolutionDownBy);
          changed = true;
        });
        return changed;
      });
    } catch {
      ok = false;
    }
    const now = encodingsOf(sender);
    if (now.length !== before.encodings.length || !now.every((e, i) => sameSnapshot(e, find(e, i) as EncodingSnapshot))) ok = false;
    return ok;
  }

  private readActual(): ActualParams {
    let top: Encoding | undefined;
    try {
      const encodings = this.ports.sender()?.getParameters().encodings ?? [];
      top = encodings.find((e) => !isThumb(e, encodings));
    } catch {
      // unknown stays null
    }
    return { captureFps: this.captureFps(), maxFramerate: top?.maxFramerate ?? null, maxBitrate: top?.maxBitrate ?? null };
  }
}
