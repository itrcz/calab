// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyMention } from '../../lib/mentions';
import { useMentionPicker, type MentionPicker } from './ComposerField';
import type { MentionOption } from './MentionPopover';

vi.mock('../../platform', () => ({
  platform: { kind: 'electron', app: { log: () => undefined } },
  isWeb: false,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ANNA = { id: 'a', name: 'Anna Smith', alt: [] };
const build = (): MentionOption[] => [{ kind: 'member', c: ANNA, guest: false }];

// CBF-264: after a pick the list stays closed, even though the query «Anna Smith » (a single
// trailing space is a legal part of a name) still matches the inserted text and what follows.
describe('useMentionPicker after a pick', () => {
  const roots: Array<() => void> = [];
  afterEach(() => roots.splice(0).forEach((f) => f()));

  function mount(): {
    set: (text: string, caret: number) => void;
    get: () => MentionPicker;
  } {
    let cur: MentionPicker | undefined;
    const el = document.createElement('div');
    const root = createRoot(el);
    function H({ text, caret }: { text: string; caret: number }): null {
      cur = useMentionPicker(text, caret, build);
      return null;
    }
    const setProps = (text: string, caret: number): void => act(() => root.render(<H text={text} caret={caret} />));
    roots.push(() => act(() => root.unmount()));
    return { set: setProps, get: () => cur as MentionPicker };
  }

  it('closes on pick, stays closed while typing on, reopens for a newly typed @', () => {
    const h = mount();
    h.set('@An', 3);
    expect(h.get().open).toBe(true);
    const next = applyMention('@An', 0, 3, ANNA.name);
    act(() => h.get().dismiss());
    h.set(next.text, next.caret);
    expect(next.text).toBe('@Anna Smith ');
    expect(h.get().open).toBe(false);
    h.set('@Anna Smith An', 14);
    expect(h.get().open).toBe(false);
    // The @ is deleted and typed again at the same place: a new mention, the list opens.
    h.set('', 0);
    h.set('@', 1);
    expect(h.get().open).toBe(true);
  });

  it('opens at the start of a word, not inside one', () => {
    const h = mount();
    h.set('mail@An', 7);
    expect(h.get().open).toBe(false);
    h.set('see https://x.test/@An', 22);
    expect(h.get().open).toBe(false);
    h.set('see @An', 7);
    expect(h.get().open).toBe(true);
  });
});
