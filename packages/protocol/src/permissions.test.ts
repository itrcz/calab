import { readFileSync } from 'node:fs';
import { create } from '@bufbuild/protobuf';
import { describe, expect, it } from 'vitest';
import { WorkspaceRole } from './gen/calaba/v1/permissions_pb.js';
import { PermissionTargetType, RoomPermissionOverrideSchema } from './gen/calaba/v1/room_pb.js';
import { TaskApproverSchema, TaskAssigneeSchema } from './gen/calaba/v1/boards_pb.js';
import { DiskPermissionEntrySchema } from './gen/calaba/v1/disk_pb.js';
import { WikiPermissionEntrySchema } from './gen/calaba/v1/wiki_pb.js';
import { CanvasPermissionEntrySchema } from './gen/calaba/v1/canvas_pb.js';
import { TimestampSchema } from '@bufbuild/protobuf/wkt';
import {
  ALL_PERMISSIONS,
  PERMISSION_BITS,
  ROLE_DEFAULTS,
  ROOM_ONLY_PERMISSIONS,
  BOARD_ONLY_PERMISSIONS,
  ROLES_V2_PERMISSIONS,
  WORKSPACE_ONLY_PERMISSIONS,
  taskPermissions,
  isMessageAuthor,
  isTaskAuthor,
  taskRoomPermissions,
  computeMemberBoardPermissions,
  computeMemberRoomPermissions,
  computePermissions,
  billingPermissions,
  planInactivePermissions,
  BILLING_BITS,
  CONVERSATION_BITS,
  ROOM_OVERRIDE_PERMISSIONS,
  BILLING_PERMISSIONS,
  DISK_BITS,
  DISK_PERMISSIONS,
  DISK_OVERRIDE_PERMISSIONS,
  diskItemPermissions,
  diskLevel,
  diskPermissions,
  treeItemPermissions,
  treeLevel,
  WIKI_BITS,
  CANVAS_BITS,
  CANVAS_PERMISSIONS,
  CANVAS_OVERRIDE_PERMISSIONS,
  canvasItemPermissions,
  canvasPermissions,
  canvasStructureAllowed,
  WIKI_PERMISSIONS,
  WIKI_OVERRIDE_PERMISSIONS,
  wikiPagePermissions,
  wikiPermissions,
  wikiStructureAllowed,
  roomScope,
  computeRoomPermissions,
  memberRoles,
  workspacePermissions,
  type OverrideBits,
} from './permissions.js';

interface Vector {
  name: string;
  role?: 'owner' | 'admin' | 'member' | 'guest';
  roomType?: 'dm';
  participant?: boolean;
  roleOverride?: { allow: number; deny: number };
  userOverride?: { allow: number; deny: number };
  // ADR-0026: the member's roles and the room's overrides by role id.
  roles?: { id: string; position: number; permissions: number }[];
  roleOverrides?: Record<string, { allow: number; deny: number }>;
  expectedWorkspace?: number;
  // ADR-0029: a restricted room and whether the member is the workspace owner.
  restricted?: boolean;
  owner?: boolean;
  // Addendum 2026-10-14: the workspace's «Владелец видит приватное».
  ownerSeesPrivate?: boolean;
  // ADR-0078: a private temporary room and whether the member created it.
  privateTemp?: boolean;
  creator?: boolean;
  // ADR-0181: the member is a guest (highest built-in role GUEST) / a bot.
  guest?: boolean;
  bot?: boolean;
  // ADR-0042: a board vector.
  board?: {
    private: boolean;
    guest?: boolean;
    restricted?: boolean;
    owner?: boolean;
    ownerSeesPrivate?: boolean;
    creator?: boolean;
  };
  // ADR-0042 / ADR-0058 §3: a task room vector (taskRoomPermissions from the board bits).
  taskRoom?: { board: number; archived: boolean; commentsOff: boolean };
  // ADR-0087: a billing vector (billingPermissions over the roles).
  billing?: { owner: boolean; guest: boolean };
  // ADR-0086 amendment: a restricted-mode vector (planInactivePermissions over computed bits).
  planInactive?: { bits: number };
  // ADR-0094: a disk item vector (diskItemPermissions over the chain, root's child first).
  disk?: TreeVector;
  // ADR-0096: a wiki page vector (wikiPagePermissions over the chain, the top-level page first;
  // structure: wikiStructureAllowed for the owner flag of the last level).
  wiki?: TreeVector & { structure: boolean };
  // ADR-0126: a canvas item vector (canvasItemPermissions over the chain, the top-level item
  // first; structure: canvasStructureAllowed for the owner flag of the last level).
  canvas?: TreeVector & { structure: boolean };
  expected: number;
}

