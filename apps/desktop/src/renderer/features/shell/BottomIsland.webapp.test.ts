// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useIsland } from '../../stores/island';
import { useSession } from '../../stores/session';

/** The folded island over a web app's native view (CBF-347, ADR-0146 item 6); its contents are stubs. */
const asks = vi.hoisted(() => ({ on: false }));
vi.mock('./VoiceBar', () => ({ VoiceBar: () => null }));
vi.mock('./SelfPanel', () => ({ SelfPanel: () => null }));
vi.mock('../calendar/RoomEvent', async () => {
  const { createElement: h } = await import('react');
  return { MeetingRecordPrompt: () => (asks.on ? h('div', { role: 'status' }) : null) };
});
vi.mock('../../components/Avatar', () => ({ Avatar: () => null }));
vi.mock('./StatusMenu', () => ({ useMyStatus: () => 'online' }));
vi.mock('../voice/selfMic', () => ({ useSelfMic: () => ({ here: false, muted: false, deafened: false }) }));

const { BottomIsland } = await import('./BottomIsland');

let root: Root;
/** Ends the panel's closing animation. */
let faded: () => void = () => undefined;
const flush = (): Promise<void> => act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const byId = (id: string): HTMLElement => {
  const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`no ${id}`);
  return el;
};
const avatar = (): HTMLElement => byId('island-avatar');
const panel = (): HTMLElement => byId('bottom-island');
const render = async (): Promise<void> => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root.render(createElement(BottomIsland, { column: 'sidebar', mode: 'avatar' })));
  await flush();
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.getAnimations = () => [{ finished: new Promise<void>((r) => (faded = r)) } as unknown as Animation];
});
beforeEach(() => {
  asks.on = false;
  useIsland.setState({ open: false, over: null, prompt: false, viewUp: false });
  useSession.setState({ me: { user: { id: 'u1', displayName: 'Anna' } } as never });
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

describe('the folded island over a web app', () => {
  it('without an app: drawn at once', async () => {
    await render();
    act(() => avatar().click());
    expect(panel().hasAttribute('data-open')).toBe(true);
  });

  it('is drawn when the view has stepped aside; a click meanwhile does not take it back; no occluder', async () => {
    useIsland.setState({ viewUp: true });
    await render();
    act(() => avatar().click());
    expect(useIsland.getState()).toMatchObject({ open: true, over: 'panel' });
    expect(panel().hasAttribute('data-open')).toBe(false);
    act(() => avatar().click());
    expect(useIsland.getState().open).toBe(true);
    act(() => useIsland.setState({ viewUp: false }));
    expect(panel().hasAttribute('data-open')).toBe(true);
    expect(panel().hasAttribute('data-app-occluder')).toBe(false);
  });

  it('the view may come back only after the panel faded out, and not if it opened again', async () => {
    await render();
    act(() => avatar().click());
    act(() => avatar().click());
    await flush();
    expect(useIsland.getState()).toMatchObject({ open: false, over: 'panel' });
    const first = faded;
    act(() => avatar().click());
    first();
    await flush();
    expect(useIsland.getState()).toMatchObject({ open: true, over: 'panel' });
    act(() => avatar().click());
    faded();
    await flush();
    expect(useIsland.getState().over).toBeNull();
  });

  it('opened by a question: a band the view gives up, drawn at once, the site stays live', async () => {
    asks.on = true;
    useIsland.setState({ viewUp: true });
    await render();
    expect(useIsland.getState()).toMatchObject({ open: true, over: 'band' });
    expect(panel().getAttribute('data-app-occluder')).toBe('band');
    expect(panel().hasAttribute('data-open')).toBe(true);
  });
});
