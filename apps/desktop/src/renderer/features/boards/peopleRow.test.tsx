// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** CBF-346: a person who does not see the board is marked by an icon — the name keeps the row. */
vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined } }, isWeb: false }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
};
Element.prototype.scrollIntoView = () => undefined;

const NAME = 'Константин Константинопольский';
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('people picker row', () => {
  it('shows the whole name, the mark as an icon and the hint as the description', async () => {
    const { ChoiceMenu } = await import('./menus');
    const { accessChoice } = await import('../../lib/boards/access');
    const { t } = await import('../../i18n');
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const items = [
      { id: 'u', search: [NAME], label: NAME, person: true, ...accessChoice('card') },
      { id: 'v', search: ['Вера'], label: 'Вера', ...accessChoice('ok') },
    ];
    act(() =>
      root?.render(
        <ChoiceMenu open groups={[{ id: 'm', label: '', items }]} onPick={() => undefined} placeholder="p" label="l">
          <button type="button">open</button>
        </ChoiceMenu>,
      ),
    );
    const [outsider, plain] = [...document.querySelectorAll<HTMLElement>('[role=option]')];
    const hint = t('boards.cardOnly');
    const description = document.getElementById(outsider?.getAttribute('aria-describedby') ?? '');
    expect(description?.textContent).toBe(hint);
    expect(description?.hidden).toBe(true);
    // The hint is nowhere on screen: the only copy is the hidden description.
    const shown = outsider?.cloneNode(true) as HTMLElement;
    shown.querySelectorAll('[hidden]').forEach((e) => e.remove());
    expect(shown.textContent).toBe(NAME);
    // Never cut to one line: a long name takes a second one.
    const name = [...(outsider?.querySelectorAll('span') ?? [])].find((e) => e.textContent === NAME && !e.children.length);
    expect(name?.className).not.toContain('truncate');
    expect(outsider?.hasAttribute('aria-label')).toBe(false);
    expect(outsider?.querySelector('[data-testid=outsider-mark]')?.getAttribute('aria-hidden')).toBe('true');
    expect(plain?.hasAttribute('aria-describedby')).toBe(false);
    expect(plain?.querySelector('[data-testid=outsider-mark]')).toBeNull();
  });
});