interface TreeVector {
  guest?: boolean;
  owner?: boolean;
  ownerSeesPrivate?: boolean;
  chain: {
    restricted?: boolean;
    owner?: boolean;
    roleOverrides?: Record<string, { allow: number; deny: number }>;
    userOverride?: { allow: number; deny: number };
  }[];
}

const roles = {
  owner: WorkspaceRole.OWNER,
  admin: WorkspaceRole.ADMIN,
  member: WorkspaceRole.MEMBER,
  guest: WorkspaceRole.GUEST,
} as const;

const toOv = (o?: { allow: number; deny: number }): OverrideBits | undefined =>
  o ? { allow: BigInt(o.allow), deny: BigInt(o.deny) } : undefined;

// Shared with Go (apps/server/internal/perm). Keep both implementations in sync.
const vectors = JSON.parse(
  readFileSync(new URL('../../../proto/testdata/permissions.json', import.meta.url), 'utf8'),
) as Vector[];

const toRoles = (rs: NonNullable<Vector['roles']>) =>
  rs.map((r) => ({
    id: r.id,
    position: r.position,
    permissions: BigInt(r.permissions),
  }));

describe('computePermissions (shared vectors)', () => {
  for (const v of vectors) {
    it(v.name, () => {
      const tree = v.disk ?? v.wiki ?? v.canvas;
      if (tree) {
        const bits = v.disk ? DISK_BITS : v.wiki ? WIKI_BITS : CANVAS_BITS;
        const compute = v.disk ? diskItemPermissions : v.wiki ? wikiPagePermissions : canvasItemPermissions;
        const entrySchema = v.disk ? DiskPermissionEntrySchema : v.wiki ? WikiPermissionEntrySchema : CanvasPermissionEntrySchema;
        const roles = toRoles(v.roles ?? []);
        const opts = { guest: tree.guest ?? false, owner: tree.owner ?? false, ownerSeesPrivate: tree.ownerSeesPrivate ?? false };
        const chain = tree.chain.map((c) => ({
          restricted: c.restricted,
          owner: c.owner,
          roleOverrides: Object.fromEntries(
            Object.entries(c.roleOverrides ?? {}).map(([id, o]) => [id, toOv(o) as OverrideBits]),
          ),
          userOverride: toOv(c.userOverride),
        }));
        const got = compute(roles, chain, opts);
        expect(got).toBe(BigInt(v.expected));
        expect(treeItemPermissions(bits, roles, chain, opts)).toBe(BigInt(v.expected));
        // The stored form: entries of Disk/Wiki/CanvasPermissionsResponse and the node's owner.
        const stored = tree.chain.map((c) =>
          (v.disk ? diskLevel : treeLevel)(
            { restricted: c.restricted ?? false, ownerId: c.owner ? 'u1' : 'u2' },
            [
              ...Object.entries(c.roleOverrides ?? {}).map(([id, o]) =>
                create(entrySchema, {
                  targetType: PermissionTargetType.ROLE,
                  targetId: id,
                  allow: BigInt(o.allow),
                  deny: BigInt(o.deny),
                }),
              ),
              ...(c.userOverride
                ? [
                    create(entrySchema, {
                      targetType: PermissionTargetType.USER,
                      targetId: 'u1',
                      allow: BigInt(c.userOverride.allow),
                      deny: BigInt(c.userOverride.deny),
                    }),
                  ]
                : []),
            ],
            'u1',
          ),
        );
        expect(compute(roles, stored, opts)).toBe(BigInt(v.expected));
        if (v.wiki) {
          const owner = v.wiki.chain.at(-1)?.owner ?? false;
          expect(wikiStructureAllowed(got, owner)).toBe(v.wiki.structure);
        }
        if (v.canvas) {
          const owner = v.canvas.chain.at(-1)?.owner ?? false;
          expect(canvasStructureAllowed(got, owner)).toBe(v.canvas.structure);
        }
        return;
      }
      if (v.planInactive) {
        expect(planInactivePermissions(BigInt(v.planInactive.bits))).toBe(BigInt(v.expected));
        return;
      }
      if (v.billing) {
        expect(billingPermissions(toRoles(v.roles ?? []), v.billing)).toBe(BigInt(v.expected));
        return;
      }
      if (v.taskRoom) {
        expect(taskRoomPermissions(BigInt(v.taskRoom.board), v.taskRoom.archived, v.taskRoom.commentsOff)).toBe(
          BigInt(v.expected),
        );
        return;
      }
      if (v.board) {
        const roles = toRoles(v.roles ?? []);
        const roleOverrides = Object.fromEntries(
          Object.entries(v.roleOverrides ?? {}).map(([id, o]) => [id, toOv(o) as OverrideBits]),
        );
        expect(
          computePermissions({
            roles,
            roleOverrides,
            userOverride: toOv(v.userOverride),
            board: { ...v.board, private: v.board.private || (v.board.restricted ?? false) },
          }),
        ).toBe(BigInt(v.expected));
        const overrides = [
          ...Object.entries(v.roleOverrides ?? {}).map(([id, o]) =>
            create(RoomPermissionOverrideSchema, {
              targetType: PermissionTargetType.ROLE,
              targetId: id,
              allow: BigInt(o.allow),
              deny: BigInt(o.deny),
            }),
          ),
          ...(v.userOverride
            ? [
                create(RoomPermissionOverrideSchema, {
                  targetType: PermissionTargetType.USER,
                  targetId: 'u1',
                  allow: BigInt(v.userOverride.allow),
                  deny: BigInt(v.userOverride.deny),
                }),
              ]
            : []),
        ];
        expect(
          computeMemberBoardPermissions(
            roles,
            'u1',
            overrides,
            v.board.private,
            v.board.guest ?? false,
            v.board.restricted ?? false,
            v.board.owner ?? false,
            v.board.ownerSeesPrivate ?? false,
            v.board.creator ? 'u1' : 'u2',
          ),
        ).toBe(BigInt(v.expected));
        return;
      }
      if (v.roles) {
        // A guest is recognized by the built-in guest role (no member role among the roles).
        const roles = toRoles(v.roles).map((r) =>
          v.guest && r.id === 'guest' ? { ...r, builtin: WorkspaceRole.GUEST } : r,
        );
        const roleOverrides = Object.fromEntries(
          Object.entries(v.roleOverrides ?? {}).map(([id, o]) => [id, toOv(o) as OverrideBits]),
        );
        expect(
          computePermissions({
            roles,
            roleOverrides,
            userOverride: toOv(v.userOverride),
            restricted: v.restricted,
            owner: v.owner,
            ownerSeesPrivate: v.ownerSeesPrivate,
            privateTemp: v.privateTemp,
            creator: v.creator,
            guest: v.guest,
            bot: v.bot,
          }),
        ).toBe(BigInt(v.expected));
        // Clients compute their own bits only: no bot there.
        if (v.bot) return;
        // The same through Room.permissionOverrides.
        const overrides = [
          ...Object.entries(v.roleOverrides ?? {}).map(([id, o]) =>
            create(RoomPermissionOverrideSchema, {
              targetType: PermissionTargetType.ROLE,
              targetId: id,
              allow: BigInt(o.allow),
              deny: BigInt(o.deny),
            }),
          ),
          ...(v.userOverride
            ? [
                create(RoomPermissionOverrideSchema, {
                  targetType: PermissionTargetType.USER,
                  targetId: 'u1',
                  allow: BigInt(v.userOverride.allow),
                  deny: BigInt(v.userOverride.deny),
                }),
              ]
            : []),
        ];
        // The room: private and temporary per the vector, created by u1 (the member) or someone else.
        const scope = {
          private: (v.restricted ?? false) || (v.privateTemp ?? false),
          createdBy: v.creator ? 'u1' : 'u2',
          temp: v.privateTemp ?? false,
        };
        const sees = v.ownerSeesPrivate ?? false;
        expect(computeMemberRoomPermissions(roles, 'u1', overrides, v.restricted, v.owner ?? false, scope, sees)).toBe(
          BigInt(v.expected),
        );
        // The owner is recognized by the built-in owner role as well.
        const withBuiltin = roles.map((r) =>
          r.id === 'owner' && v.owner ? { ...r, builtin: WorkspaceRole.OWNER } : r,
        );
        expect(computeMemberRoomPermissions(withBuiltin, 'u1', overrides, v.restricted, undefined, scope, sees)).toBe(
          BigInt(v.expected),
        );
        if (v.expectedWorkspace !== undefined) expect(workspacePermissions(roles)).toBe(BigInt(v.expectedWorkspace));
        return;
      }
      expect(
        computePermissions({
          role: v.role ? roles[v.role] : WorkspaceRole.UNSPECIFIED,
          roleOverride: toOv(v.roleOverride),
          userOverride: toOv(v.userOverride),
          dm: v.roomType === 'dm' ? { participant: v.participant ?? false } : undefined,
        }),
      ).toBe(BigInt(v.expected));
    });
  }
});

