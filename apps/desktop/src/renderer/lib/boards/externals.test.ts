import { create } from '@bufbuild/protobuf';
import { RoleSchema, TaskSchema, UserSchema, WorkspaceMemberSchema, WorkspaceRole, WorkspaceSchema, type WorkspaceMember } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { employeeRole, externalChoice, isExternal, mentionedIds, onCard, rebase } from './externals';

const STAFF = 'r-staff';
const member = (roleIds: string[], p: { role?: WorkspaceRole; isBot?: boolean } = {}): WorkspaceMember =>
  create(WorkspaceMemberSchema, { role: p.role ?? WorkspaceRole.MEMBER, roleIds, user: create(UserSchema, { id: 'u', isBot: p.isBot ?? false }) });

describe('employeeRole (ADR-0199)', () => {
  const entry = (employeeRoleId: string) => ({ ws: create(WorkspaceSchema, { employeeRoleId }), roles: [create(RoleSchema, { id: STAFF })] });
  it('is the chosen role while it exists', () => {
    expect(employeeRole(entry(STAFF))).toBe(STAFF);
    expect(employeeRole(entry(''))).toBe('');
    expect(employeeRole(entry('r-deleted'))).toBe('');
    expect(employeeRole(undefined)).toBe('');
  });
});

describe('isExternal', () => {
  it.each([
    ['holds the role among others', member(['r-member', STAFF]), STAFF, false],
    ['another company role only', member(['r-member', 'r-mts']), STAFF, true],
    ['the owner without the role', member(['r-owner'], { role: WorkspaceRole.OWNER }), STAFF, false],
    ['the owner with the role', member(['r-owner', STAFF], { role: WorkspaceRole.OWNER }), STAFF, false],
    ['an admin without the role', member(['r-admin'], { role: WorkspaceRole.ADMIN }), STAFF, true],
    ['a guest, even with the role', member([STAFF], { role: WorkspaceRole.GUEST }), STAFF, true],
    ['a bot is not a person', member([], { isBot: true }), STAFF, false],
    ['nobody while the role is not set', member([]), '', false],
    ['an unknown member', undefined, STAFF, false],
  ])('%s', (_, m, role, want) => {
    expect(isExternal(m, role)).toBe(want);
    expect(!!externalChoice(m, role).external).toBe(want);
  });
});

describe('helpers of the question', () => {
  const A = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a01';
  it('mentionedIds reads @ outside code', () => {
    expect(mentionedIds(`@${A} гляньте`)).toEqual([A]);
    expect(mentionedIds(`\`@${A}\``)).toEqual([]);
    expect(mentionedIds('без упоминаний')).toEqual([]);
  });
  it('onCard: assignee, approver or watcher', () => {
    const t = create(TaskSchema, { assignees: [{ userId: 'a' }], approvers: [{ userId: 'b' }], watcherIds: ['c'] });
    expect(['a', 'b', 'c', 'd'].map((u) => onCard(t, u))).toEqual([true, true, true, false]);
  });
  it('rebase keeps what others changed while the question was open', () => {
    const id = (x: string): string => x;
    expect(rebase(['a', 'b'], ['a', 'b'], ['a', 'b', 'x'], id)).toEqual(['a', 'b', 'x']);
    expect(rebase(['a', 'b'], ['b', 'c'], ['a', 'b', 'x'], id)).toEqual(['b', 'x', 'c']);
    expect(rebase(['a'], ['a', 'x'], ['a', 'x'], id)).toEqual(['a', 'x']);
    // «Заменить»: a gives the place to x.
    expect(rebase(['a', 'b'], ['a', 'b'], ['x', 'b'], id)).toEqual(['x', 'b']);
  });
});
