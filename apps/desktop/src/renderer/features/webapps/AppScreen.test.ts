// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useIsland } from '../../stores/island';
import { useWebApps } from '../../stores/webApps';

/** What the screen asks main (main/webApps.ts) in order: `open:<app>` / `cover` / `hide`. */
const calls: string[] = [];
const webApps = {
  open: vi.fn((appId: string, _url: string, _ws: string, _rect: unknown, _refocus?: boolean) => {
    calls.push(`open:${appId}`);
    return Promise.resolve();
  }),
  cover: vi.fn(() => {
    calls.push('cover');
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
  vi.clearAllMocks();
  useIsland.setState({ open: false, over: null, prompt: false, viewUp: false });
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

describe('the bottom island opened over a web app (CBF-347)', () => {
  const PICTURE = 'data:image/jpeg;base64,AAAA';
  const flush = (): Promise<void> => act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  const island = (over: 'panel' | 'band' | null): Promise<void> => {
    act(() => useIsland.setState({ over, open: over !== null }));
    return flush();
  };
  const picture = (): HTMLImageElement | null => document.querySelector('[data-testid="app-still"]');
  const drawn = (): Promise<void> => {
    act(() => void picture()?.dispatchEvent(new Event('load')));
    return flush();
  };
  const menu = (): HTMLElement => {
    const m = document.createElement('div');
    m.setAttribute('data-radix-popper-content-wrapper', '');
    return m;
  };

  it('lays the picture first, then the view steps aside, then the panel may be drawn; closing brings the view back as it was', async () => {
    webApps.snapshot.mockResolvedValue(PICTURE);
    show(A);
    await flush();
    const place = webApps.open.mock.calls[0]?.[3];
    expect(useIsland.getState().viewUp).toBe(true);
    await island('panel');
    expect(picture()).not.toBeNull();
    expect(calls).toEqual([`open:${A}`]); // the view stays until the picture under it is drawn
    expect(useIsland.getState().viewUp).toBe(true);
    await drawn();
    expect(calls).toEqual([`open:${A}`, 'cover']);
    expect(useIsland.getState().viewUp).toBe(false);
    await island(null);
    expect(calls).toEqual([`open:${A}`, 'cover', `open:${A}`]);
    expect(webApps.open.mock.calls[1]?.[3]).toEqual(place);
    expect(webApps.open.mock.calls[1]?.[4]).toBe(true); // the keyboard goes back to the site
    expect(picture()).toBeNull();
    expect(calls).not.toContain('hide');
  });

  it('a menu of the island opened and closed over it changes nothing', async () => {
    webApps.snapshot.mockResolvedValue(PICTURE);
    show(A);
    await island('panel');
    await drawn();
    const before = [...calls];
    const m = menu();
    document.body.append(m);
    await flush();
    m.remove();
    await flush();
    expect(calls).toEqual(before);
    expect(webApps.snapshot).toHaveBeenCalledTimes(1);
    expect(picture()).not.toBeNull();
  });

  it('no picture: the view steps aside at once', async () => {
    webApps.snapshot.mockResolvedValue('');
    show(A);
    await island('panel');
    expect(calls).toEqual([`open:${A}`, 'cover']);
    expect(useIsland.getState().viewUp).toBe(false);
  });

  it('a picture that never comes: the view steps aside after a bounded wait', () => {
    webApps.snapshot.mockReturnValue(new Promise<string>(() => undefined));
    show(A);
    vi.useFakeTimers();
    try {
      act(() => useIsland.setState({ over: 'panel', open: true }));
      act(() => void vi.advanceTimersByTime(600));
      expect(calls).not.toContain('cover');
      act(() => void vi.advanceTimersByTime(200));
      expect(calls).toContain('cover');
    } finally {
      vi.useRealTimers();
    }
  });

  it('closed before the picture came: the view never left', async () => {
    let give: (s: string) => void = () => undefined;
    webApps.snapshot.mockReturnValue(new Promise<string>((r) => (give = r)));
    show(A);
    await island('panel');
    await island(null);
    give(PICTURE);
    await flush();
    expect(picture()).toBeNull();
    expect(calls).toEqual([`open:${A}`, `open:${A}`]);
  });

  it('the same picture for the next opening is waited for again', async () => {
    webApps.snapshot.mockResolvedValue(PICTURE);
    show(A);
    await island('panel');
    const first = picture();
    await drawn();
    act(() => useIsland.setState({ over: null }));
    await island('panel');
    expect(picture()).not.toBe(first);
    await drawn();
    expect(calls.at(-1)).toBe('cover');
  });

  it('focus taken by our page stays there', async () => {
    webApps.snapshot.mockResolvedValue('');
    show(A);
    await island('panel');
    const b = document.createElement('button');
    document.body.append(b);
    b.focus();
    await island(null);
    expect(webApps.open.mock.calls.at(-1)?.[4]).toBe(false);
  });

  it('the rail tile that opened the app, focused all along, does not keep the keyboard from the site', async () => {
    webApps.snapshot.mockResolvedValue('');
    const tile = document.createElement('button');
    document.body.append(tile);
    tile.focus();
    show(A);
    await island('panel');
    await island(null);
    expect(webApps.open.mock.calls.at(-1)?.[4]).toBe(true);
  });

  it('opened with a question: the site stays live, no picture', async () => {
    show(A);
    await island('band');
    expect(webApps.snapshot).not.toHaveBeenCalled();
    expect(calls).toEqual([`open:${A}`]);
  });

  it('the pointer coming onto the avatar has the picture taken ahead, moving inside it does not', () => {
    show(A);
    const avatar = document.createElement('button');
    avatar.setAttribute('data-island-toggle', '');
    const face = avatar.appendChild(document.createElement('span'));
    document.body.append(avatar);
    face.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
    expect(webApps.prepareSnapshot).toHaveBeenCalledTimes(1);
    avatar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: face }));
    expect(webApps.prepareSnapshot).toHaveBeenCalledTimes(1);
  });

  it('leaving the app with the island open hides the view', async () => {
    webApps.snapshot.mockResolvedValue('');
    show(A);
    await island('panel');
    show(null);
    expect(calls.at(-1)).toBe('hide');
    expect(useIsland.getState().viewUp).toBe(false);
  });
});