describe('computeRoomPermissions', () => {
  it('picks the matching role and user overrides', () => {
    const overrides = [
      create(RoomPermissionOverrideSchema, {
        targetType: PermissionTargetType.ROLE,
        targetId: 'member',
        deny: PERMISSION_BITS.VIEW_ROOM,
      }),
      create(RoomPermissionOverrideSchema, {
        targetType: PermissionTargetType.USER,
        targetId: 'u1',
        allow: PERMISSION_BITS.VIEW_ROOM,
      }),
    ];
    expect(computeRoomPermissions(WorkspaceRole.MEMBER, 'u2', overrides)).toBe(0n);
    expect(computeRoomPermissions(WorkspaceRole.MEMBER, 'u1', overrides)).toBe(ROLE_DEFAULTS[WorkspaceRole.MEMBER]);
    expect(computeRoomPermissions(WorkspaceRole.ADMIN, 'u3', overrides)).toBe(ALL_PERMISSIONS);
  });
});

describe('roles (ADR-0026)', () => {
  it('memberRoles picks the member roles; MANAGE_ROLES is part of ALL_PERMISSIONS', () => {
    const all = [
      { id: 'a', position: 1000, permissions: PERMISSION_BITS.ADMINISTRATOR },
      {
        id: 'm',
        position: 1,
        permissions: ROLE_DEFAULTS[WorkspaceRole.MEMBER],
      },
    ];
    expect(memberRoles(all, ['m']).map((r) => r.id)).toEqual(['m']);
    expect(workspacePermissions(memberRoles(all, ['m', 'a']))).toBe(ALL_PERMISSIONS);
    expect(ALL_PERMISSIONS & PERMISSION_BITS.MANAGE_ROLES).toBe(PERMISSION_BITS.MANAGE_ROLES);
    expect(ALL_PERMISSIONS).toBe(4294967295n);
    // ADR-0048: workspace-level, in no default role, never settable per room or board.
    expect(ROLES_V2_PERMISSIONS).toBe(0xfe000000n);
    expect(PERMISSION_BITS.MANAGE_RECORDINGS).toBe(2147483648n);
    expect(ROOM_ONLY_PERMISSIONS & ROLES_V2_PERMISSIONS).toBe(0n);
    // ADR-0181: VIEW_CONVERSATIONS stands apart from ALL_PERMISSIONS but rides room overrides.
    expect(ALL_PERMISSIONS & CONVERSATION_BITS.VIEW).toBe(0n);
    expect(ROOM_OVERRIDE_PERMISSIONS).toBe(ROOM_ONLY_PERMISSIONS | CONVERSATION_BITS.VIEW);
    expect(ROLE_DEFAULTS[WorkspaceRole.MEMBER] & CONVERSATION_BITS.VIEW).toBe(0n);
    expect(BOARD_ONLY_PERMISSIONS & ROLES_V2_PERMISSIONS).toBe(0n);
    expect(ROLE_DEFAULTS[WorkspaceRole.MEMBER] & ROLES_V2_PERMISSIONS).toBe(0n);
    expect(WORKSPACE_ONLY_PERMISSIONS & ROLES_V2_PERMISSIONS).toBe(ROLES_V2_PERMISSIONS);
    // ADR-0046: settable per room, not in any default role.
    expect(PERMISSION_BITS.PLACE_CALLS).toBe(16777216n);
    expect(ROOM_ONLY_PERMISSIONS & PERMISSION_BITS.PLACE_CALLS).toBe(PERMISSION_BITS.PLACE_CALLS);
    expect(ROLE_DEFAULTS[WorkspaceRole.MEMBER] & PERMISSION_BITS.PLACE_CALLS).toBe(0n);
    expect(ROLE_DEFAULTS[WorkspaceRole.GUEST] & PERMISSION_BITS.PLACE_CALLS).toBe(0n);
    // ADR-0044: workspace-level, in the member default, never settable per room.
    expect(PERMISSION_BITS.CREATE_TEMP_ROOMS).toBe(8388608n);
    expect(ROOM_ONLY_PERMISSIONS & PERMISSION_BITS.CREATE_TEMP_ROOMS).toBe(0n);
    expect(ROLE_DEFAULTS[WorkspaceRole.MEMBER] & PERMISSION_BITS.CREATE_TEMP_ROOMS).toBe(PERMISSION_BITS.CREATE_TEMP_ROOMS);
    expect(ROLE_DEFAULTS[WorkspaceRole.GUEST] & PERMISSION_BITS.CREATE_TEMP_ROOMS).toBe(0n);
    const invite = PERMISSION_BITS.INVITE_MEMBERS | PERMISSION_BITS.INVITE_GUESTS;
    expect(invite).toBe(6291456n);
    expect(ROOM_ONLY_PERMISSIONS & invite).toBe(invite); // ADR-0043: settable per room
    expect(ROOM_ONLY_PERMISSIONS & PERMISSION_BITS.MANAGE_STICKERS).toBe(0n);
    expect(ROOM_ONLY_PERMISSIONS & BOARD_ONLY_PERMISSIONS).toBe(0n);
  });
  it('task rooms follow the board (ADR-0042)', () => {
    const { VIEW_BOARD, EDIT_TASKS, VIEW_ROOM, SEND_MESSAGES, ATTACH_FILES, MANAGE_MESSAGES } = PERMISSION_BITS;
    expect(taskRoomPermissions(0n)).toBe(0n);
    expect(taskRoomPermissions(VIEW_BOARD)).toBe(VIEW_ROOM | SEND_MESSAGES | ATTACH_FILES);
    expect(taskRoomPermissions(VIEW_BOARD | EDIT_TASKS)).toBe(
      VIEW_ROOM | SEND_MESSAGES | ATTACH_FILES | MANAGE_MESSAGES,
    );
    expect(taskRoomPermissions(VIEW_BOARD, true)).toBe(VIEW_ROOM);
    expect(taskRoomPermissions(VIEW_BOARD | EDIT_TASKS, false, true)).toBe(VIEW_ROOM | MANAGE_MESSAGES);
    expect(vectors.filter((v) => v.taskRoom).length).toBeGreaterThanOrEqual(8);
  });
  // ADR-0059 §2, ADR-0076 §3: the shared case table of perm.TestTaskBits in Go.
  it('task bits for task-scoped boards (ADR-0059, ADR-0076)', () => {
    const me = 'u1';
    const task = (assignee: boolean, approver: boolean, watcher: boolean, archived = false, author = false) => ({
      assignees: assignee ? [create(TaskAssigneeSchema, { userId: me })] : [create(TaskAssigneeSchema, { userId: 'u2' })],
      approvers: approver ? [create(TaskApproverSchema, { userId: me })] : [],
      watcherIds: watcher ? ['u3', me] : ['u3'],
      archivedAt: archived ? create(TimestampSchema, { seconds: 1n }) : undefined,
      createdBy: author ? me : 'u4',
    });
    const table = JSON.parse(readFileSync(new URL('../../../proto/testdata/task_bits.json', import.meta.url), 'utf8')) as {
      cases: {
        name: string;
        bits: number;
        scoped: boolean;
        assignee: boolean;
        approver: boolean;
        watcher: boolean;
        author?: boolean;
        creator?: 'my_bot' | 'other_bot';
        want: number;
      }[];
    };
    expect(table.cases.length).toBeGreaterThanOrEqual(25);
    for (const c of table.cases) {
      const board = { permissions: BigInt(c.bits), taskScoped: c.scoped };
      const x = task(c.assignee, c.approver, c.watcher, false, c.author ?? false);
      // ADR-0151: created by a bot — the viewer's own (in myBots) or someone else's.
      const card = c.creator ? { ...x, createdBy: 'bot1' } : x;
      const myBots = new Set(c.creator === 'my_bot' ? ['bot1'] : ['bot2']);
      expect(taskPermissions(board, card, me, myBots), c.name).toBe(BigInt(c.want));
    }
    expect(isTaskAuthor({ createdBy: me }, me)).toBe(true);
    expect(isTaskAuthor({ createdBy: 'bot1' }, me, new Set(['bot1']))).toBe(true);
    expect(isTaskAuthor({ createdBy: 'bot1' }, me)).toBe(false);
    expect(isTaskAuthor({ createdBy: '' }, '', new Set(['']))).toBe(false);
    // ADR-0162: a message of my own bot is mine to edit; someone else's bot's is not.
    expect(isMessageAuthor({ authorId: me }, me)).toBe(true);
    expect(isMessageAuthor({ authorId: 'bot1' }, me, new Set(['bot1']))).toBe(true);
    expect(isMessageAuthor({ authorId: 'bot2' }, me, new Set(['bot1']))).toBe(false);
    expect(isMessageAuthor({ authorId: '' }, '', new Set(['']))).toBe(false);
    // ADR-0115: a create-only author of an archived task no longer sees it.
    expect(taskPermissions({ permissions: PERMISSION_BITS.CREATE_TASKS, taskScoped: true }, task(false, false, false, true, true), me)).toBe(0n);
    // An archived task: the invitation no longer counts (the server passes live flags only).
    expect(taskPermissions({ permissions: 0n, taskScoped: true }, task(true, true, true, true), me)).toBe(0n);
    expect(taskRoomPermissions(taskPermissions({ permissions: 0n, taskScoped: true }, task(true, false, false), me))).toBe(
      PERMISSION_BITS.VIEW_ROOM | PERMISSION_BITS.SEND_MESSAGES | PERMISSION_BITS.ATTACH_FILES,
    );
    // A watcher comments and reads, never moderates.
    expect(taskRoomPermissions(taskPermissions({ permissions: 0n, taskScoped: true }, task(false, false, true), me))).toBe(
      PERMISSION_BITS.VIEW_ROOM | PERMISSION_BITS.SEND_MESSAGES | PERMISSION_BITS.ATTACH_FILES,
    );
  });
  // ADR-0078 and its addendum: the room's flags from a Room; a guest is never the creator (Go: perm.ScopeOf).
  it('private rooms (ADR-0078)', () => {
    const expiresAt = create(TimestampSchema, { seconds: 1n });
    expect(roomScope({ isPrivate: true, expiresAt, createdBy: 'u1' })).toEqual({ private: true, createdBy: 'u1', temp: true });
    expect(roomScope({ isPrivate: false, restricted: true, createdBy: 'u1' })).toEqual({
      private: true,
      createdBy: 'u1',
      temp: false,
    });
    const guest = [{ id: 'g', position: 0, permissions: ROLE_DEFAULTS[WorkspaceRole.GUEST], builtin: WorkspaceRole.GUEST }];
    const member = [{ id: 'm', position: 1, permissions: ROLE_DEFAULTS[WorkspaceRole.MEMBER], builtin: WorkspaceRole.MEMBER }];
    const temp = { private: true, createdBy: 'u1', temp: true };
    expect(computeMemberRoomPermissions(guest, 'u1', [], false, false, temp)).toBe(0n);
    expect(computeMemberRoomPermissions(member, 'u1', [], false, false, temp)).toBe(ROLE_DEFAULTS[WorkspaceRole.MEMBER]);
    expect(computeMemberRoomPermissions(member, 'u2', [], false, false, temp)).toBe(0n);
    // The owner's built-in role gives nothing unless «Владелец видит приватное»; a public room
    // keeps the bypass.
    const owner = [{ id: 'o', position: 1001, permissions: PERMISSION_BITS.ADMINISTRATOR, builtin: WorkspaceRole.OWNER }];
    expect(computeMemberRoomPermissions(owner, 'u2', [], true, undefined, temp)).toBe(0n);
    // ADR-0181: and VIEW_CONVERSATIONS, which ALL_PERMISSIONS (ADMINISTRATOR) does not include.
    const all = ALL_PERMISSIONS | CONVERSATION_BITS.VIEW;
    expect(computeMemberRoomPermissions(owner, 'u2', [], true, undefined, temp, true)).toBe(all);
    expect(computeMemberRoomPermissions(owner, 'u2', [], false, undefined, { private: false, createdBy: 'u1', temp: true })).toBe(
      all,
    );
    // A private permanent room: its creator sees it, an admin does not.
    const permanent = roomScope({ isPrivate: true, createdBy: 'u1' });
    expect(computeMemberRoomPermissions(member, 'u1', [], false, false, permanent)).toBe(ROLE_DEFAULTS[WorkspaceRole.MEMBER]);
    expect(computeMemberRoomPermissions(owner, 'u2', [], false, undefined, permanent)).toBe(0n);
  });
});

