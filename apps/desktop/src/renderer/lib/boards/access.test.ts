import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { PERMISSION_BITS, PermissionTargetType, RoomPermissionOverrideSchema, TaskApproverSchema, TaskAssigneeSchema, TaskSchema, UserSchema, WorkspaceMemberSchema, WorkspaceRole, BoardSchema, type Board, type Task } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { setOwnerSeesPrivate } from '../permissions';
import { legacyRoles } from '../roles';
import {
  BOARD_LEVELS,
  addedOverride,
  beforePrivate,
  accessChoice,
  boardLevelOf,
  boardManagers,
  boardScoped,
  boardVisible,
  levelBits,
  mayReplaceOverride,
  memberBoardLevelBits,
  mentionableOnBoard,
  overrideListed,
  pickerAccess,
  replaceOverride,
  rightsOverride,
  roleBoardLevelBits,
  taskBits,
  withDrafts,
} from './access';

// ADR-0059 §2 / §5, ADR-0076: the client mirrors taskPermissions; the picker follows computeMemberBoardPermissions.
const VIEW = PERMISSION_BITS.VIEW_BOARD;
const CREATE = PERMISSION_BITS.CREATE_TASKS;
const EDIT = PERMISSION_BITS.EDIT_TASKS;

const board = (p: Partial<Pick<Board, 'permissions' | 'taskScoped' | 'archivedAt' | 'isPrivate' | 'restricted'>> = {}): Board => create(BoardSchema, { id: 'b', ...p });
const task = (p: { assignees?: string[]; approvers?: string[]; watchers?: string[]; archived?: boolean } = {}): Task =>
  create(TaskSchema, {
    id: 't',
    assignees: (p.assignees ?? []).map((userId) => create(TaskAssigneeSchema, { userId })),
    approvers: (p.approvers ?? []).map((userId) => create(TaskApproverSchema, { userId })),
    watcherIds: p.watchers ?? [],
    ...(p.archived ? { archivedAt: timestampFromMs(1000) } : {}),
  });

describe('boardVisible', () => {
  it.each([
    ['a full viewer', board({ permissions: VIEW | CREATE }), true],
    ['a scoped viewer (permissions 0, taskScoped)', board({ permissions: 0n, taskScoped: true }), true],
    ['no bits, not scoped', board({ permissions: 0n }), false],
    ['archived', board({ permissions: VIEW, archivedAt: timestampFromMs(1000) }), false],
    ['archived and scoped', board({ taskScoped: true, archivedAt: timestampFromMs(1000) }), false],
  ])('%s', (_, b, want) => expect(boardVisible(b)).toBe(want));

  it('an unknown board is not visible', () => expect(boardVisible(undefined)).toBe(false));
  it('boardScoped follows Board.taskScoped', () => {
    expect(boardScoped(board({ taskScoped: true }))).toBe(true);
    expect(boardScoped(board())).toBe(false);
    expect(boardScoped(undefined)).toBe(false);
  });
});

describe('taskBits (the table of taskPermissions)', () => {
  const me = 'me';
  it('a board viewer keeps the board bits whatever the task', () => {
    const b = board({ permissions: VIEW | EDIT });
    expect(taskBits(b, task(), me)).toBe(VIEW | EDIT);
    expect(taskBits(b, task({ approvers: [me] }), me)).toBe(VIEW | EDIT);
  });
  it('a scoped assignee: VIEW_BOARD | CREATE_TASKS', () => {
    expect(taskBits(board({ taskScoped: true }), task({ assignees: [me] }), me)).toBe(VIEW | CREATE);
  });
  it('a scoped approver: VIEW_BOARD only', () => {
    expect(taskBits(board({ taskScoped: true }), task({ approvers: [me] }), me)).toBe(VIEW);
  });
  it('a scoped watcher: VIEW_BOARD only (ADR-0076)', () => {
    expect(taskBits(board({ taskScoped: true }), task({ watchers: ['other', me] }), me)).toBe(VIEW);
    expect(taskBits(board({ taskScoped: true }), task({ watchers: [me], archived: true }), me)).toBe(0n);
    expect(taskBits(board(), task({ watchers: [me] }), me)).toBe(0n);
  });
  it('an assignee wins over an approver role on the same card', () => {
    expect(taskBits(board({ taskScoped: true }), task({ assignees: [me], approvers: [me] }), me)).toBe(VIEW | CREATE);
  });
  it('a scoped viewer on a card he is not invited to, or an archived one: nothing', () => {
    expect(taskBits(board({ taskScoped: true }), task({ assignees: ['other'] }), me)).toBe(0n);
    expect(taskBits(board({ taskScoped: true }), task({ assignees: [me], archived: true }), me)).toBe(0n);
  });
  it('no bits and not scoped: nothing; an unknown board: nothing', () => {
    expect(taskBits(board(), task({ assignees: [me] }), me)).toBe(0n);
    expect(taskBits(undefined, task({ assignees: [me] }), me)).toBe(0n);
  });
});

