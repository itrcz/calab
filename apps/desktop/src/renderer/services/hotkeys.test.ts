import { describe, expect, it, vi } from 'vitest';

vi.mock('./voice', () => ({ voice: {} }));
vi.mock('../stores/ui', () => ({ useUi: { getState: () => ({}) } }));
vi.mock('./navHistory', () => ({ goBack: () => undefined, goForward: () => undefined }));

const { beginHotkeyCapture, hotkeyCaptureActive, shortcutLetter, windowShortcutWins } = await import('./hotkeys');
const { useVoice } = await import('../stores/voice');

describe('shortcutLetter (review M8)', () => {
  it('uses the Latin letter when the layout gives one', () => {
    expect(shortcutLetter({ key: 'k', code: 'KeyK' })).toBe('k');
    expect(shortcutLetter({ key: 'M', code: 'KeyM' })).toBe('m'); // Shift
  });
  it('falls back to the physical key on non-Latin layouts (Russian)', () => {
    expect(shortcutLetter({ key: 'л', code: 'KeyK' })).toBe('k');
    expect(shortcutLetter({ key: 'Ь', code: 'KeyM' })).toBe('m');
    expect(shortcutLetter({ key: 'в', code: 'KeyD' })).toBe('d');
  });
  it('ignores non-letter keys', () => {
    expect(shortcutLetter({ key: '[', code: 'BracketLeft' })).toBe('');
    expect(shortcutLetter({ key: 'Enter', code: 'Enter' })).toBe('');
  });
});

describe('hotkey capture (review pass 3 L)', () => {
  it("one owner's cleanup does not end another's capture; ending twice is harmless", () => {
    expect(hotkeyCaptureActive()).toBe(false);
    const endA = beginHotkeyCapture();
    const endB = beginHotkeyCapture();
    endA();
    expect(hotkeyCaptureActive()).toBe(true);
    endA();
    expect(hotkeyCaptureActive()).toBe(true);
    endB();
    expect(hotkeyCaptureActive()).toBe(false);
  });
});

describe('windowShortcutWins (CBF-177: ⌘⇧M is «code» and «mute»)', () => {
  const key = (code: string, shiftKey = true): KeyboardEvent =>
    ({ code, key: code.slice(3).toLowerCase(), metaKey: true, ctrlKey: true, shiftKey, altKey: false }) as KeyboardEvent;
  it('mute stays mute without a selection and in a call; formats only over a selection outside a call', () => {
    expect(windowShortcutWins(key('KeyM'), false)).toBe(true);
    expect(windowShortcutWins(key('KeyM'), true)).toBe(false);
    useVoice.setState({ roomId: 'r1' });
    expect(windowShortcutWins(key('KeyM'), true)).toBe(true);
    useVoice.setState({ roomId: null });
  });
  it('keys no window shortcut uses always format', () => {
    expect(windowShortcutWins(key('KeyB', false), false)).toBe(false);
    expect(windowShortcutWins(key('KeyX'), false)).toBe(false);
  });
});