describe('billing bits (ADR-0087)', () => {
  it('stand apart from ALL_PERMISSIONS, overrides and the defaults', () => {
    expect(ALL_PERMISSIONS & BILLING_PERMISSIONS).toBe(0n);
    expect(ROOM_ONLY_PERMISSIONS & BILLING_PERMISSIONS).toBe(0n);
    expect(BOARD_ONLY_PERMISSIONS & BILLING_PERMISSIONS).toBe(0n);
    expect(ROLE_DEFAULTS[WorkspaceRole.MEMBER] & BILLING_PERMISSIONS).toBe(0n);
    expect(BILLING_PERMISSIONS).toBe(0x7n << 32n);
  });
  it('the owner role gives all three, a guest-only member none', () => {
    expect(billingPermissions([{ permissions: 1024n, builtin: WorkspaceRole.OWNER }])).toBe(BILLING_PERMISSIONS);
    expect(billingPermissions([{ permissions: BILLING_BITS.MANAGE, builtin: WorkspaceRole.GUEST }])).toBe(0n);
    expect(billingPermissions([{ permissions: 1024n, builtin: WorkspaceRole.ADMIN }])).toBe(0n);
  });
});

describe('disk bits (ADR-0094)', () => {
  it('stand outside ALL_PERMISSIONS and the overrides of rooms and boards; VIEW | WRITE by default', () => {
    expect(DISK_PERMISSIONS).toBe(0x7n << 35n);
    expect(ALL_PERMISSIONS & DISK_PERMISSIONS).toBe(0n);
    expect(BILLING_PERMISSIONS & DISK_PERMISSIONS).toBe(0n);
    expect(ROOM_ONLY_PERMISSIONS & DISK_PERMISSIONS).toBe(0n);
    expect(BOARD_ONLY_PERMISSIONS & DISK_PERMISSIONS).toBe(0n);
    expect(ROLE_DEFAULTS[WorkspaceRole.MEMBER] & DISK_PERMISSIONS).toBe(DISK_OVERRIDE_PERMISSIONS);
    expect(ROLE_DEFAULTS[WorkspaceRole.GUEST] & DISK_PERMISSIONS).toBe(0n);
    expect(vectors.filter((v) => v.disk).length).toBeGreaterThanOrEqual(25);
  });
  it('ADMINISTRATOR includes them, guests never, bots like members (addendum 2026-10-14)', () => {
    expect(diskPermissions([{ permissions: PERMISSION_BITS.ADMINISTRATOR, builtin: WorkspaceRole.ADMIN }])).toBe(
      DISK_PERMISSIONS,
    );
    expect(diskPermissions([{ permissions: DISK_BITS.MANAGE }])).toBe(DISK_PERMISSIONS);
    expect(diskPermissions([{ permissions: DISK_PERMISSIONS, builtin: WorkspaceRole.GUEST }])).toBe(0n);
    expect(diskPermissions([{ permissions: DISK_OVERRIDE_PERMISSIONS, builtin: WorkspaceRole.MEMBER }])).toBe(DISK_OVERRIDE_PERMISSIONS);
    expect(diskPermissions([{ permissions: ROLE_DEFAULTS[WorkspaceRole.MEMBER], builtin: WorkspaceRole.MEMBER }])).toBe(
      DISK_OVERRIDE_PERMISSIONS,
    );
  });
});

