import { entryPath, readEntry, withEntry } from '../lib/historyBridge';
import type { Loc } from '../lib/navHistory';
import { useBoards } from '../stores/boards';
import { useUi } from '../stores/ui';
import { applyLoc, currentLoc, navArmed, setPlaceSink } from './navHistory';

/**
 * The browser's Back / Forward (and the macOS two-finger swipe) walk the app's places — web, desktop
 * layout only (CBF-235, ADR-0179).
 *
 * The ‹ › recorder (services/navHistory.ts) already decides what a navigation is: a new place pushes,
 * J/K / ↑↓, redirects, the restored section and travel itself only describe the current place. This
 * module mirrors exactly that into `history`: a push → `pushState`, the rest → `replaceState` of the
 * current entry's state (the address is left to services/boardsAddress.ts). Each entry carries its
 * place (lib/historyBridge.ts), so `popstate` opens it through the recorder's own `applyLoc`
 * (no re-push) — after a reload too, when the in-memory ‹ › stacks are gone.
 * ‹ › and ⌘[ / ⌘] call `history.back()` / `forward()` here, so both histories stay one.
 *
 * Inert in Electron (not installed), in the mobile shell's WebView and the phone layout (ADR-0073:
 * services/phoneNav.ts owns the history there; the recorder records nothing on the phone).
 */

export interface HistoryLike {
  readonly state: unknown;
  pushState(data: unknown, unused: string, url?: string | null): void;
  replaceState(data: unknown, unused: string, url?: string | null): void;
  back(): void;
  forward(): void;
}

export interface BridgeEnv {
  history: HistoryLike;
  location: { readonly pathname: string; readonly search: string; readonly hash: string };
  /** Subscribes to `popstate`; returns the unsubscribe. */
  onPop(fn: (state: unknown) => void): () => void;
}

/** Our position (`i` of the current entry). */
let idx = 0;
/** The highest `i` pushed in this document: forward exists below it. */
let top = 0;
/**
 * Where the steps already asked of the browser land (`popstate` is async): a second ‹ before the
 * first one's `popstate` counts from there, so a double click on the app's second entry never
 * steps off the app. Any `popstate` clears it (a browser that coalesced the calls must not stick).
 */
let aim: number | null = null;
let env: BridgeEnv | null = null;

const phone = (): boolean => useUi.getState().phone.on;

function stamp(loc: Loc, url?: string): void {
  if (!env) return;
  try {
    env.history.replaceState(withEntry(env.history.state, { i: idx, loc }), '', url);
  } catch {
    // not fatal: the history is a convenience
  }
}

function onPlace(prev: Loc | null, next: Loc, push: boolean): void {
  if (!env || phone()) return;
  if (!push || !prev) {
    stamp(next);
    return;
  }
  const { pathname, search, hash } = env.location;
  // The address bar already shows the new place (boardsAddress rewrites it synchronously); the entry
  // left behind gets its own — and its place again, if a link landing wiped the state meanwhile.
  const here = pathname + search + hash;
  const taskKey = prev.kind === 'task' ? useBoards.getState().tasks[prev.task]?.key : undefined;
  const back = entryPath(prev, pathname, taskKey);
  stamp(prev, back === null ? undefined : back + search);
  aim = null;
  idx += 1;
  top = idx;
  try {
    env.history.pushState(withEntry(null, { i: idx, loc: next }), '', here);
  } catch {
    idx -= 1;
  }
}

function onPop(state: unknown): void {
  aim = null;
  if (phone()) return;
  const e = readEntry(state);
  // Not ours: the phone layout's entries, a public page's folder, a wiped state.
  if (!e) return;
  const dir: -1 | 1 = e.i < idx ? -1 : 1;
  // Our position follows the browser even before READY (the place itself is not opened then).
  idx = e.i;
  top = Math.max(top, idx);
  if (!navArmed()) return;
  if (applyLoc(e.loc, dir)) return;
  // A place that is gone (a deleted board, a left workspace): this entry now shows where we are, and
  // the step goes on to the next entry in the same direction — never off the app's first entry.
  const here = currentLoc();
  if (here) stamp(here);
  if (dir < 0 && idx > 0) env?.history.back();
  else if (dir > 0 && idx < top) env?.history.forward();
}

/** ‹ ›, ⌘[ / ⌘]: the browser's own step when it has an entry of ours there. */
function travelHook(dir: -1 | 1): boolean {
  if (!env || phone()) return false;
  const from = aim ?? idx;
  if (dir < 0 && from > 0) {
    aim = from - 1;
    env.history.back();
    return true;
  }
  if (dir > 0 && from < top) {
    aim = from + 1;
    env.history.forward();
    return true;
  }
  // A step is still in flight: the browser's edge is ours, not the in-memory history's.
  return aim !== null;
}

/** Web only (session start); returns the uninstall. */
export function installHistoryBridge(e: BridgeEnv): () => void {
  env = e;
  // A reload keeps the tab's entries and their states: continue from the current one.
  idx = readEntry(e.history.state)?.i ?? 0;
  top = idx;
  aim = null;
  const off = e.onPop(onPop);
  setPlaceSink(onPlace, travelHook);
  return () => {
    off();
    setPlaceSink(null);
    env = null;
  };
}

/** The real window (web host, outside the mobile shell). */
export function windowBridgeEnv(): BridgeEnv {
  return {
    history: window.history,
    location: window.location,
    onPop: (fn) => {
      const h = (ev: PopStateEvent): void => fn(ev.state);
      window.addEventListener('popstate', h);
      return () => window.removeEventListener('popstate', h);
    },
  };
}