describe('pickerAccess / accessChoice (the assignee and approver pickers)', () => {
  const roles = legacyRoles('w');
  const member = (role: WorkspaceRole, isBot = false) => create(WorkspaceMemberSchema, { role, user: create(UserSchema, { id: 'u', isBot }) });
  const MANAGE = PERMISSION_BITS.MANAGE_BOARD;
  // The viewer holds MANAGE_BOARD, so the board carries permissionOverrides.
  const publicBoard = board({ permissions: VIEW | MANAGE });
  const privateBoard = board({ permissions: VIEW | MANAGE, isPrivate: true });
  const closedBoard = board({ permissions: VIEW | MANAGE, isPrivate: true, restricted: true });

  it('a member who sees the board: plain row', () => {
    expect(pickerAccess(publicBoard, roles, member(WorkspaceRole.MEMBER))).toBe('ok');
    expect(accessChoice('ok')).toEqual({});
  });
  it('a member without VIEW_BOARD on a private board: «увидит только эту задачу»', () => {
    const a = pickerAccess(privateBoard, roles, member(WorkspaceRole.MEMBER));
    expect(a).toBe('card');
    expect(accessChoice(a).outsider).toBeTruthy();
  });
  it('a restricted board opens by card too (ADR-0076): the same mark, nothing disabled', () => {
    const a = pickerAccess(closedBoard, roles, member(WorkspaceRole.MEMBER));
    expect(a).toBe('card');
    expect(accessChoice(a)).toEqual(accessChoice('card'));
    expect(pickerAccess(closedBoard, roles, member(WorkspaceRole.MEMBER, true))).toBe('hidden');
  });
  it('the owner sees a private board only with «Владелец видит приватное» (addendum 2026-10-14)', () => {
    expect(pickerAccess(closedBoard, roles, member(WorkspaceRole.OWNER))).toBe('card');
    const wsBoard = { ...closedBoard, workspaceId: 'w-owner-sees' };
    setOwnerSeesPrivate('w-owner-sees', true);
    expect(pickerAccess(wsBoard, roles, member(WorkspaceRole.OWNER))).toBe('ok');
    expect(pickerAccess(wsBoard, roles, member(WorkspaceRole.ADMIN))).toBe('card');
    setOwnerSeesPrivate('w-owner-sees', false);
  });
  it('the creator of a private board sees it', () => {
    expect(pickerAccess({ ...closedBoard, createdBy: 'u' }, roles, member(WorkspaceRole.MEMBER))).toBe('ok');
  });
  it('guests are never listed; a bot only when it sees the board', () => {
    expect(pickerAccess(publicBoard, roles, member(WorkspaceRole.GUEST))).toBe('hidden');
    expect(pickerAccess(publicBoard, roles, member(WorkspaceRole.MEMBER, true))).toBe('ok');
    expect(pickerAccess(privateBoard, roles, member(WorkspaceRole.MEMBER, true))).toBe('hidden');
  });
  it('an unknown board changes nothing (the pre-ADR-0059 list)', () => {
    expect(pickerAccess(undefined, roles, member(WorkspaceRole.MEMBER))).toBe('ok');
  });
  it('without MANAGE_BOARD (no permissionOverrides sent) nothing is guessed: no caption, nothing disabled', () => {
    for (const b of [board({ permissions: VIEW, isPrivate: true }), board({ permissions: VIEW, isPrivate: true, restricted: true }), board({ permissions: 0n, taskScoped: true, isPrivate: true })]) {
      expect(pickerAccess(b, roles, member(WorkspaceRole.MEMBER))).toBe('ok');
    }
    expect(pickerAccess(board({ permissions: VIEW }), roles, member(WorkspaceRole.GUEST))).toBe('hidden');
  });
});

