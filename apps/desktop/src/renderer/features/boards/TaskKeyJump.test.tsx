// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** CBF-313: the breadcrumb's key turns into a field; Enter jumps, Esc / outside give the key back. */
type Opts = { origins?: readonly string[]; alive?: () => boolean };
const jumpToKey = vi.fn<(ws: string, input: string, opts?: Opts) => Promise<boolean>>();
vi.mock('../../services/boards', () => ({ jumpToKey: (ws: string, input: string, opts?: Opts) => jumpToKey(ws, input, opts) }));
vi.mock('../../services/links', () => ({ linkOrigins: () => ['https://app.test'] }));
vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined } }, isWeb: false }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;

let host: HTMLElement | null = null;
let root: Root | null = null;

async function mount(taskKey = 'CBF-313'): Promise<void> {
  const { TaskKeyJump } = await import('./TaskKeyJump');
  if (!host) {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  }
  act(() => root?.render(<TaskKeyJump taskKey={taskKey} workspaceId="ws1" className="k" />));
}

const keyBtn = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('[data-testid=panel-key]') as HTMLButtonElement;
const field = (): HTMLInputElement | null => document.querySelector<HTMLInputElement>('[data-testid=panel-key-input]');
const errorText = (): string => document.querySelector('[data-testid=panel-key-error]')?.textContent ?? '';

function type(el: HTMLInputElement, value: string): void {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  act(() => {
    desc?.set?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function press(el: HTMLElement, key: string): void {
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}
async function enter(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

beforeEach(() => {
  jumpToKey.mockReset();
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = '';
});

describe('TaskKeyJump', () => {
  it('a click opens a prefilled, selected, focused field instead of copying', async () => {
    await mount();
    expect(keyBtn().textContent).toBe('CBF-313');
    act(() => keyBtn().click());
    const el = field();
    expect(el).not.toBeNull();
    expect(el?.value).toBe('CBF-313');
    expect(document.activeElement).toBe(el);
    expect([el?.selectionStart, el?.selectionEnd]).toEqual([0, 7]);
    expect(el?.getAttribute('aria-label')).toBeTruthy();
  });

  it('Esc gives the key back, focus on the button, no lookup', async () => {
    await mount();
    act(() => keyBtn().click());
    const el = field() as HTMLInputElement;
    type(el, 'dev-1');
    press(el, 'Escape');
    expect(field()).toBeNull();
    expect(keyBtn().textContent).toBe('CBF-313');
    expect(document.activeElement).toBe(keyBtn());
    expect(jumpToKey).not.toHaveBeenCalled();
  });

  it('Enter with a found key asks once and leaves the field', async () => {
    jumpToKey.mockResolvedValue(true);
    await mount();
    act(() => keyBtn().click());
    const el = field() as HTMLInputElement;
    type(el, 'cbf-312');
    expect(jumpToKey).not.toHaveBeenCalled();
    await enter(el);
    expect(jumpToKey).toHaveBeenCalledExactlyOnceWith('ws1', 'cbf-312', expect.objectContaining({ origins: ['https://app.test'] }));
    expect(field()).toBeNull();
  });

  it('an unknown key shows the error, keeps the field, and typing clears it', async () => {
    jumpToKey.mockResolvedValue(false);
    await mount();
    act(() => keyBtn().click());
    const el = field() as HTMLInputElement;
    type(el, 'nope-1');
    await enter(el);
    expect(errorText()).toBe('Задача не найдена');
    expect(field()?.getAttribute('aria-invalid')).toBe('true');
    expect(field()?.getAttribute('aria-describedby')).toBe(document.querySelector('[data-testid=panel-key-error]')?.id);
    type(el, 'CBF-1');
    expect(errorText()).toBe('');
    press(el, 'Escape');
    expect(keyBtn().textContent).toBe('CBF-313');
  });

  it('a second Enter while the lookup is in flight does not ask again', async () => {
    let done: (ok: boolean) => void = () => undefined;
    jumpToKey.mockReturnValue(new Promise<boolean>((r) => (done = r)));
    await mount();
    act(() => keyBtn().click());
    const el = field() as HTMLInputElement;
    type(el, 'cbf-2');
    await enter(el);
    await enter(el);
    expect(jumpToKey).toHaveBeenCalledTimes(1);
    await act(async () => {
      done(true);
      await Promise.resolve();
    });
    expect(field()).toBeNull();
  });

  it('Enter with the current key (any case, spaces) just closes, focus back on the key', async () => {
    await mount();
    act(() => keyBtn().click());
    const el = field() as HTMLInputElement;
    type(el, ' cbf-313 ');
    await enter(el);
    expect(jumpToKey).not.toHaveBeenCalled();
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(keyBtn());
  });

  it('closing the field while the lookup is in flight drops the answer: no navigation', async () => {
    let done: (ok: boolean) => void = () => undefined;
    jumpToKey.mockReturnValue(new Promise<boolean>((r) => (done = r)));
    await mount();
    act(() => keyBtn().click());
    const el = field() as HTMLInputElement;
    type(el, 'cbf-1');
    await enter(el);
    const alive = jumpToKey.mock.calls[0]?.[2]?.alive;
    expect(alive?.()).toBe(true);
    act(() => el.blur());
    expect(field()).toBeNull();
    expect(alive?.()).toBe(false);
    await act(async () => {
      done(false);
      await Promise.resolve();
    });
    expect(errorText()).toBe('');
    expect(field()).toBeNull();
  });

  it('another task in the same header closes the field and drops a pending lookup', async () => {
    jumpToKey.mockReturnValue(new Promise<boolean>(() => undefined));
    await mount();
    act(() => keyBtn().click());
    const el = field() as HTMLInputElement;
    type(el, 'cbf-1');
    await enter(el);
    const alive = jumpToKey.mock.calls[0]?.[2]?.alive;
    await mount('CBF-7');
    expect(field()).toBeNull();
    expect(keyBtn().textContent).toBe('CBF-7');
    expect(alive?.()).toBe(false);
    act(() => keyBtn().click());
    expect(field()?.value).toBe('CBF-7');
  });

  it('an Enter that confirms an IME composition does not submit', async () => {
    await mount();
    act(() => keyBtn().click());
    const el = field() as HTMLInputElement;
    act(() => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(jumpToKey).not.toHaveBeenCalled();
    expect(field()).not.toBeNull();
  });
});
