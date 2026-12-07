import { create } from '@bufbuild/protobuf';
import { RoleSchema, UserSchema, WorkspaceMemberSchema, WorkspaceRole } from '@calaba/protocol';
import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
vi.stubGlobal('window', globalThis);

const { ApiError } = await import('../../lib/api/client');
const calls: Array<{ userId: string; roleIds: string[] }> = [];
const setMemberRoles = vi.fn((_ws: string, userId: string, roleIds: readonly string[]) => {
  calls.push({ userId, roleIds: [...roleIds] });
  if (userId === 'boss') return Promise.reject(new ApiError('ERROR_CODE_FORBIDDEN', 'no', 403));
  return Promise.resolve({ member: undefined });
});
vi.mock('../../lib/api/endpoints', () => ({ api: { workspaces: { setMemberRoles: (...a: [string, string, readonly string[]]) => setMemberRoles(...a) } } }));
vi.mock('../../stores/toasts', () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock('../../platform', () => ({ platform: { kind: 'web', app: { log: () => undefined } } }));

const { assignRoleToMany } = await import('./actions');
const { useWorkspaces } = await import('../../stores/workspaces');
const { t } = await import('../../i18n');

const WS = 'w1';
const design = create(RoleSchema, { id: 'design', workspaceId: WS, name: 'Дизайн', position: 2 });
const memberRole = create(RoleSchema, { id: 'member', workspaceId: WS, name: 'member', position: 1, builtin: WorkspaceRole.MEMBER });
const member = (id: string, roleIds: string[]) => create(WorkspaceMemberSchema, { user: create(UserSchema, { id, displayName: id }), role: WorkspaceRole.MEMBER, roleIds });

describe('assignRoleToMany (CBF-260)', () => {
  it('one request per member with its complete role set; a refusal does not stop the others', async () => {
    useWorkspaces.setState({
      byId: {
        [WS]: { ws: { id: WS }, role: WorkspaceRole.OWNER, roles: [design, memberRole], members: { a: member('a', ['member']), boss: member('boss', ['member']), c: member('c', ['member']) }, badges: {}, backgrounds: {}, voice: {}, departments: [] },
      } as never,
    });
    const res = await assignRoleToMany(WS, design, ['a', 'boss', 'c']);
    expect(res.ok.sort()).toEqual(['a', 'c']);
    expect(res.failed.map((f) => f.userId)).toEqual(['boss']);
    expect(res.failed[0]?.error).toBe(t('people.err.forbidden'));
    expect(calls.map((c) => c.userId).sort()).toEqual(['a', 'boss', 'c']);
    for (const c of calls) expect(c.roleIds.sort()).toEqual(['design', 'member']);
  });
});
