import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { applySoundHotkeys, clearSoundHotkeys, onSoundKey, resetSoundKeys, soundHotkeysActive } from './soundHotkeys';
import { IPC } from '../shared/ipc';

/** A stand-in WebContents: `send` records the pushes. */
function owner(destroyed = false): { wc: WebContents; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  return { send, wc: { send, isDestroyed: () => destroyed } as unknown as WebContents };
}

const entries = (...codes: Array<[number, string]>): Array<{ soundId: string; kind: 'key'; code: number; label: string }> =>
  codes.map(([code, soundId]) => ({ soundId, kind: 'key' as const, code, label: `K${code}` }));

describe('main/soundHotkeys (CBF-317)', () => {
  it('fires the sound once per press: autorepeat and the key-up do not fire', () => {
    const { wc, send } = owner();
    applySoundHotkeys(wc, entries([88, 'builtin:quack']));
    onSoundKey(88, true);
    onSoundKey(88, true); // autorepeat while held
    onSoundKey(88, false);
    onSoundKey(88, false); // a stray second key-up
    onSoundKey(88, true); // the next real press fires again
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(IPC.soundHotkeyEvent, { soundId: 'builtin:quack' });
  });

  it('keys with no binding are ignored; reset un-sticks a lost key-up', () => {
    const { wc, send } = owner();
    applySoundHotkeys(wc, entries([88, 'builtin:quack']));
    onSoundKey(90, true);
    expect(send).not.toHaveBeenCalled();
    onSoundKey(88, true);
    resetSoundKeys(); // sleep / wake: the key-up was lost
    onSoundKey(88, true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('an empty list detaches the owner; a cleared module sends nothing', () => {
    const { wc, send } = owner();
    applySoundHotkeys(wc, entries([88, 'builtin:quack']));
    applySoundHotkeys(wc, []);
    onSoundKey(88, true);
    expect(send).not.toHaveBeenCalled();
    expect(soundHotkeysActive()).toBe(false); // main/ptt.ts stops the shared hook then
    applySoundHotkeys(wc, entries([88, 'builtin:quack']));
    expect(soundHotkeysActive()).toBe(true);
    clearSoundHotkeys();
    onSoundKey(88, true);
    expect(send).not.toHaveBeenCalled();
    expect(soundHotkeysActive()).toBe(false);
  });

  it('a destroyed owner is dropped, not crashed on', () => {
    const alive = owner();
    const dead = owner(true);
    applySoundHotkeys(alive.wc, entries([88, 'builtin:quack']));
    applySoundHotkeys(dead.wc, entries([88, 'builtin:quack']));
    onSoundKey(88, true);
    expect(alive.send).toHaveBeenCalledTimes(1);
    expect(dead.send).not.toHaveBeenCalled();
  });
});
