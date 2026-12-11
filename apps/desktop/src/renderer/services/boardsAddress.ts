import { boardsPath, isManagedPath, withoutProjectParam } from '../lib/boards/address';
import { useBoards } from '../stores/boards';
import { useBoardsUi } from '../stores/boardsUi';
import { useSession } from '../stores/session';
import { useUi } from '../stores/ui';

/**
 * Web only: keeps the address bar at the open board (`/b/<id>`), task (`/t/<KEY-N>`) or `/`.
 * `replaceState` of the current entry, its state kept: the entries themselves are pushed by
 * services/historyBridge.ts (ADR-0179), one per step of the ‹ › history. Only `/`, `/b/…`, `/t/…`
 * are rewritten — a wiki, meeting or invite address stays as it is.
 */
let hold = false;
let started = false;

/** A `/b/…` or `/t/…` address at load is kept until its link has been opened (or refused). */
export function holdBoardsAddress(on: boolean): void {
  hold = on;
  if (!on) syncBoardsAddress();
}

export function syncBoardsAddress(): void {
  if (!started || hold || typeof location === 'undefined' || !useSession.getState().ready) return;
  if (!isManagedPath(location.pathname)) return;
  const ws = useUi.getState().activeWorkspaceId;
  const bu = useBoardsUi.getState();
  const path = boardsPath({
    active: bu.active,
    boardId: ws ? bu.boardOf[ws] : undefined,
    taskKey: bu.taskId ? useBoards.getState().tasks[bu.taskId]?.key : undefined,
  });
  // A project link's `?project=` (lib/newTab.ts projectPath) has served once the link is open.
  const search = withoutProjectParam(location.search);
  if (path === location.pathname && search === location.search) return;
  try {
    history.replaceState(history.state, '', path + search);
  } catch {
    // not fatal: the address is a convenience
  }
}

export function startBoardsAddress(): void {
  if (started) return;
  started = true;
  useBoardsUi.subscribe(syncBoardsAddress);
  useUi.subscribe(syncBoardsAddress);
  useSession.subscribe(syncBoardsAddress);
  useBoards.subscribe(syncBoardsAddress);
}
