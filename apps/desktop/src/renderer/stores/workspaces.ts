import type {
  Badge,
  Department,
  Presence,
  Role,
  User,
  VoiceState,
  Workspace,
  WorkspaceBackground,
  WorkspaceMember,
  WorkspaceSnapshot,
} from '@calaba/protocol';
import { BillingState, FormerMemberReason, UserSchema, WorkspaceBillingStatusSchema, WorkspaceRole } from '@calaba/protocol';
import type { FormerMemberInfo, UserRef } from '@calaba/protocol';
import { create as createMessage } from '@bufbuild/protobuf';
import { create } from 'zustand';
import { useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { t } from '../i18n';
import { setOwnerSeesPrivate } from '../lib/permissions';
import { customLook, legacyRoles, rolesOfMember, sortRoles } from '../lib/roles';

export interface WorkspaceEntry {
  ws: Workspace;
  role: WorkspaceRole;
  members: Record<string, WorkspaceMember>;
  /**
   * All roles of the workspace, highest position first (ADR-0026). An older server sends none:
   * the four built-ins with their legacy ids («member»…) stand in (lib/roles legacyRoles).
   */
  roles: Role[];
  /** The badge library (docs/09 #82) by id, in the server's order; members[].badgeId refer to it. */
  badges: Record<string, Badge>;
  /** Camera backgrounds of the workspace (ADR-0035) by id, in the server's order. */
  backgrounds: Record<string, WorkspaceBackground>;
  /**
   * Departments (ADR-0174) in the server's order (the UI sorts by its locale: lib departments);
   * members[].departmentId refer to them. WORKSPACE_DEPARTMENTS_UPDATE replaces the whole list.
   */
  departments: Department[];
  /** userId → aggregated voice state (docs/05, "multiple devices"). */
  voice: Record<string, VoiceState>;
  /**
   * Continuous room recording can run here (ADR-0181; WorkspaceSnapshot.crr_available: the
   * deployment and the plan, never for guests): the «Переговоры» section shows only then.
   */
  crrAvailable?: boolean;
  /** WorkspaceSnapshot.rag_available: «Спросить» in «Переговоры» (ADR-0186). */
  ragAvailable?: boolean;
}

/** Why and when a user is no longer a member of one workspace (ADR-0097); `leftAt` in epoch ms, 0 = unknown. */
export interface FormerInfo {
  leftAt: number;
  reason: FormerMemberReason;
}

/** Key of `former`: the flag is per workspace (a person can be a member of one and gone from another). */
export const formerKey = (wsId: string, userId: string): string => `${wsId}:${userId}`;

const formerOf = (info: Pick<FormerMemberInfo, 'leftAt' | 'reason'> | undefined): FormerInfo => ({
  leftAt: info?.leftAt ? Number(info.leftAt.seconds) * 1000 : 0,
  reason: info?.reason ?? FormerMemberReason.UNSPECIFIED,
});

interface WorkspacesState {
  byId: Record<string, WorkspaceEntry>;
  order: string[];
  /** Presence is per user, shared across workspaces. */
  presences: Record<string, Presence>;
  /** Profiles of everyone we share a workspace with. */
  users: Record<string, User>;
  /** `formerKey(ws, user)` → who left this workspace; the profile itself stays in `users` (ADR-0097 §5). */
  former: Record<string, FormerInfo>;
  /**
   * Board #145: my workspaces READY left out while their access lease was pending
   * (`Ready.pending_workspace_ids`): still mine, shown as connecting until WORKSPACE_CREATE, a
   * lock (access update) or WORKSPACE_DELETE settles them (or `settlePending` gives up). The
   * value: its last known name ('' if none), for the title while it connects.
   */
  pending: Record<string, string>;
  reset: () => void;
  applySnapshot: (s: WorkspaceSnapshot) => void;
  remove: (workspaceId: string) => void;
  /** READY: the workspaces it lists as pending, id → last known name (replaces the previous set). */
  setPending: (pending: Record<string, string>) => void;
  /** One pending workspace settled (or all of them, without an id). */
  settlePending: (workspaceId?: string) => void;
  /**
   * The workspace was closed for unpaid billing (ADR-0080 §8): keep who it is and my role (the
   * paywall / the notice), drop everything of its content.
   */
  toBillingStub: (workspaceId: string) => void;
  updateWorkspace: (ws: Workspace) => void;
  upsertMember: (m: WorkspaceMember) => void;
  /** My own member record changed (WORKSPACE_MEMBER_UPDATE): the entry's built-in role follows it. */
  setMyRole: (workspaceId: string, role: WorkspaceRole) => void;
  upsertRole: (r: Role) => void;
  /** ROLE_DELETE: the role goes, and with it from every member's role_ids. */
  removeRole: (workspaceId: string, roleId: string) => void;
  /** GET …/roles, PUT …/roles/order: the whole list. */
  setRoles: (workspaceId: string, roles: readonly Role[]) => void;
  /** WORKSPACE_DEPARTMENTS_UPDATE (ADR-0174), or my own change: the whole list. */
  setDepartments: (workspaceId: string, departments: Department[]) => void;
  /** BADGE_CREATE / BADGE_UPDATE. */
  upsertBadge: (b: Badge) => void;
  /** BADGE_DELETE: the badge goes, and from every member that still shows it. */
  removeBadge: (workspaceId: string, badgeId: string) => void;
  /** BACKGROUND_CREATE / BACKGROUND_UPDATE. */
  upsertBackground: (b: WorkspaceBackground) => void;
  /** BACKGROUND_DELETE. */
  removeBackground: (workspaceId: string, backgroundId: string) => void;
  /** `former` set: the profile stays and is marked (ADR-0097 §5); unset: the profile is dropped as before. */
  removeMember: (workspaceId: string, userId: string, former?: FormerMemberInfo) => void;
  /** GET …/users?ids=: profiles of past members; unknown ones are filled in, a former mark is set. */
  applyUserRefs: (workspaceId: string, refs: readonly UserRef[]) => void;
  setPresence: (p: Presence) => void;
  setVoiceState: (v: VoiceState) => void;
  /** ROOM_DELETE (deleted or no longer visible): nobody is shown in that room any more. */
  clearRoomVoice: (workspaceId: string, roomId: string) => void;
  upsertUser: (u: User) => void;
}

/**
 * Contacts (ADR-0077) arrive only where the server may show them, judged per workspace: a User
 * without email says nothing about them (a guest's view of the same person in another workspace,
 * an event that does not carry them). Such a copy keeps the contacts already known; a User with
 * email replaces them (a cleared phone included). Who sees them is decided when shown
 * (features/people/contacts.ts).
 */
export function keepContacts(prev: User | undefined, next: User): User {
  if (next.email || !prev || (!prev.email && !prev.phone)) return next;
  return { ...next, email: prev.email, emailVerified: prev.emailVerified, phone: prev.phone };
}

/**
 * A user object lives in `users` and, per workspace, inside `members[id].user` (READY snapshots);
 * the member list renders the latter, so a profile / custom status change has to reach both.
 */
const withUser = (s: WorkspacesState, next: User): Partial<WorkspacesState> => {
  const u = keepContacts(s.users[next.id], next);
  const byId = { ...s.byId };
  let touched = false;
  for (const [wsId, e] of Object.entries(byId)) {
    const m = e.members[u.id];
    if (!m || m.user === u) continue;
    byId[wsId] = { ...e, members: { ...e.members, [u.id]: { ...m, user: u } } };
    touched = true;
  }
  return { users: { ...s.users, [u.id]: u }, ...(touched ? { byId } : {}) };
};

const withEntry = (
  s: WorkspacesState,
  id: string,
  fn: (e: WorkspaceEntry) => WorkspaceEntry,
): Partial<WorkspacesState> => {
  const e = s.byId[id];
  return e ? { byId: { ...s.byId, [id]: fn(e) } } : {};
};

const withoutPending = (pending: Record<string, string>, id: string): Record<string, string> => {
  const next = { ...pending };
  delete next[id];
  return next;
};

export const useWorkspaces = create<WorkspacesState>()((set) => ({
  byId: {},
  order: [],
  presences: {},
  users: {},
  former: {},
  pending: {},
  reset: () => set({ byId: {}, order: [], presences: {}, users: {}, former: {}, pending: {} }),
  applySnapshot: (snap) =>
    set((s) => {
      const ws = snap.workspace;
      if (!ws) return {};
      setOwnerSeesPrivate(ws.id, ws.ownerSeesPrivate);
      const members: Record<string, WorkspaceMember> = {};
      const users = { ...s.users };
      let former = s.former;
      for (const m of snap.members) {
        if (!m.user) continue;
        if (m.user.id && formerKey(ws.id, m.user.id) in former) {
          if (former === s.former) former = { ...former };
          delete former[formerKey(ws.id, m.user.id)];
        }
        const u = keepContacts(users[m.user.id], m.user);
        members[u.id] = u === m.user ? m : { ...m, user: u };
        users[u.id] = u;
      }
      const voice: Record<string, VoiceState> = {};
      for (const v of snap.voiceStates) if (v.roomId) voice[v.userId] = v;
      const presences = { ...s.presences };
      for (const p of snap.presences) presences[p.userId] = p;
      const order = s.order.includes(ws.id) ? s.order : [...s.order, ws.id];
      const roles = snap.roles.length > 0 ? sortRoles(snap.roles) : legacyRoles(ws.id);
      const badges: Record<string, Badge> = {};
      for (const b of snap.badges) badges[b.id] = b;
      const backgrounds: Record<string, WorkspaceBackground> = {};
      for (const b of snap.backgrounds) backgrounds[b.id] = b;
      const pending = ws.id in s.pending ? withoutPending(s.pending, ws.id) : s.pending;
      return {
        byId: { ...s.byId, [ws.id]: { ws, role: snap.role, members, roles, badges, backgrounds, departments: snap.departments, voice, crrAvailable: snap.crrAvailable, ragAvailable: snap.ragAvailable } },
        order,
        presences,
        users,
        former,
        pending,
      };
    }),
  remove: (id) =>
    set((s) => {
      const byId = { ...s.byId };
      delete byId[id];
      return { byId, order: s.order.filter((x) => x !== id), pending: id in s.pending ? withoutPending(s.pending, id) : s.pending };
    }),
  setPending: (pending) => set({ pending }),
  settlePending: (id) =>
    set((s) => (id === undefined ? (Object.keys(s.pending).length ? { pending: {} } : {}) : id in s.pending ? { pending: withoutPending(s.pending, id) } : {})),
  toBillingStub: (id) =>
    set((s) =>
      withEntry(s, id, (e) => ({
        ws: { ...e.ws, billing: createMessage(WorkspaceBillingStatusSchema, { suspendAt: e.ws.billing?.suspendAt, source: e.ws.billing?.source, state: BillingState.SUSPENDED }) },
        role: e.role,
        members: {},
        roles: legacyRoles(id),
        badges: {},
        backgrounds: {},
        departments: [],
        voice: {},
      })),
    ),
  updateWorkspace: (ws) => {
    setOwnerSeesPrivate(ws.id, ws.ownerSeesPrivate);
    set((s) => withEntry(s, ws.id, (e) => ({ ...e, ws })));
  },
  upsertMember: (m) =>
    set((s) => {
      if (!m.user) return {};
      const user = keepContacts(s.users[m.user.id], m.user);
      const member = user === m.user ? m : { ...m, user };
      const key = formerKey(m.workspaceId, user.id);
      let former = s.former;
      if (key in former) {
        former = { ...former };
        delete former[key];
      }
      return {
        ...withEntry(s, m.workspaceId, (e) => ({ ...e, members: { ...e.members, [user.id]: member } })),
        users: { ...s.users, [user.id]: user },
        ...(former !== s.former ? { former } : {}),
      };
    }),
  setMyRole: (wsId, role) => set((s) => withEntry(s, wsId, (e) => (e.role === role ? e : { ...e, role }))),
  upsertRole: (r) =>
    set((s) => withEntry(s, r.workspaceId, (e) => ({ ...e, roles: sortRoles([...e.roles.filter((x) => x.id !== r.id), r]) }))),
  removeRole: (wsId, roleId) =>
    set((s) =>
      withEntry(s, wsId, (e) => {
        const members: Record<string, WorkspaceMember> = {};
        for (const [id, m] of Object.entries(e.members)) {
          members[id] = m.roleIds.includes(roleId) ? { ...m, roleIds: m.roleIds.filter((x) => x !== roleId) } : m;
        }
        return { ...e, members, roles: e.roles.filter((r) => r.id !== roleId) };
      }),
    ),
  setRoles: (wsId, roles) => set((s) => withEntry(s, wsId, (e) => ({ ...e, roles: sortRoles(roles) }))),
  setDepartments: (wsId, departments) => set((s) => withEntry(s, wsId, (e) => ({ ...e, departments }))),
  upsertBadge: (b) => set((s) => withEntry(s, b.workspaceId, (e) => ({ ...e, badges: { ...e.badges, [b.id]: b } }))),
  removeBadge: (wsId, badgeId) =>
    set((s) =>
      withEntry(s, wsId, (e) => {
        if (!(badgeId in e.badges)) return e;
        const badges = { ...e.badges };
        delete badges[badgeId];
        let members = e.members;
        for (const [id, m] of Object.entries(e.members)) {
          if (m.badgeId !== badgeId) continue;
          if (members === e.members) members = { ...e.members };
          members[id] = { ...m, badgeId: '' };
        }
        return { ...e, members, badges };
      }),
    ),
  upsertBackground: (b) => set((s) => withEntry(s, b.workspaceId, (e) => ({ ...e, backgrounds: { ...e.backgrounds, [b.id]: b } }))),
  removeBackground: (wsId, id) =>
    set((s) =>
      withEntry(s, wsId, (e) => {
        if (!(id in e.backgrounds)) return e;
        const backgrounds = { ...e.backgrounds };
        delete backgrounds[id];
        return { ...e, backgrounds };
      }),
    ),
  removeMember: (wsId, userId, formerInfo) =>
    set((s) => ({
      ...withEntry(s, wsId, (e) => {
        const members = { ...e.members };
        delete members[userId];
        const voice = { ...e.voice };
        delete voice[userId];
        return { ...e, members, voice };
      }),
      ...(formerInfo ? { former: { ...s.former, [formerKey(wsId, userId)]: formerOf(formerInfo) } } : {}),
    })),
  applyUserRefs: (wsId, refs) =>
    set((s) => {
      if (refs.length === 0) return {};
      const users = { ...s.users };
      const former = { ...s.former };
      const members = s.byId[wsId]?.members ?? {};
      for (const r of refs) {
        if (!r.userId) continue;
        // A richer profile we already hold (snapshot, events) wins; the ref only fills the gap.
        if (!users[r.userId]) {
          users[r.userId] = createMessage(UserSchema, {
            id: r.userId,
            displayName: r.displayName,
            avatarFileId: r.avatarFileId,
            isGuest: r.isGuest,
            isBot: r.isBot,
          });
        }
        const key = formerKey(wsId, r.userId);
        if (r.former && !members[r.userId]) former[key] = formerOf(r);
        else delete former[key];
      }
      return { users, former };
    }),
  // PRESENCE_UPDATE also carries the custom status (docs/05): the member list, profile and
  // header read it from `users`, so keep that copy in sync (set / edited / cleared / expired).
  setPresence: (p) =>
    set((s) => {
      const u = s.users[p.userId];
      const stale =
        u && (u.statusText !== p.statusText || u.statusEmoji !== p.statusEmoji || (u.statusExpiresAt?.seconds ?? 0n) !== (p.statusExpiresAt?.seconds ?? 0n));
      return {
        presences: { ...s.presences, [p.userId]: p },
        ...(stale ? withUser(s, { ...u, statusText: p.statusText, statusEmoji: p.statusEmoji, statusExpiresAt: p.statusExpiresAt }) : {}),
      };
    }),
  setVoiceState: (v) =>
    set((s) =>
      withEntry(s, v.workspaceId, (e) => {
        const voice = { ...e.voice };
        if (v.roomId) voice[v.userId] = v;
        else delete voice[v.userId];
        return { ...e, voice };
      }),
    ),
  clearRoomVoice: (wsId, roomId) =>
    set((s) =>
      withEntry(s, wsId, (e) => {
        if (!Object.values(e.voice).some((v) => v.roomId === roomId)) return e;
        const voice: Record<string, VoiceState> = {};
        for (const [id, v] of Object.entries(e.voice)) if (v.roomId !== roomId) voice[id] = v;
        return { ...e, voice };
      }),
    ),
  upsertUser: (u) => set((s) => withUser(s, u)),
}));

/** Display name in a workspace: nickname > profile name. */
export function memberName(wsId: string | null, userId: string): string {
  const st = useWorkspaces.getState();
  const m = wsId ? st.byId[wsId]?.members[userId] : undefined;
  return m?.nickname || m?.user?.displayName || st.users[userId]?.displayName || t('common.unknownUser');
}

type UnknownUserHandler = (wsId: string, userId: string) => void;
let onUnknownUser: UnknownUserHandler | undefined;
/** services/users registers the batching resolver here (the store must not import services). */
export function setUnknownUserHandler(fn: UnknownUserHandler): void {
  onUnknownUser = fn;
}

/** The profile of a past or present member is not in the store: ask the resolver (once, batched). */
export function useResolveUnknown(wsId: string | null | undefined, userId: string): void {
  // Known = a member (or already marked); a profile held from elsewhere still lacks the per-workspace «former» mark.
  const known = useWorkspaces((st) => !userId || !wsId || !!st.byId[wsId]?.members[userId] || formerKey(wsId, userId) in st.former);
  useEffect(() => {
    if (!known && wsId && userId) onUnknownUser?.(wsId, userId);
  }, [known, wsId, userId]);
}

/** Former-member mark of the user in this workspace (a stable store object), undefined for a member. */
export function useFormerInfo(wsId: string | null | undefined, userId: string): FormerInfo | undefined {
  return useWorkspaces((st) => (wsId && userId ? st.former[formerKey(wsId, userId)] : undefined));
}

/** Non-reactive useFormerInfo(). */
export function formerInfo(wsId: string | null | undefined, userId: string): FormerInfo | undefined {
  return wsId && userId ? useWorkspaces.getState().former[formerKey(wsId, userId)] : undefined;
}

/** Reactive memberName(): re-renders when the nickname or profile name changes. */
export function useMemberName(wsId: string | null, userId: string): string {
  useResolveUnknown(wsId, userId);
  return useWorkspaces((st) => {
    const m = wsId ? st.byId[wsId]?.members[userId] : undefined;
    return m?.nickname || m?.user?.displayName || st.users[userId]?.displayName || t('common.unknownUser');
  });
}

/**
 * Guest of this workspace (ADR-0016) → «Гость» badge. By role, not only User.is_guest: a
 * registered user who came by a room link is a guest too, and «Сделать участником» keeps
 * the account's is_guest (no password yet) while the role becomes member — no badge then.
 */
export function isGuest(m: WorkspaceMember | undefined): boolean {
  return m?.role === WorkspaceRole.GUEST;
}

const NO_ROLES: Role[] = [];

/** The member's roles, highest first (ADR-0026); [] for an unknown member. Not reactive. */
export function rolesOf(entry: WorkspaceEntry | undefined, userId: string): Role[] {
  const m = entry?.members[userId];
  return entry && m ? rolesOfMember(entry.roles, m) : NO_ROLES;
}

/** Reactive rolesOf(): the same array while the roles (by identity) stay the same. */
export function useMemberRoles(wsId: string | null | undefined, userId: string): Role[] {
  return useWorkspaces(useShallow((st) => rolesOf(wsId ? st.byId[wsId] : undefined, userId)));
}

/**
 * The custom role that colours the member's name (lib/roles customLook: none for owner /
 * admins); a store object, so a stable selector result.
 */
export function useRoleLook(wsId: string | null | undefined, userId: string): Role | undefined {
  return useWorkspaces((st) => customLook(rolesOf(wsId ? st.byId[wsId] : undefined, userId)));
}

/**
 * The member's badge (docs/09 #82) — a store object (stable selector result), undefined for none,
 * a DM (no workspace) or a badge not (yet) in the library. Rows subscribe by id: a change of
 * another member or of the workspace does not re-render them.
 */
export function useMemberBadge(wsId: string | null | undefined, userId: string): Badge | undefined {
  return useWorkspaces((st) => memberBadge(wsId ? st.byId[wsId] : undefined, userId));
}

/** Non-reactive useMemberBadge(). */
export function memberBadge(entry: WorkspaceEntry | undefined, userId: string): Badge | undefined {
  const id = entry?.members[userId]?.badgeId;
  return id ? entry.badges[id] : undefined;
}

const NO_BADGES: Badge[] = [];

/** The library in the server's order (settings, the badge select); the same array while it is unchanged. */
export function useBadgeList(wsId: string): Badge[] {
  return useWorkspaces(useShallow((st) => {
    const b = st.byId[wsId]?.badges;
    return b ? Object.values(b) : NO_BADGES;
  }));
}

const NO_BACKGROUNDS: WorkspaceBackground[] = [];

/** Camera backgrounds of the workspace (ADR-0035) in the server's order; the same array while unchanged. */
export function useBackgroundList(wsId: string | null | undefined): WorkspaceBackground[] {
  return useWorkspaces(
    useShallow((st) => {
      const b = wsId ? st.byId[wsId]?.backgrounds : undefined;
      return b ? Object.values(b) : NO_BACKGROUNDS;
    }),
  );
}

/** A camera background of any of my workspaces by id (non-reactive). */
export function findBackground(id: string): WorkspaceBackground | undefined {
  for (const e of Object.values(useWorkspaces.getState().byId)) {
    const b = e.backgrounds[id];
    if (b) return b;
  }
  return undefined;
}
