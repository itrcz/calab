import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SoundHotkeyMod } from '../../shared/ipc';
import { prefs, usePrefs } from '../stores/prefs';
import { useSounds } from '../stores/sounds';
import { setVoice } from '../stores/voice';
import { installSoundHotkeys, onSoundHotkey } from './soundHotkeys';

const mocks = vi.hoisted(() => ({
  setHotkeys: vi.fn(() => Promise.resolve()),
  onHotkey: vi.fn(() => () => undefined),
  play: vi.fn(() => Promise.resolve()),
}));

vi.mock('../platform', () => ({ platform: { sounds: { setHotkeys: mocks.setHotkeys, onHotkey: mocks.onHotkey } } }));
vi.mock('../lib/api/endpoints', () => ({ api: { sounds: { play: mocks.play } } }));

describe('sound hotkeys (CBF-317)', () => {
  beforeEach(() => {
    mocks.setHotkeys.mockClear();
    mocks.play.mockClear();
    setVoice({ roomId: 'r1', workspaceId: 'w1', phase: 'connected' });
    usePrefs.getState().setPrefs({ soundboardHotkeys: {} });
    useSounds.getState().reset();
    useSounds.setState({ cooldown: null });
  });

  it('pushes the prefs to the platform, and again on every change', () => {
    installSoundHotkeys();
    expect(mocks.setHotkeys).toHaveBeenLastCalledWith([]);
    usePrefs.getState().setPrefs({ soundboardHotkeys: { 'builtin:quack': { kind: 'key', code: 88, mods: [], label: 'F12' } } });
    expect(mocks.setHotkeys).toHaveBeenLastCalledWith([{ soundId: 'builtin:quack', kind: 'key', code: 88, mods: [], label: 'F12' }]);
    usePrefs.getState().setPrefs({ soundboardHotkeys: { 'builtin:quack': { kind: 'dom', code: 'F4', mods: ['Shift'], label: '⇧F4' } } });
    expect(mocks.setHotkeys).toHaveBeenLastCalledWith([{ soundId: 'builtin:quack', kind: 'dom', code: 'F4', mods: ['Shift'], label: '⇧F4' }]);
    expect(mocks.onHotkey).toHaveBeenCalled();
  });

  it('a fired key presses the sound: the same POST, one per cooldown window', async () => {
    onSoundHotkey('builtin:quack');
    onSoundHotkey('builtin:quack'); // the 2 s cooldown swallows the repeat
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.play).toHaveBeenCalledTimes(1);
    expect(mocks.play).toHaveBeenCalledWith('r1', 'builtin:quack');
  });

  it('ignores a fired key outside a voice room or while a field of the focused window is', async () => {
    setVoice({ roomId: null, workspaceId: null, phase: 'idle' });
    onSoundHotkey('builtin:quack');
    setVoice({ roomId: 'r1', workspaceId: 'w1', phase: 'connected' });
    vi.stubGlobal('document', { activeElement: { tagName: 'INPUT' }, hasFocus: () => true });
    onSoundHotkey('builtin:quack');
    vi.stubGlobal('document', { activeElement: { tagName: 'SPAN', isContentEditable: true }, hasFocus: () => true });
    onSoundHotkey('builtin:quack');
    vi.stubGlobal('document', { activeElement: { tagName: 'BUTTON' }, hasFocus: () => true });
    onSoundHotkey('builtin:quack');
    useSounds.setState({ cooldown: null }); // the 2 s press cooldown would swallow the next one
    // Our window in the background (the desktop's global key): activeElement still holds the
    // field focused before the blur, but the key was pressed for another app — it plays.
    vi.stubGlobal('document', { activeElement: { tagName: 'INPUT' }, hasFocus: () => false });
    onSoundHotkey('builtin:quack');
    vi.unstubAllGlobals();
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.play).toHaveBeenCalledTimes(2); // the focused-button press and the background-window one
  });

  it('prunes the hotkeys of sounds that no longer exist once the library has loaded', () => {
    installSoundHotkeys();
    usePrefs.getState().setPrefs({
      soundboardHotkeys: { 'builtin:gone': { kind: 'key', code: 88, mods: ['Shift'], label: '⇧K' }, 'builtin:quack': { kind: 'key', code: 90, mods: [], label: 'F12' } },
    });
    useSounds.getState().setWorkspace('w1', []);
    expect(prefs().soundboardHotkeys).toEqual({ 'builtin:quack': { kind: 'key', code: 90, mods: [], label: 'F12' } });
    // Nothing pruned before any workspace loaded: a workspace sound must not look dead.
    const ws: Record<string, { kind: 'key'; code: number; mods: SoundHotkeyMod[]; label: string }> = { ws1: { kind: 'key', code: 91, mods: ['Ctrl'], label: '⌃N' } };
    usePrefs.getState().setPrefs({ soundboardHotkeys: ws });
    useSounds.getState().reset();
    expect(prefs().soundboardHotkeys).toEqual(ws);
    // …but once a library is there, a sound no list knows is gone.
    useSounds.getState().setWorkspace('w1', []);
    expect(prefs().soundboardHotkeys).toEqual({});
  });
});
