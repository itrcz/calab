// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPair, enlarge, type PairState } from '../../lib/sharePair';
import type { RemoteStream } from '../../stores/voice';

/** The switch «one screen | two side by side» (CBF-344): what each segment does in each view. */
const voice = vi.hoisted(() => ({ compareWith: vi.fn(), compareBack: vi.fn(), compareFinish: vi.fn() }));
vi.mock('../../services/voice', () => ({ voice }));
vi.mock('../../stores/workspaces', () => ({ useMemberName: (_ws: string | null, id: string) => `Name ${id}` }));
vi.mock('../../components/ui', async () => {
  // Segmented without the app shell behind components/ui (stores, platform).
  const { cloneElement } = await import('react');
  return {
    Badge: ({ children }: { children: ReactNode }) => <span> · {children}</span>,
    BarContext: (await import('react')).createContext(false),
    Segmented: ({ value, options, onChange, label }: { value: string; options: { value: string; label: string; popup?: boolean }[]; onChange: (v: string) => void; label: string }) => (
      <div role="radiogroup" aria-label={label}>
        {options.map((o) => cloneElement(<button type="button" role="radio" aria-checked={o.value === value} aria-label={o.label} aria-haspopup={o.popup ? 'menu' : undefined} data-value={o.value} onClick={() => onChange(o.value)} />, { key: o.value }))}
      </div>
    ),
  };
});

import { ShareViewSwitch } from './ShareViewSwitch';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} unobserve(): void {} disconnect(): void {} };

const stream = (sid: string): RemoteStream => ({ trackSid: sid, userId: sid, identity: sid, hasAudio: true, ...(sid === 'ME' ? { local: true } : {}) });
const share = (sid: string) => ({ sid, userId: sid, hasAudio: true, local: false });
const pair = startPair(share('A'), share('B'), true);

let root: Root;
let host: HTMLElement;
const render = (sids: string[], compare: PairState | null = null): void =>
  act(() => root.render(<ShareViewSwitch streams={sids.map(stream)} currentSid={compare ? '' : 'A'} compare={compare} wsId={null} />));
const segment = (v: 'single' | 'pair'): HTMLElement => {
  const el = host.querySelector<HTMLElement>(`[data-value="${v}"]`);
  if (!el) throw new Error(`no segment ${v}`);
  return el;
};
const click = (el: HTMLElement | undefined): void => act(() => el?.click());
const items = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));

beforeEach(() => {
  vi.clearAllMocks();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('ShareViewSwitch', () => {
  it('two shares: the second segment opens both at once; the active one does nothing', () => {
    render(['A', 'B']);
    expect(segment('single').getAttribute('aria-checked')).toBe('true');
    click(segment('single'));
    expect(voice.compareFinish).not.toHaveBeenCalled();
    click(segment('pair'));
    expect(voice.compareWith).toHaveBeenCalledExactlyOnceWith('B');
    expect(items()).toHaveLength(0);
  });

  it('three shares: asks whose goes second, by the presenter name', () => {
    render(['A', 'B', 'C']);
    click(segment('pair'));
    expect(voice.compareWith).not.toHaveBeenCalled();
    expect(items().map((el) => el.textContent)).toEqual(['Name B', 'Name C']);
    click(items()[1]);
    expect(voice.compareWith).toHaveBeenCalledExactlyOnceWith('C');
  });

  it('my own share counts: one more opens the pair at once, with two it is a marked choice', () => {
    render(['ME', 'A']);
    expect(segment('pair').getAttribute('aria-haspopup')).toBeNull();
    click(segment('pair'));
    expect(voice.compareWith).toHaveBeenCalledExactlyOnceWith('ME');
    render(['ME', 'A', 'B']);
    expect(segment('pair').getAttribute('aria-haspopup')).toBe('menu');
    click(segment('pair'));
    expect(items().map((el) => el.textContent)).toEqual(['Name ME · Вы стримите', 'Name B']);
  });

  it('a second press on the segment closes the choice', () => {
    render(['A', 'B', 'C']);
    click(segment('pair'));
    expect(items()).toHaveLength(2);
    click(segment('pair'));
    expect(items()).toHaveLength(0);
  });

  it('in the pair the first segment leaves it; with one enlarged the second returns to both', () => {
    render(['A', 'B'], pair);
    expect(segment('pair').getAttribute('aria-checked')).toBe('true');
    click(segment('single'));
    expect(voice.compareFinish).toHaveBeenCalledOnce();
    render(['A', 'B', 'C'], enlarge(pair, 'b'));
    expect(segment('single').getAttribute('aria-checked')).toBe('true');
    click(segment('pair'));
    expect(voice.compareBack).toHaveBeenCalledOnce();
    expect(voice.compareWith).not.toHaveBeenCalled();
  });

  it('a choice cut short by a share that ended does not open by itself when another one starts', () => {
    render(['A', 'B', 'C']);
    click(segment('pair'));
    expect(items()).toHaveLength(2);
    render(['A', 'B']);
    expect(items()).toHaveLength(0);
    render(['A', 'B', 'D']);
    expect(items()).toHaveLength(0);
  });

  it('after a keyboard change the next switch takes the focus, but only the one that replaces it', async () => {
    const remount = (): void => {
      act(() => root.render(null));
      render(['A', 'B']);
    };
    // jsdom has no keyboard modality: every focused element counts as focused from the keyboard.
    const matches = vi.spyOn(HTMLElement.prototype, 'matches').mockReturnValue(true);
    try {
      render(['A', 'B'], pair);
      segment('single').focus();
      click(segment('single'));
      remount();
      expect(document.activeElement).toBe(segment('single'));

      // No switch follows (the other share ended): a later one leaves the focus alone.
      render(['A', 'B'], pair);
      segment('single').focus();
      click(segment('single'));
      act(() => root.render(null));
      await new Promise((r) => setTimeout(r, 5));
      render(['A', 'B']);
      expect(document.activeElement).toBe(document.body);
    } finally {
      matches.mockRestore();
    }
  });

  it('arrows move the focus and change nothing', () => {
    render(['A', 'B']);
    act(() => segment('single').focus());
    act(() => void segment('single').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    expect(document.activeElement).toBe(segment('pair'));
    expect(voice.compareWith).not.toHaveBeenCalled();
  });
});
