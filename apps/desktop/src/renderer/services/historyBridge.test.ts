import { RoomType, WorkspaceRole } from '@calaba/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readEntry, withEntry } from '../lib/historyBridge';
import { emptyHistory } from '../lib/navHistory';
import { useBoards } from '../stores/boards';
import { useBoardsUi } from '../stores/boardsUi';
import { useCanvasUi } from '../stores/canvasUi';
import { useDiskUi } from '../stores/diskUi';
import { useMailUi } from '../stores/mailUi';
import { useRooms } from '../stores/rooms';
import { useTelephonyUi } from '../stores/telephonyUi';
import { useUi } from '../stores/ui';
import { useVoice } from '../stores/voice';
import { useWebApps } from '../stores/webApps';
import { useWikiUi } from '../stores/wikiUi';
import { useWorkspaces } from '../stores/workspaces';
import { installHistoryBridge, type BridgeEnv } from './historyBridge';
import { armNavHistory, goBack, goForward, installNavHistory, replaceNextNav } from './navHistory';

const settle = (): Promise<void> => Promise.resolve();

/** A browser history: entries with state and address, `popstate` on back / forward (synchronous here). */
class FakeHistory {
  entries: { state: unknown; url: string }[];
  at = 0;
  pushes = 0;
  /** Real browsers deliver `popstate` later, each step counted from where the previous one landed. */
  async = false;
  /** A step past the first entry: the browser would have left the app. */
  left = false;
  listeners: ((s: unknown) => void)[] = [];
  constructor(state: unknown = null, url = '/') {
    this.entries = [{ state, url }];
  }
  get state(): unknown {
    return this.entries[this.at]?.state ?? null;
  }
  get url(): string {
    return this.entries[this.at]?.url ?? '/';
  }
  pushState(d: unknown, _: string, url?: string | null): void {
    this.entries = this.entries.slice(0, this.at + 1);
    this.entries.push({ state: structuredClone(d), url: url ?? this.url });
    this.at += 1;
    this.pushes += 1;
  }
  replaceState(d: unknown, _: string, url?: string | null): void {
    this.entries[this.at] = { state: structuredClone(d), url: url ?? this.url };
  }
  private go(n: number): void {
    const to = this.at + n;
    if (to < 0) this.left = true;
    if (to < 0 || to >= this.entries.length) return;
    this.at = to;
    for (const l of this.listeners) l(this.state);
  }
  back(): void {
    if (this.async) setTimeout(() => this.go(-1), 0);
    else this.go(-1);
  }
  forward(): void {
    if (this.async) setTimeout(() => this.go(1), 0);
    else this.go(1);
  }
  env(): BridgeEnv {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const h = this;
    return {
      history: h,
      location: {
        get pathname() {
          return h.url.split('?')[0] ?? '/';
        },
        search: '',
        hash: '',
      },
      onPop: (fn) => {
        h.listeners.push(fn);
        return () => (h.listeners = h.listeners.filter((x) => x !== fn));
      },
    };
  }
}

const ws = (id: string) => ({ ws: { id, name: id }, role: WorkspaceRole.MEMBER }) as never;
const room = (id: string, workspaceId: string) => ({ id, workspaceId, type: RoomType.TEXT }) as never;

