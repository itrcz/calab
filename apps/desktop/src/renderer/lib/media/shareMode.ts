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
 * The size a scale is computed from is the capture's size BEFORE the frame rate changes. A new
 * `frameRate` restarts a tab capture in Chromium, and until the restarted capture settles
 * `getSettings()` names a size its frames do not have (measured, docs/02): a scale computed from
 * that put 1488×864 on the wire as «до 720p» (1.25 = 900 / 720 instead of 1.5).
 *
 * A switch is confirmed by reading the capture settings and the sender parameters back, never by
 * frames reaching viewers (a static screen sends none). A failed switch puts the previous
 * parameters back; when that fails too, the state says what is really set and offers a retry.
 * After that `check()` on the existing stats tick keeps every sender of the share on the mode.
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
  return evenLayerScale(width, height, Math.min(width, height) / raw + 1e-6, true) ?? raw;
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

const isThumb = (e: { rid?: string | null }, all: readonly unknown[]): boolean => all.length > 1 && e.rid === 'q';
const FPS_SLACK = 0.5;
const SCALE_SLACK = 0.001;
/** Failed checks in a row before the panel says so: one may be a write that raced livekit's own. */
const MAX_STRIKES = 2;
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

/** Firefox: livekit parks a layer dynacast switched off at 10 bit/s and restores it from its own copy. */
const isParked = (e: Encoding): boolean => e.active === false && e.maxBitrate === 10;

/** The encodings carry exactly the target (read back after `setParameters`). */
export function encodingsMatch(encodings: readonly Encoding[] | undefined, target: ModeTarget): boolean {
  if (!encodings?.length) return false;
  return encodings.every((e) => {
    if (isParked(e)) return true;
    if (isThumb(e, encodings)) return e.maxBitrate === target.thumb.maxBitrate && e.maxFramerate === target.thumb.maxFramerate;
    return e.maxBitrate === target.top.maxBitrate && e.maxFramerate === target.top.maxFramerate && Math.abs(scaleOf(e) - target.top.scale) < SCALE_SLACK;
  });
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
  /** Per sender, in the order of `ports.senders()`. */
  senders: EncodingSnapshot[][];
}

interface Size {
  width: number;
  height: number;
}

/** What the encoder says it sends per layer (outbound-rtp, `OutboundVideoLayer`). */
export interface SentLayer {
  rid: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  active: boolean | null;
}

