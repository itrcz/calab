// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSignInAsk } from '../../stores/webAppSignIn';

const signInAnswer = vi.fn((_id: string, _allow: boolean) => Promise.resolve());
vi.mock('../../platform', () => ({ platform: { kind: 'electron', webApps: { signInAnswer }, app: { log: () => undefined } } }));

const { AppSignInHost } = await import('./AppSignIn');

let root: Root;
let host: HTMLElement;
const ask = { id: 'ask-1', client: 'Аналитика', workspace: 'Calab Team', account: 'Анна', site: 'analytics.example.com', scopes: ['openid', 'profile'] };
const dialog = (): Element | null => document.querySelector('[data-testid="app-sign-in"]');

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});
beforeEach(async () => {
  signInAnswer.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => useSignInAsk.setState({ ask }));
  act(() => root.render(createElement(AppSignInHost)));
  // Radix listens for a click outside from the next task on.
  await act(() => new Promise((r) => setTimeout(r, 10)));
});
afterEach(() => {
  act(() => root.unmount());
  act(() => useSignInAsk.setState({ ask: null }));
  document.body.innerHTML = '';
});

describe('«Sign in with Calab» consent of a web app (CBF-209)', () => {
  it('a click outside — where the site was a moment ago — neither denies nor closes it', () => {
    expect(dialog()).not.toBeNull();
    act(() => {
      host.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      host.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }));
      host.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    expect(signInAnswer).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it('Esc denies', () => {
    act(() => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(signInAnswer).toHaveBeenCalledWith('ask-1', false);
    expect(dialog()).toBeNull();
  });
});