describe('mentionableOnBoard (task comment @-mentions)', () => {
  const roles = legacyRoles('w');
  const member = (role: WorkspaceRole) => create(WorkspaceMemberSchema, { role, user: create(UserSchema, { id: 'u' }) });
  const MANAGE = PERMISSION_BITS.MANAGE_BOARD;
  it('board not loaded yet: everyone but guests', () => {
    expect(mentionableOnBoard(undefined, roles, member(WorkspaceRole.MEMBER))).toBe(true);
    expect(mentionableOnBoard(undefined, roles, member(WorkspaceRole.GUEST))).toBe(false);
  });
  it('a manager sees the overrides: members of a public board yes, of a private board no', () => {
    expect(mentionableOnBoard(board({ permissions: VIEW | MANAGE }), roles, member(WorkspaceRole.MEMBER))).toBe(true);
    expect(mentionableOnBoard(board({ permissions: VIEW | MANAGE, isPrivate: true }), roles, member(WorkspaceRole.MEMBER))).toBe(false);
  });
  it('without overrides (no MANAGE_BOARD) everyone but guests', () => {
    expect(mentionableOnBoard(board({ permissions: VIEW }), roles, member(WorkspaceRole.MEMBER))).toBe(true);
    expect(mentionableOnBoard(board({ permissions: VIEW }), roles, member(WorkspaceRole.GUEST))).toBe(false);
  });
});

// CBF-266: «whom to ask» in the read-only «Доступ» — the members whose effective bits hold MANAGE_BOARD.
describe('boardManagers', () => {
  const roles = legacyRoles('w');
  const MANAGE = PERMISSION_BITS.MANAGE_BOARD;
  const m = (id: string, role: WorkspaceRole, p: { isBot?: boolean; nickname?: string } = {}) =>
    create(WorkspaceMemberSchema, { role, nickname: p.nickname ?? '', user: create(UserSchema, { id, displayName: id, isBot: p.isBot ?? false }) });
  const ov = (targetId: string, allow: bigint, deny = 0n, targetType = PermissionTargetType.USER) => create(RoomPermissionOverrideSchema, { targetType, targetId, allow, deny });
  const people = [m('zed', WorkspaceRole.MEMBER), m('own', WorkspaceRole.OWNER), m('adm', WorkspaceRole.ADMIN), m('amy', WorkspaceRole.MEMBER), m('bot', WorkspaceRole.ADMIN, { isBot: true }), m('gst', WorkspaceRole.GUEST)];
  const ids = (b: Board): string[] => boardManagers(b, roles, people).map((x) => x.user?.id ?? '');

  it('a public board: the owner and admins, plus a member given the bit; no bots, no guests', () => {
    expect(ids(board())).toEqual(['own', 'adm']);
    const b = create(BoardSchema, { id: 'b', createdBy: 'zed', permissionOverrides: [ov('zed', VIEW | MANAGE), ov('gst', VIEW | MANAGE), ov('bot', VIEW | MANAGE)] });
    expect(ids(b)).toEqual(['zed', 'own', 'adm']);
  });
  it('a personal allow adds a member; a deny for someone without the bit changes nothing', () => {
    const b = create(BoardSchema, { id: 'b', permissionOverrides: [ov('amy', MANAGE), ov('zed', 0n, MANAGE)] });
    expect(ids(b)).toEqual(['own', 'adm', 'amy']);
  });
  it('a private board: only those let in with the bit — admins and the owner are plain members', () => {
    const b = create(BoardSchema, { id: 'b', isPrivate: true, createdBy: 'amy', permissionOverrides: [ov('amy', VIEW | MANAGE), ov('zed', VIEW)] });
    expect(ids(b)).toEqual(['amy']);
    const ws = create(BoardSchema, { ...b, workspaceId: 'w-managers-sees' });
    setOwnerSeesPrivate('w-managers-sees', true);
    expect(ids(ws)).toEqual(['amy', 'own']);
    setOwnerSeesPrivate('w-managers-sees', false);
  });
  it('nobody left (the creator gone, the owner does not see private): empty — the caller stays generic', () => {
    expect(ids(create(BoardSchema, { id: 'b', isPrivate: true, createdBy: 'gone', permissionOverrides: [ov('zed', VIEW)] }))).toEqual([]);
  });
});

