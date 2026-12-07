import { computeMemberBoardPermissions, isTaskAuthor, taskPermissions, Permission, WorkspaceRole, type Board, type Role, type Task, type WorkspaceMember } from '@calaba/protocol';
import { t } from '../../i18n';
import { myBotIds } from '../../stores/bots';
import { ownerSeesPrivate } from '../permissions';
import { rolesOfMember } from '../roles';

/**
 * Task-scoped access (ADR-0059 §5, ADR-0076). A board the viewer sees only through cards (assignee,
 * approver or watcher) arrives with `permissions = 0n` and `taskScoped = true`: zero bits do NOT mean hidden.
 * Create-only (ADR-0115): `taskScoped` with `permissions = CREATE_TASKS` — creates, sees own cards.
 */
export function boardVisible(b: Pick<Board, 'permissions' | 'taskScoped' | 'archivedAt'> | undefined): boolean {
  if (!b || b.archivedAt) return false;
  return b.permissions !== 0n || b.taskScoped;
}

/**
 * The viewer's bits on one task: the single helper behind the task panel, the card menus, the
 * hotkeys and the bulk actions (a viewer of the board keeps the board's bits; a scoped viewer gets
 * assignee / approver / watcher bits of the card, taskPermissions in @calaba/protocol).
 */
export function taskBits(board: Pick<Board, 'permissions' | 'taskScoped'> | undefined, task: Pick<Task, 'assignees' | 'approvers' | 'watcherIds' | 'archivedAt' | 'createdBy'>, me: string): bigint {
  return board ? taskPermissions(board, task, me, myBotIds()) : 0n;
}

/**
 * The viewer counts as the task's author: they created it, or a bot they own did (isTaskAuthor,
 * ADR-0151; the bots from READY.my_bot_ids). Every author rule of the client goes through it.
 */
export const taskAuthor = (task: Pick<Task, 'createdBy'>, me: string): boolean => isTaskAuthor(task, me, myBotIds());

/** The viewer sees the board only through their cards: no creating, no board settings, no view editing, no bulk. */
export const boardScoped = (b: Pick<Board, 'taskScoped'> | undefined): boolean => !!b?.taskScoped;

const VIEW_BOARD = BigInt(Permission.VIEW_BOARD);
const MANAGE_BOARD = BigInt(Permission.MANAGE_BOARD);

type AccessBoard = Pick<Board, 'permissionOverrides' | 'isPrivate' | 'restricted' | 'workspaceId' | 'createdBy'>;
type AccessMember = Pick<WorkspaceMember, 'role' | 'roleIds' | 'user'>;

/** A member's effective bits on the board (the shared computePermissions; needs the board's overrides). */
function memberBoardBits(board: AccessBoard, roles: readonly Role[], m: AccessMember, seesPrivate = ownerSeesPrivate(board.workspaceId)): bigint {
  return computeMemberBoardPermissions(
    rolesOfMember(roles, m),
    m.user?.id ?? '',
    board.permissionOverrides,
    board.isPrivate,
    m.role === WorkspaceRole.GUEST,
    board.restricted,
    m.role === WorkspaceRole.OWNER,
    seesPrivate,
    board.createdBy,
  );
}

/**
 * Whether a member's roles let them view the board (overrides, privacy, owner rules). Shared by the
 * pickers and the task-comment @-mention list. Needs `permissionOverrides`, which a task-scoped
 * viewer does not get (boards.ScopedForm).
 */
export function memberSeesBoard(board: AccessBoard, roles: readonly Role[], m: AccessMember): boolean {
  return (memberBoardBits(board, roles, m) & VIEW_BOARD) !== 0n;
}

/**
 * CBF-266 «whom to ask»: the people who can change the board's access — members whose effective
 * bits hold MANAGE_BOARD, by the same function as the server. Guests never do; bots are left out
 * (nobody asks a bot). The creator first, then the workspace owner, then by name. Only for a board
 * that carries its overrides (not task-scoped): without them the answer would be a guess.
 * `seesPrivate`: Workspace.ownerSeesPrivate (a reactive caller passes its own value).
 */
export function boardManagers<M extends AccessMember & Pick<WorkspaceMember, 'nickname'>>(
  board: AccessBoard,
  roles: readonly Role[],
  members: readonly M[],
  seesPrivate = ownerSeesPrivate(board.workspaceId),
): M[] {
  const rank = (m: M): number => (m.user?.id === board.createdBy ? 0 : m.role === WorkspaceRole.OWNER ? 1 : 2);
  const name = (m: M): string => m.nickname || m.user?.displayName || '';
  return members
    .filter((m) => m.user && !m.user.isBot && m.role !== WorkspaceRole.GUEST && (memberBoardBits(board, roles, m, seesPrivate) & MANAGE_BOARD) !== 0n)
    .sort((a, b) => rank(a) - rank(b) || name(a).localeCompare(name(b)));
}

/**
 * Who a task comment may @-mention (a task room's access derives from its board, ADR-0042): members
 * who view the board. Without the board's overrides (board not loaded yet, or viewer lacks MANAGE_BOARD) nobody is excluded
 * by guesswork except guests; the server filters the notifications anyway.
 */
export function mentionableOnBoard(
  board: Pick<Board, 'permissions' | 'permissionOverrides' | 'isPrivate' | 'restricted' | 'workspaceId' | 'createdBy'> | undefined,
  roles: readonly Role[],
  m: Pick<WorkspaceMember, 'role' | 'roleIds' | 'user'>,
): boolean {
  if (!board || (board.permissions & MANAGE_BOARD) === 0n) return m.role !== WorkspaceRole.GUEST;
  return memberSeesBoard(board, roles, m);
}

/**
 * How the assignee / approver / watcher pickers treat a member (ADR-0059 §5, ADR-0076 §7):
 * `hidden` (guest, or a bot that does not see the board), `ok` (sees the board), `card` (does not
 * see it: gets only this task, caption «увидит только эту задачу» — restricted boards too).
 */
export type PickerAccess = 'hidden' | 'ok' | 'card';

export function pickerAccess(
  board: Pick<Board, 'permissionOverrides' | 'isPrivate' | 'restricted' | 'permissions' | 'workspaceId' | 'createdBy'> | undefined,
  roles: readonly Role[],
  m: Pick<WorkspaceMember, 'role' | 'roleIds' | 'user'>,
): PickerAccess {
  if (m.role === WorkspaceRole.GUEST) return 'hidden';
  // The server sends permissionOverrides only to viewers with MANAGE_BOARD: without them nobody's
  // access is known, so no guessing (no captions, nothing disabled; the server validates, 422 → toast).
  if (!board || (board.permissions & MANAGE_BOARD) === 0n) return 'ok';
  const sees = memberSeesBoard(board, roles, m);
  if (sees) return 'ok';
  return m.user?.isBot ? 'hidden' : 'card';
}

/** The picker row's caption for a member's access (ADR-0059 §5, ADR-0076 §7). */
export function accessChoice(a: PickerAccess | undefined): { caption?: string; title?: string } {
  return a === 'card' ? { caption: t('boards.cardOnly'), title: t('boards.cardOnlyHint') } : {};
}
