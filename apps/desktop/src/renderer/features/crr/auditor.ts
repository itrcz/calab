import { CONVERSATION_BITS, type Role } from '@calaba/protocol';
import { t } from '../../i18n';
import { api } from '../../lib/api/endpoints';
import { isCustomRole, sortRoles, uniqueRoleName } from '../../lib/roles';
import { useWorkspaces } from '../../stores/workspaces';

/**
 * The role «Аудитор записей» (ADR-0181 §6.4: an ordinary role with VIEW_CONVERSATIONS, not a
 * built-in): the first custom role carrying the bit, or a new one with that name.
 */
export async function ensureAuditorRole(workspaceId: string): Promise<Role | undefined> {
  const roles = useWorkspaces.getState().byId[workspaceId]?.roles ?? [];
  const have = sortRoles(roles.filter(isCustomRole)).find((r) => (r.permissions & CONVERSATION_BITS.VIEW) !== 0n);
  if (have) return have;
  const r = await api.roles.create(workspaceId, { name: uniqueRoleName(t('crr.auditorName'), roles), color: 0x8e8e93, permissions: CONVERSATION_BITS.VIEW, mentionable: false });
  if (r.role) useWorkspaces.getState().upsertRole(r.role);
  return r.role;
}
