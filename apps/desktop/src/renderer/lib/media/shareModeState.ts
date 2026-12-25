/**
 * The mode of a running screen share (CBF-338, docs/02 «Смена режима на ходу»): its state and
 * what may be done from it under the room's and the plan's limits. Types and pure rules only —
 * the panel and the store read these; the switching itself is lib/media/shareMode.ts.
 */

import { SCREEN_SHARE_PRESETS, ScreenSharePreset, type ConcreteScreenSharePreset } from '@calaba/protocol';
import { allowedStreamPreset, capFps } from '../plan';

/** A preset and the frame rate it runs at here (the preset's own, capped by the grant and the plan). */
export interface ShareMode {
  preset: ConcreteScreenSharePreset;
  fps: number;
}

/** What bounds a mode right now. In every field 0 / UNSPECIFIED / undefined = no limit. */
export interface ShareLimits {
  /** The room's maximum (`Room.media.max_stream_preset`, the picker's default when unset). */
  roomMax: ScreenSharePreset;
  /** The plan's `stream_max_preset`. */
  planMax: ScreenSharePreset | undefined;
  /** The lowest of the frame rate granted at the start and the plan's `stream_max_fps`. */
  fpsMax: number | undefined;
}

/** The stricter of two frame rate caps (0 / undefined = none). */
export function minFps(a: number | undefined, b: number | undefined): number | undefined {
  if (!a) return b || undefined;
  if (!b) return a;
  return Math.min(a, b);
}

/**
 * The limits from the room's `max_stream_preset` (unset = 1080p, as in the stream picker), the
 * plan's `stream_max_preset` and a frame rate cap.
 */
export function shareLimits(roomMax: ScreenSharePreset | undefined, planMax: ScreenSharePreset | undefined, fpsMax: number | undefined): ShareLimits {
  return { roomMax: roomMax || ScreenSharePreset.H1080, planMax, fpsMax: fpsMax || undefined };
}

/** `wanted` lowered to what the limits allow — the picker's own rule (`allowedStreamPreset`, `capFps`). */
export function modeWithin(wanted: ConcreteScreenSharePreset, limits: ShareLimits): ShareMode {
  const preset = allowedStreamPreset(wanted, limits.roomMax, limits.planMax);
  return { preset, fps: capFps(SCREEN_SHARE_PRESETS[preset].fps, limits.fpsMax) };
}

export const sameMode = (a: ShareMode, b: ShareMode): boolean => a.preset === b.preset && a.fps === b.fps;

const above = (a: ShareMode, b: ShareMode): boolean => a.preset > b.preset || (a.preset === b.preset && a.fps > b.fps);

/** What is really set after a switch that could not be undone: the parameters read back. */
export interface ActualParams {
  /** The capture's frame rate cap (`getSettings().frameRate`), null = not reported. */
  captureFps: number | null;
  /** The full layer's `maxFramerate` and `maxBitrate` (bit/s), null = not set. */
  maxFramerate: number | null;
  maxBitrate: number | null;
  /** The full layer's frame: as the encoder reports it, else the capture over the scale that is set. */
  frame: { width: number; height: number } | null;
}

/**
 * `failed` — the switch did not happen, the previous parameters are back (read back).
 * `diverged` — they are not: `actual` holds what is set, a retry tries the switch again. It stays
 * while the retry runs (`pending`) and goes only when a mode is confirmed.
 */
export type ShareModeError = 'failed' | 'diverged';

export interface ShareModeState {
  /** The mode the share started with; never changes during the share. */
  original: ShareMode;
  /** The last confirmed mode. */
  current: ShareMode;
  /** The mode being applied; while set, no other switch starts. */
  pending: ShareMode | null;
  error: ShareModeError | null;
  actual: ActualParams | null;
  /** False = this client cannot change a running capture / sender: no actions, an explanation. */
  supported: boolean;
}

/** The action that lowers the share for everyone, null when it is already «Экономия». */
export function economyOption(state: ShareModeState, limits: ShareLimits): ShareMode | null {
  if (state.current.preset === ScreenSharePreset.ECONOMY) return null;
  return modeWithin(ScreenSharePreset.ECONOMY, limits);
}

/**
 * The way back to the mode the share started with:
 * - `none` — the share is in it (started in «Экономия» included: there is no earlier mode to invent);
 * - `restore` — back to it, or (`limited`) to the best the limits allow now;
 * - `blocked` — the limits allow nothing above the current mode.
 */
export type RestoreOption = { kind: 'none' } | { kind: 'restore'; mode: ShareMode; limited: boolean } | { kind: 'blocked' };

export function restoreOption(state: ShareModeState, limits: ShareLimits): RestoreOption {
  if (sameMode(state.current, state.original)) return { kind: 'none' };
  const allowed = modeWithin(state.original.preset, limits);
  // Never above what the share started with (its grant).
  const mode: ShareMode = allowed.preset === state.original.preset ? { preset: allowed.preset, fps: Math.min(allowed.fps, state.original.fps) } : allowed;
  if (sameMode(mode, state.original)) return { kind: 'restore', mode, limited: false };
  return above(mode, state.current) ? { kind: 'restore', mode, limited: true } : { kind: 'blocked' };
}