describe('wiki bits (ADR-0096)', () => {
  it('stand apart like the disk bits; VIEW | WRITE by default', () => {
    expect(WIKI_PERMISSIONS).toBe(0x7n << 38n);
    expect(ALL_PERMISSIONS & WIKI_PERMISSIONS).toBe(0n);
    expect((BILLING_PERMISSIONS | DISK_PERMISSIONS) & WIKI_PERMISSIONS).toBe(0n);
    expect(ROOM_ONLY_PERMISSIONS & WIKI_PERMISSIONS).toBe(0n);
    expect(BOARD_ONLY_PERMISSIONS & WIKI_PERMISSIONS).toBe(0n);
    expect(ROLE_DEFAULTS[WorkspaceRole.MEMBER] & WIKI_PERMISSIONS).toBe(WIKI_OVERRIDE_PERMISSIONS);
    expect(ROLE_DEFAULTS[WorkspaceRole.GUEST] & WIKI_PERMISSIONS).toBe(0n);
    expect(vectors.filter((v) => v.wiki).length).toBeGreaterThanOrEqual(20);
  });
  it('ADMINISTRATOR includes them, guests never, bots like members, disk bits give none', () => {
    expect(wikiPermissions([{ permissions: PERMISSION_BITS.ADMINISTRATOR, builtin: WorkspaceRole.ADMIN }])).toBe(
      WIKI_PERMISSIONS,
    );
    expect(wikiPermissions([{ permissions: WIKI_BITS.MANAGE }])).toBe(WIKI_PERMISSIONS);
    expect(wikiPermissions([{ permissions: DISK_PERMISSIONS }])).toBe(0n);
    expect(wikiPermissions([{ permissions: WIKI_PERMISSIONS, builtin: WorkspaceRole.GUEST }])).toBe(0n);
    expect(wikiPermissions([{ permissions: WIKI_OVERRIDE_PERMISSIONS, builtin: WorkspaceRole.MEMBER }])).toBe(WIKI_OVERRIDE_PERMISSIONS);
  });
  it('the structure needs the owner or MANAGE', () => {
    const vw = WIKI_BITS.VIEW | WIKI_BITS.WRITE;
    expect(wikiStructureAllowed(vw, false)).toBe(false);
    expect(wikiStructureAllowed(vw, true)).toBe(true);
    expect(wikiStructureAllowed(WIKI_PERMISSIONS, false)).toBe(true);
    expect(wikiStructureAllowed(0n, true)).toBe(false);
    expect(wikiStructureAllowed(DISK_PERMISSIONS, true)).toBe(false);
  });
});

