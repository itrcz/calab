import { beforeEach, describe, expect, it } from 'vitest';
import { usePrefs } from '../stores/prefs';
import { clampVolume, effectiveVolume, normalizeVolume, setLevel, shownVolume, toggleMute } from './audioVolume';

describe('audio volume rules', () => {
  it('clamps to 0..1 and defaults to 100 %', () => {
    expect(clampVolume(2)).toBe(1);
    expect(clampVolume(-1)).toBe(0);
    expect(normalizeVolume(undefined)).toBe(1);
    expect(normalizeVolume('x')).toBe(1);
    expect(normalizeVolume(0.4)).toBe(0.4);
    expect(normalizeVolume(Number.NaN)).toBe(1);
  });
  it('mute keeps the level and unmute restores it', () => {
    const muted = toggleMute({ audioVolume: 0.4, audioMuted: false });
    expect(muted).toEqual({ audioVolume: 0.4, audioMuted: true });
    expect(effectiveVolume(muted.audioVolume, muted.audioMuted)).toBe(0);
    expect(toggleMute(muted)).toEqual({ audioVolume: 0.4, audioMuted: false });
  });
  it('the slider at 0 mutes but remembers the previous level', () => {
    const s = setLevel({ audioVolume: 0.6, audioMuted: false }, 0);
    expect(s).toEqual({ audioVolume: 0.6, audioMuted: true });
    expect(shownVolume(s)).toBe(0);
    expect(toggleMute(s)).toEqual({ audioVolume: 0.6, audioMuted: false });
    expect(setLevel(s, 0.3)).toEqual({ audioVolume: 0.3, audioMuted: false });
  });
  it('a stored level of 0 unmutes to 100 %', () => {
    expect(toggleMute({ audioVolume: 0, audioMuted: false })).toEqual({ audioVolume: 1, audioMuted: false });
  });
});

describe('audio volume in prefs', () => {
  beforeEach(() => usePrefs.setState({ audioVolume: 1, audioMuted: false }));
  it('is one persisted value shared by every subscriber', () => {
    expect(usePrefs.getState().audioVolume).toBe(1);
    const seen: number[] = [];
    const un = usePrefs.subscribe((s) => seen.push(shownVolume(s)));
    usePrefs.getState().setPrefs(setLevel(usePrefs.getState(), 0.25));
    usePrefs.getState().setPrefs(toggleMute(usePrefs.getState()));
    usePrefs.getState().setPrefs(toggleMute(usePrefs.getState()));
    un();
    expect(seen).toEqual([0.25, 0, 0.25]);
  });
});
