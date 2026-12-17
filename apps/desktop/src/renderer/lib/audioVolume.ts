/** Chat audio player volume (CBF-320): pure rules; the level lives in prefs, the element applies it. */

export const clampVolume = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1);

/** A stored value that is not a number is the default, 100 %. */
export const normalizeVolume = (v: unknown): number => (typeof v === 'number' ? clampVolume(v) : 1);

/** What goes to `element.volume`. */
export const effectiveVolume = (volume: number, muted: boolean): number => (muted ? 0 : clampVolume(volume));

export interface VolumeState {
  audioVolume: number;
  audioMuted: boolean;
}

/** The slider's value: 0 while muted. */
export const shownVolume = (s: VolumeState): number => (s.audioMuted ? 0 : clampVolume(s.audioVolume));

/** The speaker icon: mute, or unmute to the level before (100 % if that was 0). */
export function toggleMute(s: VolumeState): VolumeState {
  if (s.audioMuted || s.audioVolume <= 0) return { audioMuted: false, audioVolume: s.audioVolume > 0 ? clampVolume(s.audioVolume) : 1 };
  return { audioMuted: true, audioVolume: s.audioVolume };
}

/** The slider: dragging to 0 mutes but keeps the previous level for the speaker icon. */
export function setLevel(s: VolumeState, v: number): VolumeState {
  const level = clampVolume(v);
  if (level <= 0) return { audioMuted: true, audioVolume: s.audioVolume > 0 ? s.audioVolume : 1 };
  return { audioMuted: false, audioVolume: level };
}
