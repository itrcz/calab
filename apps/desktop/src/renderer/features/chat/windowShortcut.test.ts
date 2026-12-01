import { describe, expect, it } from 'vitest';
import { useVoice } from '../../stores/voice';
import { windowShortcutWins } from './windowShortcut';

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
