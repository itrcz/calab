import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { PERMISSION_BITS, PermissionTargetType, RoomPermissionOverrideSchema, RoomSchema, RoomType, UserSchema, WorkspaceMemberSchema, WorkspaceRole, type Room } from '@calaba/protocol';
import { describe, expect, it } from 'vitest';
import { setOwnerSeesPrivate } from './permissions';
import { hasAccessView, mayOpenAccessView, roomManagers, ruledOverrides, showsRules, visibleRoomBits } from './roomAccess';
import { legacyRoles } from './roles';

// CBF-309: the read-only «Доступ» of a room — gating, whom to ask, the guest rule.
const MANAGE = PERMISSION_BITS.MANAGE_ROOM;
const VIEW = PERMISSION_BITS.VIEW_ROOM;
const roles = legacyRoles('w');
const room = (p: MessageInitShape<typeof RoomSchema> = {}): Room => create(RoomSchema, { id: 'r', workspaceId: 'w', type: RoomType.TEXT, ...p });
const ov = (targetId: string, allow: bigint, deny = 0n, targetType = PermissionTargetType.USER) => create(RoomPermissionOverrideSchema, { targetType, targetId, allow, deny });
const m = (id: string, role: WorkspaceRole, p: { isBot?: boolean } = {}) =>
  create(WorkspaceMemberSchema, { role, user: create(UserSchema, { id, displayName: id, isBot: p.isBot ?? false }) });

describe('access view gating', () => {
  it('text and voice rooms only, and only for who does not manage (managers have the settings)', () => {
    expect(hasAccessView(room())).toBe(true);
    expect(hasAccessView(room({ type: RoomType.VOICE }))).toBe(true);
    expect(hasAccessView(room({ type: RoomType.DM }))).toBe(false);
    expect(hasAccessView(room({ type: RoomType.NOTES }))).toBe(false);
    expect(hasAccessView(undefined)).toBe(false);
    expect(mayOpenAccessView(room(), false)).toBe(true);
    expect(mayOpenAccessView(room(), true)).toBe(false);
    expect(mayOpenAccessView(room({ type: RoomType.DM }), false)).toBe(false);
  });
  it('guest rule: no list of roles / people for a guest, nor for an unknown viewer', () => {
    const by = (b: WorkspaceRole) => roles.filter((r) => r.builtin === b);
    expect(showsRules(by(WorkspaceRole.GUEST))).toBe(false);
    expect(showsRules(undefined)).toBe(false);
    expect(showsRules(by(WorkspaceRole.MEMBER))).toBe(true);
    expect(showsRules([...by(WorkspaceRole.GUEST), ...by(WorkspaceRole.MEMBER)])).toBe(true);
  });
});

describe('roomManagers («whom to ask»)', () => {
  const people = [m('zed', WorkspaceRole.MEMBER), m('own', WorkspaceRole.OWNER), m('adm', WorkspaceRole.ADMIN), m('amy', WorkspaceRole.MEMBER), m('bot', WorkspaceRole.ADMIN, { isBot: true }), m('gst', WorkspaceRole.GUEST)];
  const ids = (r: Room): string[] => roomManagers(r, roles, people).map((x) => x.user?.id ?? '');

  it('a public room: the owner and admins, plus a member given MANAGE_ROOM; no bots, no guests', () => {
    expect(ids(room())).toEqual(['own', 'adm']);
    expect(ids(room({ createdBy: 'zed', permissionOverrides: [ov('zed', MANAGE), ov('gst', MANAGE), ov('bot', MANAGE)] }))).toEqual(['zed', 'own', 'adm']);
  });
  it('admins keep the right whatever the overrides say (ADMINISTRATOR); a deny on a member changes nothing', () => {
    expect(ids(room({ permissionOverrides: [ov('adm', 0n, MANAGE), ov('zed', 0n, MANAGE)] }))).toEqual(['own', 'adm']);
  });
  it('a private room: admins and the owner are plain members unless the owner sees private', () => {
    const r = room({ isPrivate: true, createdBy: 'amy', permissionOverrides: [ov('amy', VIEW | MANAGE), ov('zed', VIEW)] });
    expect(ids(r)).toEqual(['amy']);
    setOwnerSeesPrivate('w', true);
    expect(ids(r)).toEqual(['amy', 'own']);
    setOwnerSeesPrivate('w', false);
  });
  it('a temporary room: its creator manages it (not a guest)', () => {
    const r = room({ createdBy: 'zed', expiresAt: timestampFromMs(Date.now() + 3600_000) });
    expect(ids(r)).toEqual(['zed', 'own', 'adm']);
    expect(ids(room({ createdBy: 'gst', expiresAt: timestampFromMs(Date.now() + 3600_000) }))).toEqual(['own', 'adm']);
  });
  it('nobody resolvable: empty — the caller stays generic', () => {
    expect(roomManagers(room({ isPrivate: true, createdBy: 'gone' }), roles, people)).toEqual([]);
  });
});

describe('what the view lists', () => {
  it('only overrides with a rule', () => {
    const r = room({ permissionOverrides: [ov('zed', VIEW), ov('amy', 0n, 0n)] });
    expect(ruledOverrides(r).map((o) => o.targetId)).toEqual(['zed']);
  });
  it('a text room has no voice rights', () => {
    expect(visibleRoomBits(room())).not.toContain('SPEAK');
    expect(visibleRoomBits(room({ type: RoomType.VOICE }))).toContain('SPEAK');
  });
});
