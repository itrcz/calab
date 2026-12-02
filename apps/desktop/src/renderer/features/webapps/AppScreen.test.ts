// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWebApps } from '../../stores/webApps';

/** What the screen asks main (main/webApps.ts) in order: `open:<app>` / `hide`. */
const calls: string[] = [];
const webApps = {
  open: vi.fn((appId: string) => {
    calls.push(`open:${appId}`);
    return Promise.resolve();
  }),
  hide: vi.fn(() => {
    calls.push('hide');
    return Promise.resolve();
  }),
  setBounds: vi.fn(() => Promise.resolve()),
  snapshot: vi.fn(() => Promise.resolve('')),
  prepareSnapshot: vi.fn(() => Promise.resolve()),
  navigate: vi.fn(() => Promise.resolve()),
  openExternal: vi.fn(() => Promise.resolve()),
};
vi.mock('../../platform', () => ({ platform: { kind: 'electron', webApps, app: { log: () => undefined } } }));

const { AppScreen } = await import('./AppScreen');

const WS = '11111111-1111-4111-8111-111111111111';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

let root: Root;
let host: HTMLElement;
// AppShell renders the screen keyed by the app (`<AppScreen key={appId} …/>`).
const show = (appId: string | null): void =>
  act(() => root.render(appId ? createElement(AppScreen, { key: appId, appId }) : createElement('div')));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});
beforeEach(() => {
  calls.length = 0;
  const app = (id: string, name: string) => ({ id, workspaceId: WS, name, url: `https://${name}.example.com/`, position: 1 });
  useWebApps.setState({ byId: { [A]: app(A, 'analytics'), [B]: app(B, 'crm') } as never, order: { [WS]: [A, B] }, open: null, nav: {} });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

describe('the desktop view of a web app (CBF-209)', () => {
  it('stays on screen when the rail switches from one app to another', () => {
    show(A);
    show(B);
    // main keeps one «shown» app: a hide that arrives after open(B) leaves an empty dark area
    // and makes main refuse the «Sign in with Calab» dialog of B (not in the foreground).
    expect(calls.at(-1)).toBe(`open:${B}`);
    expect(calls.slice(calls.lastIndexOf(`open:${B}`))).toEqual([`open:${B}`]);
  });

  it('is hidden when the app screen goes away', () => {
    show(A);
    show(null);
    expect(calls.at(-1)).toBe('hide');
  });
});