describe('canvas bits (ADR-0126)', () => {
  it('stand apart like the wiki bits; VIEW | WRITE by default', () => {
    expect(CANVAS_PERMISSIONS).toBe(0x7n << 41n);
    expect(ALL_PERMISSIONS & CANVAS_PERMISSIONS).toBe(0n);
    expect((BILLING_PERMISSIONS | DISK_PERMISSIONS | WIKI_PERMISSIONS) & CANVAS_PERMISSIONS).toBe(0n);
    expect(ROOM_ONLY_PERMISSIONS & CANVAS_PERMISSIONS).toBe(0n);
    expect(BOARD_ONLY_PERMISSIONS & CANVAS_PERMISSIONS).toBe(0n);
    expect(ROLE_DEFAULTS[WorkspaceRole.MEMBER] & CANVAS_PERMISSIONS).toBe(CANVAS_OVERRIDE_PERMISSIONS);
    expect(ROLE_DEFAULTS[WorkspaceRole.GUEST] & CANVAS_PERMISSIONS).toBe(0n);
    expect(vectors.filter((v) => v.canvas).length).toBeGreaterThanOrEqual(20);
  });
  it('ADMINISTRATOR includes them, guests never, bots like members, wiki bits give none', () => {
    expect(canvasPermissions([{ permissions: PERMISSION_BITS.ADMINISTRATOR, builtin: WorkspaceRole.ADMIN }])).toBe(
      CANVAS_PERMISSIONS,
    );
    expect(canvasPermissions([{ permissions: CANVAS_BITS.MANAGE }])).toBe(CANVAS_PERMISSIONS);
    expect(canvasPermissions([{ permissions: WIKI_PERMISSIONS | DISK_PERMISSIONS }])).toBe(0n);
    expect(canvasPermissions([{ permissions: CANVAS_PERMISSIONS, builtin: WorkspaceRole.GUEST }])).toBe(0n);
    expect(canvasPermissions([{ permissions: CANVAS_OVERRIDE_PERMISSIONS, builtin: WorkspaceRole.MEMBER }])).toBe(
      CANVAS_OVERRIDE_PERMISSIONS,
    );
  });
  it('the structure needs the owner or MANAGE', () => {
    const vw = CANVAS_BITS.VIEW | CANVAS_BITS.WRITE;
    expect(canvasStructureAllowed(vw, false)).toBe(false);
    expect(canvasStructureAllowed(vw, true)).toBe(true);
    expect(canvasStructureAllowed(CANVAS_PERMISSIONS, false)).toBe(true);
    expect(canvasStructureAllowed(0n, true)).toBe(false);
    expect(canvasStructureAllowed(WIKI_PERMISSIONS, true)).toBe(false);
  });
});