describe('history bridge (CBF-235, ADR-0179)', () => {
  let h: FakeHistory;
  let offs: (() => void)[] = [];

  async function start(history = new FakeHistory()): Promise<void> {
    h = history;
    offs = [installNavHistory(), installHistoryBridge(h.env())];
    armNavHistory();
    await settle();
  }

  beforeEach(async () => {
    useBoardsUi.setState({ active: false, taskId: null, searchFrom: '', boardOf: {} });
    useDiskUi.setState({ active: false, folderOf: {}, trashOf: {} });
    useWikiUi.setState({ active: false });
    useCanvasUi.setState({ active: false });
    useTelephonyUi.setState({ active: false });
    useMailUi.setState({ active: false });
    useWebApps.setState({ open: null });
    useWorkspaces.setState({ order: ['a'], byId: { a: ws('a') } });
    useRooms.setState({ byId: { r1: room('r1', 'a'), r2: room('r2', 'a') } });
    useBoards.setState({ boards: { b1: { id: 'b1', workspaceId: 'a' } as never }, tasks: { t1: { id: 't1', key: 'DEV-1' } as never } });
    useUi.setState({ activeWorkspaceId: 'a', calDay: null, calEvent: null, lastRoom: { a: 'r1' }, history: emptyHistory() });
    useUi.setState((s) => ({ phone: { ...s.phone, on: false } }));
    useVoice.setState({ roomId: 'r1', workspaceId: 'a' });
    await settle();
  });
  afterEach(() => {
    for (const off of offs) off();
    offs = [];
  });

  async function boardThenTask(): Promise<void> {
    useBoardsUi.getState().openBoard('a', 'b1');
    useBoardsUi.getState().setActive(true);
    await settle();
    useBoardsUi.getState().openTask('t1');
    await settle();
  }

  it('the first place stamps the page entry; each navigation pushes one entry', async () => {
    await start();
    expect(readEntry(h.state)).toEqual({ i: 0, loc: { kind: 'room', ws: 'a', room: 'r1' } });
    await boardThenTask();
    expect(h.pushes).toBe(2);
    expect(h.entries.map((e) => readEntry(e.state)?.loc.kind)).toEqual(['room', 'board', 'task']);
    expect(h.entries.map((e) => readEntry(e.state)?.i)).toEqual([0, 1, 2]);
    // The entry left behind gets its own address (the current one is boardsAddress's).
    expect(h.entries.map((e) => e.url)).toEqual(['/', '/b/b1', '/']);
  });

  it('Back from a task closes it, Forward reopens it — without new entries', async () => {
    await start();
    await boardThenTask();
    h.back();
    await settle();
    expect(useBoardsUi.getState().active).toBe(true);
    expect(useBoardsUi.getState().taskId).toBeNull();
    h.back();
    await settle();
    expect(useBoardsUi.getState().active).toBe(false);
    expect(useUi.getState().lastRoom['a']).toBe('r1');
    h.forward();
    h.forward();
    await settle();
    expect(useBoardsUi.getState().taskId).toBe('t1');
    expect(h.pushes).toBe(2);
    expect(h.entries).toHaveLength(3);
  });

  it('Back never touches the voice connection', async () => {
    await start();
    useUi.getState().openRoom('a', 'r2');
    await settle();
    await boardThenTask();
    // task → board → the room r2 (entries: r1, r2, board, task).
    h.back();
    h.back();
    await settle();
    expect(useBoardsUi.getState().active).toBe(false);
    expect(useUi.getState().lastRoom['a']).toBe('r2');
    expect(useVoice.getState()).toMatchObject({ roomId: 'r1', workspaceId: 'a' });
  });

  it('J/K and other derived changes replace the current entry', async () => {
    useBoards.setState((s) => ({ tasks: { ...s.tasks, t2: { id: 't2', key: 'DEV-2' } as never } }));
    await start();
    await boardThenTask();
    replaceNextNav();
    useBoardsUi.getState().openTask('t2');
    await settle();
    expect(h.pushes).toBe(2);
    expect(readEntry(h.state)?.loc).toMatchObject({ kind: 'task', task: 't2' });
  });

  it('‹ › go through the browser history, so both stay one', async () => {
    await start();
    await boardThenTask();
    goBack();
    await settle();
    expect(h.at).toBe(1);
    expect(useBoardsUi.getState().taskId).toBeNull();
    goForward();
    await settle();
    expect(h.at).toBe(2);
    expect(useBoardsUi.getState().taskId).toBe('t1');
    // At the app's first entry the browser is not asked to leave the page.
    goBack();
    goBack();
    goBack();
    await settle();
    expect(h.at).toBe(0);
    expect(h.left).toBe(false);
  });

  it('a double ‹ before the async popstate never steps off the app', async () => {
    await start();
    await boardThenTask();
    h.async = true;
    goBack();
    goBack();
    goBack();
    await new Promise((r) => setTimeout(r, 10));
    expect(h.left).toBe(false);
    expect(h.at).toBe(0);
    expect(useBoardsUi.getState().active).toBe(false);
    goForward();
    goForward();
    goForward();
    await new Promise((r) => setTimeout(r, 10));
    expect(h.at).toBe(2);
    expect(useBoardsUi.getState().taskId).toBe('t1');
    expect(h.pushes).toBe(2);
  });

  it('a place that is gone is skipped; foreign entries are ignored', async () => {
    await start();
    await boardThenTask();
    useUi.getState().openRoom('a', 'r2');
    await settle();
    // The board was deleted meanwhile: Back from the room passes the task and the board.
    useBoards.setState({ boards: {} });
    h.back();
    await settle();
    expect(h.at).toBe(0);
    expect(useUi.getState().lastRoom['a']).toBe('r1');
    expect(useBoardsUi.getState().active).toBe(false);

    // The phone layout's entry (no place of ours) changes nothing.
    h.pushState({ calabNav: 1 }, '');
    h.pushState({ calabNav: 2 }, '');
    h.back();
    await settle();
    expect(useUi.getState().lastRoom['a']).toBe('r1');
  });

  it('after a reload the tab keeps walking its old entries', async () => {
    const old = new FakeHistory(withEntry(null, { i: 0, loc: { kind: 'room', ws: 'a', room: 'r2' } }));
    old.pushState(withEntry(null, { i: 1, loc: { kind: 'board', ws: 'a', board: 'b1' } }), '', '/b/b1');
    // Reload on the board: the link parsing opens it (here: the stores), the entry keeps its `i`.
    useBoardsUi.getState().openBoard('a', 'b1');
    useBoardsUi.getState().setActive(true);
    await start(old);
    expect(readEntry(h.state)?.i).toBe(1);
    goBack();
    await settle();
    expect(useBoardsUi.getState().active).toBe(false);
    expect(useUi.getState().lastRoom['a']).toBe('r2');
    expect(h.pushes).toBe(1);
  });

  it('the phone layout keeps its own history: nothing is pushed or applied', async () => {
    await start();
    useUi.setState((s) => ({ phone: { ...s.phone, on: true } }));
    await boardThenTask();
    expect(h.pushes).toBe(0);
  });
});
