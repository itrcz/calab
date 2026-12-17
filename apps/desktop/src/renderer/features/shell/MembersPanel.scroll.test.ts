// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceRole, type WorkspaceMember } from '@calaba/protocol';
import { useSession } from '../../stores/session';
import { useWorkspaces } from '../../stores/workspaces';

vi.mock('../../platform', () => ({ isWeb: false, platform: { kind: 'desktop', apiBase: '', apiFetch: vi.fn(), app: { log: () => undefined, attention: () => undefined } } }));
vi.mock('../people/MemberContextMenu', () => ({ MemberContextMenu: ({ children }: { children: unknown }) => children }));
vi.mock('../people/ProfileCard', () => ({ ProfileCard: () => null }));
vi.mock('../people/NicknameDialog', () => ({ NicknameDialog: () => null }));
vi.mock('../people/upcomingBirthdays', () => ({ useUpcomingBirthdays: () => [], upcomingBirthdaysKey: () => [] }));
vi.mock('../voice/JustJoinedDot', () => ({ JustJoinedDot: () => null }));

import { MembersPanel } from './MembersPanel';

// CBF-243: clicking a person never moves the members column's scroll — also after the card's
// owner was moved into another department (the row is remounted in its new section while its
// card is open). jsdom has no scrolling: a browser scrolls an element into view when it is
// focused without `preventScroll`, so a focus() like that scrolls the fake column to the row.

const WS = 'w';
const PEOPLE = 64;
const DEPARTMENTS = ['d0', 'd1', 'd2', 'd3'];
const SCROLL = 900;

let root: Root;
let host: HTMLElement;
let scroller: HTMLElement;
let scrollTop = SCROLL;
let focusSpy: { mockRestore: () => void } | undefined;

const id = (i: number): string => `u${String(i).padStart(2, '0')}`;
const member = (i: number, departmentId: string): WorkspaceMember =>
  ({ workspaceId: WS, role: WorkspaceRole.MEMBER, nickname: '', roleIds: [], departmentId, user: { id: id(i), displayName: `Person ${String(i).padStart(2, '0')}`, isBot: false } }) as never;
const row = (i: number): HTMLElement => {
  const el = document.querySelector<HTMLElement>(`[data-member-row="${id(i)}"]`);
  if (!el) throw new Error(`no row ${id(i)}`);
  return el;
};

/**
 * What a press on an element does: pointerdown, focus moves there, click. `outside: false` — the
 * open card's dismissable layer is not told about the press (neither pointer nor focus) (in the browser the card of a person
 * who was just moved was not: it closed only through the `open` prop, without the row's
 * «switching» mark), so the card's close focus restoration decides where the browser scrolls.
 */
function press(el: HTMLElement, outside = true): void {
  act(() => {
    if (outside) {
      el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
      el.focus({ preventScroll: true });
    }
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as never;
});

beforeEach(() => {
  vi.useFakeTimers();
  scrollTop = SCROLL;
  const members: Record<string, WorkspaceMember> = {};
  for (let i = 0; i < PEOPLE; i++) members[id(i)] = member(i, DEPARTMENTS[i % DEPARTMENTS.length] ?? '');
  useSession.setState({ me: { user: { id: 'me', displayName: 'Me' } } } as never);
  useWorkspaces.setState({
    order: [WS],
    byId: { [WS]: { ws: { id: WS }, role: WorkspaceRole.OWNER, members, roles: [], badges: {}, backgrounds: {}, voice: {}, departments: DEPARTMENTS.map((d) => ({ id: d, workspaceId: WS, name: d })) } },
    presences: {},
    users: {},
  } as never);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(MembersPanel, { workspaceId: WS })));
  scroller = host.querySelector('aside') as HTMLElement;
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => scrollTop, set: (v: number) => (scrollTop = v) });
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-called with the element as `this`
  const realFocus = HTMLElement.prototype.focus;
  focusSpy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, o?: FocusOptions) {
    if (!o?.preventScroll && this.hasAttribute('data-member-row')) scrollTop = 0; // the browser scrolls the focused row into view
    realFocus.call(this, o);
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  focusSpy?.mockRestore();
  vi.useRealTimers();
});

const settle = (): void => {
  act(() => {
    vi.advanceTimersByTime(50);
  });
};

describe('members column scroll (CBF-243)', () => {
  it('clicking people does not scroll the column', () => {
    expect(host.querySelectorAll('[data-testid="members-section"]')).toHaveLength(4);
    press(row(9));
    settle();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    press(row(21));
    settle();
    press(row(33));
    settle();
    expect(host.querySelector('aside')).toBe(scroller);
    expect(scrollTop).toBe(SCROLL);
  });

  it('after a person was moved to another department, clicking someone else does not scroll the column', () => {
    press(row(9));
    settle();
    // His card is open; he is moved (the department select of the card): the row remounts in the new section.
    act(() => useWorkspaces.getState().upsertMember(member(9, 'd3')));
    settle();
    expect(document.querySelectorAll('[data-testid="members-section"]')).toHaveLength(4);
    press(row(21), false);
    settle();
    press(row(33), false);
    settle();
    expect(host.querySelector('aside')).toBe(scroller);
    expect(scrollTop).toBe(SCROLL);
  });

  it('closing the card with Escape does not scroll the column either', () => {
    press(row(9));
    settle();
    act(() => useWorkspaces.getState().upsertMember(member(9, 'd3')));
    settle();
    act(() => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    settle();
    expect(scrollTop).toBe(SCROLL);
    expect(document.activeElement).toBe(row(9));
  });

  it('a press outside the card leaves focus where it went (not back on the row)', async () => {
    const input = document.createElement('textarea');
    document.body.append(input);
    press(row(9));
    settle();
    act(() => {
      input.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
      input.focus();
      input.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    // Radix dismissable-layer 1.2.4 defers a primary-button outside press to the click; a synthetic
    // (untrusted) click is handled in a microtask, which a real, trusted one does not need.
    await act(async () => {
      await Promise.resolve();
    });
    settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(input);
    input.remove();
  });
});
