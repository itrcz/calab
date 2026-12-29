import { WorkspaceRole, type Role, type Task, type Workspace, type WorkspaceMember } from '@calaba/protocol';
import { t } from '../../i18n';
import { mentionTargets, parseMarkdown } from '../markdown/parse';

/*
 * «Не сотрудник» (ADR-0199, CBF-345): an employee is the workspace owner or a member who holds the
 * role chosen in the workspace settings (Workspace.employee_role_id). Others are marked in the people pickers of
 * tasks, and calling them into a task asks first (services/externals.ts). Not a permission: the
 * server lets the same people be added. Pure helpers.
 */

type Member = Pick<WorkspaceMember, 'role' | 'roleIds' | 'user'>;

/**
 * The workspace's employee role, or '' while the feature is off: not set, or the role is gone
 * (ROLE_DELETE comes just before the WORKSPACE_UPDATE that empties the setting).
 */
export function employeeRole(entry: { ws: Pick<Workspace, 'employeeRoleId'>; roles: readonly Pick<Role, 'id'>[] } | undefined): string {
  const id = entry?.ws.employeeRoleId;
  return id && entry.roles.some((r) => r.id === id) ? id : '';
}

/** A person who is not an employee. Nobody while no role is chosen; a bot is not a person; the owner always is an employee (admins are not exempt), a guest never. */
export function isExternal(m: Member | undefined, employeeRoleId: string): boolean {
  if (!employeeRoleId || !m?.user || m.user.isBot) return false;
  if (m.role === WorkspaceRole.OWNER) return false;
  return m.role === WorkspaceRole.GUEST || !m.roleIds.includes(employeeRoleId);
}

/** The picker row's mark (Choice.external). */
export function externalChoice(m: Member | undefined, employeeRoleId: string): { external?: string } {
  return isExternal(m, employeeRoleId) ? { external: t('boards.external.mark') } : {};
}

/** The people a text calls by @ (as the server reads it: not in code). */
export function mentionedIds(text: string): string[] {
  return text.includes('@') ? mentionTargets(parseMarkdown(text)).users : [];
}

/** The card is already open to this person, whatever the board gives them (ADR-0076 §2). */
export function onCard(task: Pick<Task, 'assignees' | 'approvers' | 'watcherIds'>, userId: string): boolean {
  return task.watcherIds.includes(userId) || task.assignees.some((a) => a.userId === userId) || task.approvers.some((a) => a.userId === userId);
}

/**
 * `next` was made from `before`; while the question was open the list became `now`. The answer is
 * applied to `now`: what others added or removed meanwhile stays so.
 */
export function rebase<T>(before: readonly T[], now: readonly T[], next: readonly T[], idOf: (x: T) => string): T[] {
  const had = new Set(before.map(idOf));
  const has = new Set(now.map(idOf));
  const want = new Set(next.map(idOf));
  return [...next.filter((x) => !had.has(idOf(x)) || has.has(idOf(x))), ...now.filter((x) => !had.has(idOf(x)) && !want.has(idOf(x)))];
}
