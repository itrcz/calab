import { PERMISSION_BITS, RoomType, WorkspaceRole, computeMemberRoomPermissions, roomScope, type PermissionName, type Role, type RoleBits, type Room, type RoomPermissionOverride, type WorkspaceMember } from '@calaba/protocol';
import { isGuestOnly, ownerSeesPrivate, ROOM_EDITABLE, VOICE_ONLY } from './permissions';
import { rolesOfMember } from './roles';

/*
 * CBF-309: the read-only «Доступ» of a room — what every viewer of a text / voice room may see of
 * who holds which rights (they already have Room.permission_overrides; the server stays as is: PUT
 * needs MANAGE_ROOM). Pure helpers, so the gating and the guest rule are unit-tested.
 */

const MANAGE_ROOM = PERMISSION_BITS.MANAGE_ROOM;

type Person = Pick<WorkspaceMember, 'role' | 'roleIds' | 'user' | 'nickname'>;

/** A room that has an access view: a text or voice room (never a DM or the notes shelf). */
export const hasAccessView = (room: Pick<Room, 'type'> | undefined): boolean => room?.type === RoomType.TEXT || room?.type === RoomType.VOICE;

/**
 * «Доступ» is offered to a viewer who does not manage the room (managers have its settings): any
 * member of a text / voice room, guests included (they get the reduced view, `showsRules`).
 */
export const mayOpenAccessView = (room: Pick<Room, 'type'> | undefined, manage: boolean): boolean => !manage && hasAccessView(room);

/** The list of roles and people with rules is not for guests (the same rule as boards): level, creator, whom to ask only. */
export const showsRules = (roles: readonly RoleBits[] | undefined): boolean => !isGuestOnly(roles);

/**
 * «Whom to ask»: the members who can change the room's access — MANAGE_ROOM by the shared
 * computePermissions, plus the creator of a temporary room (ADR-0044). Guests and bots are left
 * out; the creator first, then the workspace owner, then by name. Empty → the caller stays generic.
 */
export function roomManagers<M extends Person>(room: Room, roles: readonly Role[], members: readonly M[], seesPrivate = ownerSeesPrivate(room.workspaceId)): M[] {
  const rank = (m: M): number => (m.user?.id === room.createdBy ? 0 : m.role === WorkspaceRole.OWNER ? 1 : 2);
  const name = (m: M): string => m.nickname || m.user?.displayName || '';
  const scope = roomScope(room);
  return members
    .filter((m) => {
      if (!m.user || m.user.isBot || m.role === WorkspaceRole.GUEST) return false;
      if (room.expiresAt && room.createdBy === m.user.id) return true;
      const bits = computeMemberRoomPermissions(rolesOfMember(roles, m), m.user.id, room.permissionOverrides, room.restricted, m.role === WorkspaceRole.OWNER, scope, seesPrivate);
      return (bits & MANAGE_ROOM) !== 0n;
    })
    .sort((a, b) => rank(a) - rank(b) || name(a).localeCompare(name(b)));
}

/** The overrides that carry a rule — the targets the read-only view lists (the rest is the workspace default). */
export function ruledOverrides(room: Pick<Room, 'permissionOverrides'>): RoomPermissionOverride[] {
  return room.permissionOverrides.filter((o) => o.allow !== 0n || o.deny !== 0n);
}

/** The rights a room shows (a text room has no voice rights), as the editor lists them. */
export function visibleRoomBits(room: Pick<Room, 'type'>): PermissionName[] {
  return ROOM_EDITABLE.filter((n) => room.type === RoomType.VOICE || !VOICE_ONLY.has(n));
}
