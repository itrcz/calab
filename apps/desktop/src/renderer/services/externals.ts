import { Permission, WorkspaceRole, type Task } from '@calaba/protocol';
import { confirmAction } from '../components/Confirm';
import { t } from '../i18n';
import { memberSeesBoard } from '../lib/boards/access';
import { employeeRole, isExternal, onCard } from '../lib/boards/externals';
import { useBoards } from '../stores/boards';
import { myUserId } from '../stores/session';
import { memberName, useWorkspaces } from '../stores/workspaces';
import { boardsApi } from './boardsApi';

/*
 * The question before someone who is not an employee gets into a task (ADR-0199, CBF-345): one for
 * watchers, assignees, approvers and @mentions. Nothing is sent and no card changes until «Добавить».
 */

const MANAGE_BOARD = BigInt(Permission.MANAGE_BOARD);

/**
 * Those of `ids` to ask about: members who are not employees. Synchronous and empty in the usual
 * case, so adding an employee stays as immediate as before. Never me; never a guest (the server
 * does not let them in).
 */
export function externalsOf(workspaceId: string, ids: Iterable<string>): string[] {
  const entry = useWorkspaces.getState().byId[workspaceId];
  const role = employeeRole(entry);
  if (!entry || !role) return [];
  const me = myUserId();
  return [...new Set(ids)].filter((id) => {
    const m = entry.members[id];
    return id !== me && m?.role !== WorkspaceRole.GUEST && isExternal(m, role);
  });
}

/**
 * Who of `ids` would see something new: not those on the card already and not those who see the
 * board. A viewer without MANAGE_BOARD does not have the board's overrides, so the server is asked
 * (one request per task; about a new task — by another card of the board); when nobody can tell (no
 * such card, no answer) the person stays in the list.
 */
async function newcomers(workspaceId: string, boardId: string, ids: readonly string[], taskIds: readonly string[]): Promise<string[]> {
  const s = useBoards.getState();
  const board = s.boards[boardId];
  const entry = useWorkspaces.getState().byId[workspaceId];
  const tasks = taskIds.flatMap((id): Task[] => (s.tasks[id] ? [s.tasks[id]] : []));
  // Tells about the board, not about itself: a card this person is not on and did not create, nor
  // did a bot (its owner counts as the author, ADR-0151).
  const boardProbe = (id: string): Task | undefined =>
    Object.values(s.tasks).find((x) => x.boardId === boardId && !x.archivedAt && !onCard(x, id) && x.createdBy !== id && !!entry?.members[x.createdBy] && !entry.members[x.createdBy]?.user?.isBot);
  const seen = new Set<string>();
  const ask = new Map<string, string[]>();
  for (const id of ids) {
    const rest = tasks.filter((x) => !onCard(x, id));
    if (tasks.length > 0 && rest.length === 0) {
      seen.add(id);
      continue;
    }
    const m = entry?.members[id];
    if (board && m && (board.permissions & MANAGE_BOARD) !== 0n) {
      if (memberSeesBoard(board, entry.roles, m)) seen.add(id);
      continue;
    }
    // A create-only author sees their own card alone: another task tells about the board.
    const probe = rest.find((x) => x.createdBy !== id) ?? rest[0] ?? boardProbe(id);
    if (probe) ask.set(probe.id, [...(ask.get(probe.id) ?? []), id]);
  }
  await Promise.all(
    [...ask].map(async ([taskId, who]) => {
      try {
        for (const id of (await boardsApi.tasks.mentionAccess(taskId, who)).seeIds) seen.add(id);
      } catch {
        // Not known: ask the person.
      }
    }),
  );
  return ids.filter((id) => !seen.has(id));
}

/**
 * Where the focus goes back to: the focused element, or the trigger of the popover it is in — the
 * question closes a picker, and its search field is gone by the time the dialog returns the focus.
 */
function focusAnchor(): HTMLElement | null {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || el === document.body) return null;
  const id = el.closest('[role="dialog"][id]')?.id;
  return (id ? document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(id)}"]`) : null) ?? el;
}

async function ask(workspaceId: string, boardId: string, ids: readonly string[], taskIds: readonly string[]): Promise<boolean> {
  const who = await newcomers(workspaceId, boardId, ids, taskIds);
  if (!who.length) return true;
  const names = who.map((id) => memberName(workspaceId, id));
  const anchor = focusAnchor();
  const one = names.length === 1;
  const ok = await confirmAction(
    t(one ? 'boards.external.title' : 'boards.external.titleMany'),
    one ? t('boards.external.text', { name: names[0] ?? '' }) : t('boards.external.textMany'),
    t('boards.external.add'),
    'primary', // «Отмена» has the focus: a stray Enter adds nobody
    one ? undefined : { heading: t('boards.external.list'), items: names },
  );
  // After the dialog has given the focus back (Radix does it on unmount).
  window.setTimeout(() => {
    if ((!document.activeElement || document.activeElement === document.body) && anchor?.isConnected) anchor.focus();
  }, 30);
  return ok;
}

let queue: Promise<unknown> = Promise.resolve();
const pending = new Map<string, Promise<boolean>>();

/**
 * Asks once about all of `ids` (from externalsOf) being called into `taskIds` (none = a task being
 * created); true = go on. Questions wait for each other — a newer confirmation would cancel the
 * open one — and the same question asked twice (a double click) is one.
 */
export function confirmExternals(workspaceId: string, boardId: string, ids: readonly string[], taskIds: readonly string[]): Promise<boolean> {
  if (!ids.length) return Promise.resolve(true);
  const key = [boardId, ...taskIds, '|', ...ids].join(' ');
  const same = pending.get(key);
  if (same) return same;
  const p = queue.then(() => ask(workspaceId, boardId, ids, taskIds)).finally(() => pending.delete(key));
  queue = p.catch(() => undefined);
  pending.set(key, p);
  return p;
}