/** The full layer's frame if it is really being encoded and is above the preset's box, else null. */
export function oversizedFrame(layers: readonly SentLayer[], preset: ConcreteScreenSharePreset): Size | null {
  const box = SCREEN_SHARE_PRESETS[preset];
  if (!(box.width > 0 && box.height > 0)) return null;
  // Rounding to the encoder's alignment is not an excess.
  const over = (v: number, max: number): boolean => v > max * 1.01 + 2;
  for (const l of layers) {
    if (isThumb(l, layers) || l.active === false || !l.fps || !l.width || !l.height) continue;
    if (over(l.width, box.width) || over(l.height, box.height)) return { width: l.width, height: l.height };
  }
  return null;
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
  /** Every RTCRtpSender of the share now, the primary first (a full reconnect makes new ones); none = not published. */
  senders(): ParamsSender[];
  /** livekit-client's sender mutex (`livekitSenderLock`), null if it is gone. */
  lock: SenderLock | null;
  ctx: ShareEncodingContext;
  /** The limits as of now (room, plan, the granted frame rate). */
  limits(): ShareLimits;
  /** Every state change of a live share; never called after `dispose()`. */
  onChange(state: ShareModeState): void;
  /** After a confirmed switch: livekit-client's own copy of the encodings follows (best effort). */
  onApplied?(target: ModeTarget): void;
  /** A switch failed or the encoder left the mode (for the log); `undone` = the previous parameters are back. */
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
  /** The capture size the scale was last computed for. */
  private fitSize: Size | null = null;
  /** The capture was reconfigured and no stats tick has passed since: its reported size may be transient. */
  private unsettled = false;
  /** A switch was attempted: from then on the bitrate and frame rate caps are ours to keep too. */
  private touched = false;
  private checking = false;
  private strikes = 0;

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

  /** «Повторить» while the share is not in a known mode: there is nothing good to undo to, a failure stays «diverged». */
  retry(): Promise<boolean> {
    const mode = this.lastTarget;
    return mode && this.st.error === 'diverged' ? this.switchTo(mode, false) : Promise.resolve(false);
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
   * From the 2 s stats tick: holds every sender of the share to the current mode. What may have
   * moved since the last tick — the shared window's size (the scale was computed for the old one:
   * the full layer would be above the preset's box or needlessly small), parameters rewritten by
   * livekit-client, a sender that appeared later. Writes only what differs, the encoder only; the
   * capture and `active` (dynacast) are not touched, and while all is well the state does not
   * change. When the encoder does not follow twice in a row — it refuses the parameters, or the
   * frames of `layers` stay above the preset — the state becomes `diverged` with what is really
   * sent and «Повторить». True = something was written.
   */
  async check(layers: readonly SentLayer[] = []): Promise<boolean> {
    const current = this.st.current;
    const idle = (): boolean => !this.disposed && !this.st.pending && this.st.error !== 'diverged' && this.st.current === current;
    if (this.checking || !idle() || !this.st.supported) return false;
    const size = this.captureSize();
    // No size reported (no frame yet): nothing to fit to.
    if (!(size.width > 0 && size.height > 0)) return false;
    const transient = this.unsettled && this.fitSize !== null && (size.width !== this.fitSize.width || size.height !== this.fitSize.height);
    this.unsettled = false;
    // Another size right after a switch: a resize or the restarting capture — the next tick tells.
    if (transient) return false;
    this.fitSize = size;
    const target = modeTarget(current, this.ports.ctx, size);
    const off = (encodings: readonly Encoding[]): boolean =>
      this.touched
        ? !encodingsMatch(encodings, target)
        : encodings.some((e) => !isThumb(e, encodings) && !isParked(e) && Math.abs(scaleOf(e) - target.top.scale) >= SCALE_SLACK);
    this.checking = true;
    let written = false;
    try {
      for (const sender of this.ports.senders()) {
        const now = encodingsOf(sender);
        if (!now.length || !off(now)) continue;
        const wrote = await this.writeSender(sender, (encodings) => {
          // A switch may have run while this waited for the lock: its parameters are the right ones.
          if (!idle() || !off(encodings)) return false;
          if (this.touched) writeTarget(encodings, target);
          else for (const e of encodings) if (!isThumb(e, encodings)) e.scaleResolutionDownBy = target.top.scale;
          return true;
        });
        if (!idle()) return written || wrote;
        written ||= wrote;
        if (wrote && off(encodingsOf(sender))) throw new Error('share mode: the sender did not keep the parameters');
      }
      if (written) {
        this.strikes = 0;
        this.ports.onApplied?.(target);
        return true;
      }
      // The parameters are right: the frames must be too. Frames of the second tick in a row were
      // encoded after the parameters settled (`fps` > 0 — a static screen sends none).
      const frame = this.touched ? oversizedFrame(layers, current.preset) : null;
      if (frame) this.strike(new Error(`share mode: the encoder sends ${frame.width}×${frame.height}`), frame);
      else this.strikes = 0;
    } catch (err) {
      if (idle()) this.strike(err, null);
    } finally {
      this.checking = false;
    }
    return written;
  }

  private strike(err: unknown, frame: Size | null): void {
    if (++this.strikes < MAX_STRIKES) return;
    this.strikes = 0;
    this.lastTarget = this.st.current;
    this.set({ error: 'diverged', actual: this.readActual(frame) });
    this.ports.onFailure?.(err, false);
  }

  private set(patch: Partial<ShareModeState>): void {
    this.st = { ...this.st, ...patch };
    this.ports.onChange(this.st);
  }

  private captureSize(): Size {
    const s = this.ports.track.getSettings();
    return { width: s.width ?? 0, height: s.height ?? 0 };
  }

  /** The capture size to compute a scale from: the last known one while the reported one may be transient. */
  private settledSize(): Size {
    return this.unsettled && this.fitSize ? this.fitSize : this.captureSize();
  }

  /** The one way to change the capture: whatever it reports next is not trusted until a stats tick. */
  private async constrain(c: MediaTrackConstraints): Promise<void> {
    this.unsettled = true;
    await this.ports.track.applyConstraints(c);
  }

  private captureFps(): number | null {
    const f = this.ports.track.getSettings().frameRate;
    return typeof f === 'number' && Number.isFinite(f) ? f : null;
  }

  private matches(mode: ShareMode): boolean {
    const senders = this.ports.senders();
    if (!senders.length) return false;
    const fps = this.captureFps();
    if (fps !== null && fps > mode.fps + FPS_SLACK) return false;
    const target = modeTarget(mode, this.ports.ctx, this.settledSize());
    return senders.every((s) => encodingsMatch(encodingsOf(s), target));
  }

  private snapshot(senders: ParamsSender[]): Snapshot {
    return {
      constraints: structuredClone(this.ports.track.getConstraints()),
      captureFps: this.captureFps(),
      senders: senders.map((s) => encodingsOf(s).map((e) => ({ rid: e.rid, maxBitrate: e.maxBitrate, maxFramerate: e.maxFramerate, scaleResolutionDownBy: e.scaleResolutionDownBy }))),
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
    this.touched = true;
    this.strikes = 0;
    // «Not in a known mode» stands until a switch is confirmed: a retry in flight clears nothing (CBF-338).
    this.set(this.st.error === 'diverged' ? { pending: mode } : { pending: mode, error: null, actual: null });
    let before: Snapshot | null = null;
    // A rejected applyConstraints leaves the capture as it was: nothing of it to put back then.
    let captureChanged = false;
    let ok = false;
    try {
      const senders = this.ports.senders();
      if (!senders.length) throw new Error('share mode: the stream has no sender');
      before = this.snapshot(senders);
      // Read before the capture is reconfigured: right after that the reported size may be transient.
      const size = this.settledSize();
      const known = size.width > 0 && size.height > 0;
      this.fitSize = known ? size : null;
      // 1) capture: the same constraints with the new frame rate.
      await this.constrain({ ...structuredClone(before.constraints), frameRate: { ideal: mode.fps, max: mode.fps } });
      captureChanged = true;
      if (!live()) return false;
      const fps = this.captureFps();
      if (fps !== null && fps > mode.fps + FPS_SLACK) throw new Error(`share mode: the capture stayed at ${fps} fps`);
      // Raising: a capture still at the lower cap would be a false «вернули».
      if (fps !== null && before.captureFps !== null && mode.fps > before.captureFps + FPS_SLACK && fps <= before.captureFps + FPS_SLACK) throw new Error(`share mode: the capture did not go above ${fps} fps`);
      // 2) encoder: bitrate and frame rate caps of both layers, the full layer's size.
      const target = modeTarget(mode, this.ports.ctx, known ? size : this.captureSize());
      for (const sender of senders) {
        await this.writeSender(sender, (encodings) => {
          writeTarget(encodings, target);
          return true;
        });
        if (!live()) return false;
      }
      // 3) confirmed by what the senders now say, not by frames (`check` follows those).
      if (!senders.every((s) => encodingsMatch(encodingsOf(s), target))) throw new Error('share mode: the sender did not take the parameters');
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
      if (captureChanged) await this.constrain(structuredClone(before.constraints));
      const fps = this.captureFps();
      if (fps !== null && before.captureFps !== null && Math.abs(fps - before.captureFps) > FPS_SLACK) ok = false;
    } catch {
      ok = false;
    }
    const senders = this.ports.senders();
    if (senders.length !== before.senders.length) return false;
    for (const [n, sender] of senders.entries()) {
      const was = before.senders[n] ?? [];
      const find = (e: Encoding, i: number): EncodingSnapshot | undefined => was.find((s) => s.rid === e.rid) ?? was[i];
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
      if (now.length !== was.length || !now.every((e, i) => sameSnapshot(e, find(e, i) as EncodingSnapshot))) ok = false;
    }
    return ok;
  }

  /** What is set now; of several senders — the one that sends the largest frame. `frame` — a measured one. */
  private readActual(frame: Size | null = null): ActualParams {
    let top: Encoding | undefined;
    let size = frame;
    try {
      for (const sender of this.ports.senders()) {
        const encodings = encodingsOf(sender);
        const e = encodings.find((x) => !isThumb(x, encodings));
        if (e && (!top || scaleOf(e) < scaleOf(top))) top = e;
      }
      const capture = this.settledSize();
      if (!size && top && capture.width > 0 && capture.height > 0) size = { width: Math.round(capture.width / scaleOf(top)), height: Math.round(capture.height / scaleOf(top)) };
    } catch {
      // unknown stays null
    }
    return { captureFps: this.captureFps(), maxFramerate: top?.maxFramerate ?? null, maxBitrate: top?.maxBitrate ?? null, frame: size };
  }
}