describe('«Доступ»: one level per target', () => {
  const MANAGE = PERMISSION_BITS.MANAGE_BOARD;
  const all = VIEW | CREATE | EDIT | MANAGE;
  const roles = legacyRoles('w');
  const base = roles.find((r) => r.builtin === WorkspaceRole.MEMBER);
  if (!base) throw new Error('member role');
  const custom = { ...base, id: 'dev', name: 'dev', builtin: WorkspaceRole.UNSPECIFIED, position: 5, permissions: 0n };
  const withDev = [...roles, custom];
  const someone = create(WorkspaceMemberSchema, { user: create(UserSchema, { id: 'u' }), role: WorkspaceRole.MEMBER, roleIds: [base.id, 'dev'] });
  const user = { targetType: PermissionTargetType.USER, targetId: 'u' };
  const role = (id: string) => ({ targetType: PermissionTargetType.ROLE, targetId: id });

  const lead = { ...custom, id: 'lead', name: 'lead', position: 6, permissions: EDIT | MANAGE };
  const all3 = [...withDev, lead];
  const both = create(WorkspaceMemberSchema, { user: create(UserSchema, { id: 'l' }), role: WorkspaceRole.MEMBER, roleIds: [base.id, 'dev', 'lead'] });
  const has = (b: Board, drafts: ReturnType<typeof rightsOverride>[], m = someone) => memberBoardLevelBits(withDrafts(b, drafts), all3, m);

  it.each([true, false])('a person gets exactly the picked level, whatever their roles give (private: %s)', (isPrivate) => {
    const b = board({ isPrivate });
    for (const l of BOARD_LEVELS) {
      const dev = rightsOverride(b, all3, [], role('dev'), levelBits('edit'));
      expect(boardLevelOf(has(b, [dev, rightsOverride(b, all3, [dev], user, levelBits(l))]))).toBe(l);
    }
  });

  it.each([true, false])('a role row reads back the picked level, also over a wider «Участник» (private: %s)', (isPrivate) => {
    const b = board({ isPrivate });
    const wide = rightsOverride(b, all3, [], role(base.id), levelBits('edit'));
    for (const l of BOARD_LEVELS) {
      const own = rightsOverride(b, all3, [], role(base.id), levelBits(l));
      expect(boardLevelOf(roleBoardLevelBits(withDrafts(b, [own]), all3, base.id))).toBe(l);
      const dev = rightsOverride(b, all3, [wide], role('dev'), levelBits(l));
      expect(boardLevelOf(roleBoardLevelBits(withDrafts(b, [wide, dev]), all3, 'dev'))).toBe(l);
    }
  });

  it('«Все участники» of a public board: the default stores nothing, and privacy still closes the board', () => {
    expect(rightsOverride(board(), all3, [], role(base.id), levelBits('create'))).toMatchObject({ allow: 0n, deny: 0n });
    const edit = rightsOverride(board(), all3, [], role(base.id), levelBits('edit'));
    expect(has(board({ isPrivate: true }), [edit]) & VIEW).toBe(0n);
  });

  it('a role level does not take from its members what another role gives them', () => {
    expect(has(board(), [rightsOverride(board(), all3, [], role('dev'), levelBits('create'))], both)).toBe(all);
    expect(has(board(), [rightsOverride(board(), all3, [], role(base.id), levelBits('create'))], both)).toBe(all);
  });

  it('a new level of «Участник» leaves the other roles at theirs', () => {
    const dev = rightsOverride(board(), all3, [], role('dev'), levelBits('create'));
    const next = replaceOverride(board(), all3, [dev], rightsOverride(board(), all3, [dev], role(base.id), levelBits('edit')));
    expect(boardLevelOf(roleBoardLevelBits(withDrafts(board(), next), all3, 'dev'))).toBe('create');
  });

  it('adding never demotes and never grants what the manager lacks', () => {
    const view = withDrafts(board(), []);
    const odd = { ...lead, permissions: MANAGE };
    const rs = [...withDev, odd];
    const now = roleBoardLevelBits(view, rs, 'lead');
    expect(boardLevelOf(now)).toBe('custom');
    const o = addedOverride(board(), rs, [], role('lead'), now, all);
    expect(roleBoardLevelBits(withDrafts(board(), [o]), rs, 'lead')).toBe(now);
    const b = board({ isPrivate: true });
    const p = addedOverride(b, all3, [], user, 0n, VIEW | MANAGE);
    expect(mayReplaceOverride(VIEW | MANAGE, undefined, p)).toBe(true);
    expect(has(b, [p]) & VIEW).toBe(VIEW);
  });

  it('making a board private first lifts my own denies of what the server grants me', () => {
    const o = rightsOverride(board(), all3, [], user, levelBits('own'));
    expect(beforePrivate([o], 'u')?.[0]?.deny).toBe(EDIT);
    expect(beforePrivate([o], 'other')).toBeNull();
  });

  it('only bits one holds are granted or taken back; an unknown combination is «custom»', () => {
    expect(mayReplaceOverride(VIEW | MANAGE, undefined, { allow: VIEW | CREATE })).toBe(false);
    expect(mayReplaceOverride(all, { allow: all }, undefined)).toBe(true);
    expect(boardLevelOf(VIEW | MANAGE)).toBe('custom');
  });

  it('a private board lists who is let in or shut out, not leftovers', () => {
    const b = board({ isPrivate: true });
    expect(overrideListed(b, { allow: EDIT, deny: 0n }, 0n)).toBe(false);
    expect(overrideListed(b, { allow: 0n, deny: VIEW }, 0n)).toBe(true);
    expect(overrideListed(b, { allow: VIEW, deny: 0n }, VIEW)).toBe(true);
  });
});
