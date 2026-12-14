import { PermissionTargetType, WorkspaceRole, type OverrideEntry } from '@calaba/protocol';
import { levelOf, type Draft, type Level, type TreeBits } from './treeAccessLevels';
import { Lock, Plus, X } from 'lucide-react';
import { memo, useEffect, useMemo, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import type { PickerGroup } from '../../components/picker/pickerModel';
import { Button, IconButton, Select, Spinner, Switch, cx } from '../../components/ui';
import { t } from '../../i18n';
import { isFullRole } from '../../lib/roles';
import { myUserId } from '../../stores/session';
import { memberName, useMemberName, useWorkspaces } from '../../stores/workspaces';
import { MemberAvatar } from '../boards/menus';
import { RoleMark, roleName } from './MemberBits';
import { MemberPicker } from './MemberPicker';
import { memberItems, type PeoplePickItem, type RolePickItem } from './memberPickItems';
import { FixedAccessRow, TakeOverButton, useOwnerSeesPrivate, useWorkspaceOwnerId } from './PrivateAccess';

/**
 * «Доступ» of a tree item — one editor for the Disk (ADR-0094 §2), the Wiki (ADR-0096 §6) and the
 * Canvas (ADR-0126 §2; its override entries are OverrideEntry rows too):
 * «Только выбранные» (restricted), the owner, roles and people with «Просмотр / Правка / Нет
 * доступа», «Добавить роль или человека» (guests only by name). The caller holds the draft
 * (useTreeAccess) and saves it with one PUT; the bits are the section's VIEW / WRITE pair, and
 * MANAGE when the section has «Управление» for people (the Disk, ADR-0161; not roles, not guests;
 * treeAccessLevels). Every viewer of the item opens it (CBF-309): without the server's can_manage
 * it is a read view (TreeAccessRead) of the same list.
 */
export { entryOf, levelOf, type Draft, type Level, type TreeBits } from './treeAccessLevels';
const keyOf = (d: Pick<Draft, 'targetType' | 'targetId'>): string => `${d.targetType}:${d.targetId}`;

export interface TreeAccess {
  /** Null while loading. */
  drafts: Draft[] | null;
  setDrafts: Dispatch<SetStateAction<Draft[] | null>>;
  restricted: boolean;
  setRestricted: (v: boolean) => void;
  /** The server's can_manage once loaded (CBF-309); the caller's guess from the item's bits before. */
  canManage: boolean;
  /** The item has a parent and is not restricted: it starts from the access above. */
  inherited: boolean;
  /** The item or one above it is restricted: workspace administrators do not manage it. */
  privateChain: boolean;
}

/** What GET …/permissions of a tree section answers (Disk / Wiki / Canvas PermissionsResponse). */
export interface TreeAccessAnswer {
  entries: readonly OverrideEntry[];
  restricted: boolean;
  canManage: boolean;
  inherited: boolean;
  privateChain: boolean;
}

/**
 * Loads the item's access once (`load` must be stable); a failure calls `onFail`. Every viewer
 * reads it (CBF-309): `manage` is the client's guess (the item's bits) until the answer's
 * can_manage decides between the editor and the read-only view.
 */
export function useTreeAccess(load: () => Promise<TreeAccessAnswer>, bits: TreeBits, onFail: (e: unknown) => void, manage: boolean): TreeAccess {
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [restricted, setRestricted] = useState(false);
  const [meta, setMeta] = useState<Pick<TreeAccess, 'canManage' | 'inherited' | 'privateChain'> | null>(null);
  useEffect(() => {
    let live = true;
    load().then(
      (r) => {
        if (!live) return;
        setRestricted(r.restricted);
        setMeta({ canManage: r.canManage, inherited: r.inherited, privateChain: r.privateChain });
        setDrafts(
          r.entries.map((e) => ({
            targetType: e.targetType,
            targetId: e.targetId,
            level: levelOf(e, bits),
          })),
        );
      },
      (e: unknown) => live && onFail(e),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per item
  }, [load]);
  return {
    drafts,
    setDrafts,
    restricted,
    setRestricted,
    canManage: meta ? meta.canManage : manage,
    inherited: meta?.inherited ?? false,
    privateChain: meta?.privateChain ?? false,
  };
}

export function TreeAccessEditor({
  workspaceId,
  ownerId,
  access,
  hint,
  hintOwner,
  itemName,
  onTakeOver,
  inherited,
  footer,
  testId,
  manageLevel = false,
}: {
  /** «Управление» in the select of a person who is not a guest (the Disk, ADR-0161; TreeBits.MANAGE set). */
  manageLevel?: boolean;
  workspaceId: string;
  ownerId: string;
  access: TreeAccess;
  /** Under «Только выбранные». */
  hint: string;
  /** The same while «Владелец видит приватное» is on (the workspace owner then sees it too). */
  hintOwner: string;
  /** The item's name (the take-over confirmation). */
  itemName: string;
  /** «Сделать меня владельцем» (addenda 2026-10-14): calls the take-over endpoint and stores the answer. */
  onTakeOver: () => Promise<unknown>;
  /** No overrides and not restricted. */
  inherited: string;
  footer: string;
  /** Prefix of the test ids (`disk-access`, `wiki-access`). */
  testId: string;
}): ReactNode {
  // CBF-309: a viewer who cannot change the access reads it.
  if (!access.canManage) {
    return <TreeAccessRead workspaceId={workspaceId} ownerId={ownerId} access={access} hint={hint} hintOwner={hintOwner} inherited={inherited} footer={footer} testId={testId} manageLevel={manageLevel} />;
  }
  return (
    <TreeAccessEdit
      workspaceId={workspaceId}
      ownerId={ownerId}
      access={access}
      hint={hint}
      hintOwner={hintOwner}
      itemName={itemName}
      onTakeOver={onTakeOver}
      inherited={inherited}
      footer={footer}
      testId={testId}
      manageLevel={manageLevel}
    />
  );
}

interface EditorProps {
  manageLevel: boolean;
  workspaceId: string;
  ownerId: string;
  access: TreeAccess;
  hint: string;
  hintOwner: string;
  itemName: string;
  onTakeOver: () => Promise<unknown>;
  inherited: string;
  footer: string;
  testId: string;
}

function TreeAccessEdit({ workspaceId, ownerId, access, hint, hintOwner, itemName, onTakeOver, inherited, footer, testId, manageLevel }: EditorProps): ReactNode {
  const { drafts, setDrafts, restricted, setRestricted } = access;
  const sees = useOwnerSeesPrivate(workspaceId);
  const wsOwnerId = useWorkspaceOwnerId(workspaceId);
  const roles = useWorkspaces((s) => s.byId[workspaceId]?.roles);
  const members = useWorkspaces((s) => s.byId[workspaceId]?.members);
  const [adding, setAdding] = useState(false);
  const groups = useMemo((): Array<PickerGroup<PeoplePickItem>> => {
    const listed = new Set((drafts ?? []).map(keyOf));
    const rs: RolePickItem[] = (roles ?? [])
      .filter((r) => !isFullRole(r) && r.builtin !== WorkspaceRole.GUEST)
      .map((r) => ({
        kind: 'role',
        id: `role:${r.id}`,
        roleId: r.id,
        role: r.builtin,
        color: r.color,
        label: roleName(r),
        note: listed.has(`${PermissionTargetType.ROLE}:${r.id}`) ? t('picker.listed') : '',
        search: [roleName(r), r.name],
      }));
    const people = memberItems(Object.values(members ?? {}), {
      ...(roles ? { roles } : {}),
      exclude: new Set([...(ownerId ? [ownerId] : []), ...(restricted && sees && wsOwnerId ? [wsOwnerId] : [])]),
      decorate: (m) => (listed.has(`${PermissionTargetType.USER}:${m.user?.id ?? ''}`) ? { note: t('picker.listed') } : undefined),
    });
    return [
      { id: 'roles', label: t('picker.roles'), items: rs },
      { id: 'members', label: t('picker.members'), items: people },
    ];
  }, [drafts, roles, members, ownerId, restricted, sees, wsOwnerId]);
  const setLevel = useMemo(
    () =>
      (k: string, level: Level): void =>
        setDrafts((ds) => (ds ?? []).map((d) => (keyOf(d) === k ? { ...d, level } : d))),
    [setDrafts],
  );
  const remove = useMemo(
    () =>
      (k: string): void =>
        setDrafts((ds) => (ds ?? []).filter((d) => keyOf(d) !== k)),
    [setDrafts],
  );
  return (
    <div className="flex flex-col gap-4" data-testid={testId}>
      <Switch checked={restricted} onChange={setRestricted} label={t('disk.restricted')} hint={sees ? hintOwner : hint} disabled={!drafts} />
      <section className="flex flex-col gap-1">
        <h3 className="text-caption font-semibold text-muted">{t('disk.accessWho')}</h3>
        <div className="flex flex-col overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-card)]">
          {ownerId ? <OwnerRow workspaceId={workspaceId} userId={ownerId} /> : null}
          {/* «Владелец видит приватное» (addenda 2026-10-14): the workspace owner as a fixed row — display only, not an override. */}
          {restricted && sees && wsOwnerId && wsOwnerId !== ownerId ? (
            <FixedAccessRow workspaceId={workspaceId} userId={wsOwnerId} kind="wsOwner" withRights className="h-11 border-b border-[var(--color-card-line)] px-3" />
          ) : null}
          {drafts === null ? (
            <div className="grid h-12 place-items-center">
              <Spinner />
            </div>
          ) : (
            drafts.map((d) => (
              <TargetRow key={keyOf(d)} workspaceId={workspaceId} draft={d} manageLevel={manageLevel} onLevel={setLevel} onRemove={remove} testId={testId} />
            ))
          )}
          {drafts && !drafts.length && !restricted ? <p className="px-3 py-2 text-caption text-muted">{inherited}</p> : null}
        </div>
        <MemberPicker
          open={adding}
          onOpenChange={setAdding}
          groups={groups}
          onSelect={(it) => {
            setAdding(false);
            const d: Draft =
              it.kind === 'role'
                ? {
                    targetType: PermissionTargetType.ROLE,
                    targetId: it.roleId,
                    level: 'view',
                  }
                : {
                    targetType: PermissionTargetType.USER,
                    targetId: it.userId,
                    level: 'view',
                  };
            setDrafts((ds) => (ds?.some((x) => keyOf(x) === keyOf(d)) ? ds : [...(ds ?? []), d]));
          }}
          placeholder={t('picker.searchPeople')}
          label={t('disk.accessAdd')}
          testId={`${testId}-picker`}
        >
          <Button variant="secondary" size="sm" className="mt-1 self-start" disabled={!drafts} data-testid={`${testId}-add`}>
            <Plus className="size-3.5" aria-hidden /> {t('disk.accessAdd')}
          </Button>
        </MemberPicker>
      </section>
      <TakeOverButton workspaceId={workspaceId} itemOwnerId={ownerId} isPrivate={restricted} name={itemName} run={onTakeOver} testId={`${testId}-take-over`} />
      <p className="text-caption text-faint">{footer}</p>
    </div>
  );
}

const LEVEL_TEXT: Record<Level, 'disk.level.view' | 'disk.level.edit' | 'disk.level.manage' | 'disk.level.deny'> = {
  view: 'disk.level.view',
  edit: 'disk.level.edit',
  manage: 'disk.level.manage',
  deny: 'disk.level.deny',
};

/**
 * CBF-309: «Доступ» for a viewer who cannot change it — the same look as the board's read-only tab
 * (CBF-266): the level as text, the owner, the rows with their level as text, whom to ask; no
 * switch, select, ×, picker or take-over. A guest gets the owner and whom to ask only (the server
 * sends a guest no overrides).
 */
function TreeAccessRead({
  workspaceId,
  ownerId,
  access,
  hint,
  hintOwner,
  inherited,
  footer,
  testId,
  manageLevel,
}: Omit<EditorProps, 'itemName' | 'onTakeOver'>): ReactNode {
  const { drafts, restricted, privateChain } = access;
  const sees = useOwnerSeesPrivate(workspaceId);
  const wsOwnerId = useWorkspaceOwnerId(workspaceId);
  const guest = useWorkspaces((s) => s.byId[workspaceId]?.members[myUserId()]?.role === WorkspaceRole.GUEST);
  const wsOwnerRow = restricted && sees && wsOwnerId && wsOwnerId !== ownerId;
  return (
    <div className="flex flex-col gap-4" data-testid={testId} data-readonly="">
      {guest ? null : <LevelRead restricted={restricted} privateChain={privateChain} inherited={access.inherited} inheritedText={inherited} hint={sees ? hintOwner : hint} loading={!drafts} />}
      <section className="flex flex-col gap-1">
        <h3 className="text-caption font-semibold text-muted">{t('disk.accessWho')}</h3>
        <div className="flex flex-col overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-card)]">
          {ownerId ? <OwnerRow workspaceId={workspaceId} userId={ownerId} readOnly /> : null}
          {wsOwnerRow ? <FixedAccessRow workspaceId={workspaceId} userId={wsOwnerId} kind="wsOwner" className="h-11 border-b border-[var(--color-card-line)] px-3 last:border-b-0" /> : null}
          {drafts === null ? (
            <div className="grid h-12 place-items-center">
              <Spinner />
            </div>
          ) : guest ? null : (
            drafts.map((d) => <ReadRow key={keyOf(d)} workspaceId={workspaceId} draft={d} testId={testId} />)
          )}
        </div>
        {drafts ? <WhoChangesTree workspaceId={workspaceId} ownerId={ownerId} drafts={drafts} privateChain={privateChain} inherited={access.inherited} manageLevel={manageLevel} generic={guest} testId={testId} /> : null}
      </section>
      {guest ? null : <p className="text-caption text-faint">{footer}</p>}
    </div>
  );
}

/** The level as text (CBF-309): «Только выбранные» with its hint, «Доступ как у … выше», or the workspace's. */
function LevelRead({
  restricted,
  privateChain,
  inherited,
  inheritedText,
  hint,
  loading,
}: {
  restricted: boolean;
  privateChain: boolean;
  inherited: boolean;
  inheritedText: string;
  hint: string;
  loading: boolean;
}): ReactNode {
  if (loading) return <div className="min-h-11" aria-hidden />;
  const [label, note] = restricted
    ? [t('disk.restricted'), hint]
    : inherited
      ? [inheritedText, privateChain ? t('treeAccess.privateAbove') : '']
      : [t('access.all'), t('treeAccess.allHint')];
  return (
    <div className="flex min-h-11 flex-col justify-center" data-testid="tree-access-level">
      <span className="flex items-center gap-1.5 text-body">
        {label}
        {restricted || privateChain ? <Lock className="size-3.5 shrink-0 text-muted" aria-hidden /> : null}
      </span>
      {note ? <span className="text-caption text-muted">{note}</span> : null}
    </div>
  );
}

/** How many names «whom to ask» lists before «и ещё N». */
const WHO_NAMES = 5;

/**
 * CBF-309: whom to ask — the owner, people with «Управление» on this item (the Disk) and, in a
 * private chain, the workspace owner while they see private items; administrators by role (not
 * named) outside a private chain. What this view cannot know (MANAGE given above on the Disk) is
 * said in words. Generic for a guest or when nobody is known. Its own member subscription.
 */
function WhoChangesTree({
  workspaceId,
  ownerId,
  drafts,
  privateChain,
  inherited,
  manageLevel,
  generic,
  testId,
}: {
  workspaceId: string;
  ownerId: string;
  drafts: readonly Draft[];
  privateChain: boolean;
  inherited: boolean;
  manageLevel: boolean;
  generic: boolean;
  testId: string;
}): ReactNode {
  const members = useWorkspaces((s) => s.byId[workspaceId]?.members);
  const sees = useOwnerSeesPrivate(workspaceId);
  const wsOwnerId = useWorkspaceOwnerId(workspaceId);
  const text = useMemo(() => {
    const fallback = !privateChain ? t('treeAccess.whoPublic') : manageLevel ? t('treeAccess.whoPrivateManage') : t('treeAccess.whoPrivate');
    if (generic || !members) return fallback;
    const me = myUserId();
    const ids = [ownerId, ...drafts.filter((d) => d.targetType === PermissionTargetType.USER && d.level === 'manage').map((d) => d.targetId)];
    if (privateChain && sees) ids.push(wsOwnerId);
    const names = [...new Set(ids)]
      .filter((id) => id && id !== me && members[id])
      .map((id) => members[id]?.nickname || members[id]?.user?.displayName || '')
      .filter(Boolean);
    if (!names.length) return fallback;
    const list = names.length > WHO_NAMES ? t('treeAccess.andMore', { names: names.slice(0, WHO_NAMES).join(', '), n: names.length - WHO_NAMES }) : names.join(', ');
    if (!privateChain) return t('treeAccess.whoNamedPublic', { names: list });
    return manageLevel && inherited ? t('treeAccess.whoNamedAbove', { names: list }) : t('treeAccess.whoNamed', { names: list });
  }, [members, sees, wsOwnerId, ownerId, drafts, privateChain, inherited, manageLevel, generic]);
  return (
    <p className="flex items-start gap-1.5 pt-1 text-caption text-muted" data-testid={`${testId}-who`}>
      <Lock className="mt-px size-3.5 shrink-0" aria-hidden />
      <span>{text}</span>
    </p>
  );
}

/** A row of the read-only list: the target and its level as text. */
const ReadRow = memo(function ReadRow({ workspaceId, draft, testId }: { workspaceId: string; draft: Draft; testId: string }): ReactNode {
  const role = useWorkspaces((s) => (draft.targetType === PermissionTargetType.ROLE ? s.byId[workspaceId]?.roles.find((r) => r.id === draft.targetId) : undefined));
  const user = draft.targetType === PermissionTargetType.USER;
  const guest = useWorkspaces((s) => user && s.byId[workspaceId]?.members[draft.targetId]?.role === WorkspaceRole.GUEST);
  const name = user ? memberName(workspaceId, draft.targetId) : role ? `@${roleName(role)}` : draft.targetId;
  return (
    <div className="flex h-11 items-center gap-2.5 border-b border-[var(--color-card-line)] px-3 last:border-b-0" data-testid={`${testId}-row`}>
      {user ? (
        <MemberAvatar workspaceId={workspaceId} userId={draft.targetId} size={24} />
      ) : (
        <span className="grid size-6 shrink-0 place-items-center rounded-full bg-[var(--color-fill-hover)] text-caption font-semibold text-muted" aria-hidden>
          @
        </span>
      )}
      <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body">
        <span className="truncate">{name}</span>
        {role ? <RoleMark role={role.builtin} tone="muted" /> : null}
        {guest ? <span className="shrink-0 text-caption text-muted">{t('disk.guest')}</span> : null}
      </span>
      <span className={cx('shrink-0 text-right text-caption', draft.level === 'deny' ? 'text-danger-text' : 'text-muted')} data-testid={`${testId}-level-text`}>
        {t(LEVEL_TEXT[draft.level])}
      </span>
    </div>
  );
});

function OwnerRow({ workspaceId, userId, readOnly = false }: { workspaceId: string; userId: string; readOnly?: boolean }): ReactNode {
  const name = useMemberName(workspaceId, userId);
  return (
    <div className={cx('flex h-11 items-center gap-2.5 border-b border-[var(--color-card-line)] px-3', readOnly && 'last:border-b-0')}>
      <MemberAvatar workspaceId={workspaceId} userId={userId} size={24} />
      <span className="min-w-0 flex-1 truncate text-body">{name}</span>
      {readOnly ? (
        // Read-only rows have no «×» slot: every label ends at the row's edge.
        <span className="shrink-0 text-right text-caption text-muted">{t('disk.owner')}</span>
      ) : (
        <>
          {/* Same columns as TargetRow: the label ends where the selects end, a spacer holds the «×» slot. */}
          <span className="w-36 shrink-0 pr-2.5 text-right text-caption text-muted">{t('disk.owner')}</span>
          <span className="size-7 shrink-0 mobile:tap-size" aria-hidden />
        </>
      )}
    </div>
  );
}

const TargetRow = memo(function TargetRow({
  workspaceId,
  draft,
  manageLevel,
  onLevel,
  onRemove,
  testId,
}: {
  workspaceId: string;
  draft: Draft;
  manageLevel: boolean;
  onLevel: (k: string, l: Level) => void;
  onRemove: (k: string) => void;
  testId: string;
}): ReactNode {
  const role = useWorkspaces((s) => (draft.targetType === PermissionTargetType.ROLE ? s.byId[workspaceId]?.roles.find((r) => r.id === draft.targetId) : undefined));
  const user = draft.targetType === PermissionTargetType.USER;
  const guest = useWorkspaces((s) => user && s.byId[workspaceId]?.members[draft.targetId]?.role === WorkspaceRole.GUEST);
  const name = user ? memberName(workspaceId, draft.targetId) : role ? `@${roleName(role)}` : draft.targetId;
  const k = keyOf(draft);
  return (
    <div className="flex h-11 items-center gap-2.5 border-b border-[var(--color-card-line)] px-3 last:border-b-0" data-testid={`${testId}-row`}>
      {user ? (
        <MemberAvatar workspaceId={workspaceId} userId={draft.targetId} size={24} />
      ) : (
        <span className="grid size-6 shrink-0 place-items-center rounded-full bg-[var(--color-fill-hover)] text-caption font-semibold text-muted" aria-hidden>
          @
        </span>
      )}
      <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body">
        <span className="truncate">{name}</span>
        {role ? <RoleMark role={role.builtin} tone="muted" /> : null}
        {guest ? <span className="shrink-0 text-caption text-muted">{t('disk.guest')}</span> : null}
      </span>
      <span className="w-36 shrink-0">
        <Select value={draft.level} onChange={(e) => onLevel(k, e.target.value as Level)} aria-label={t('disk.level', { name })} data-testid={`${testId}-level`}>
          <option value="view">{t('disk.level.view')}</option>
          <option value="edit">{t('disk.level.edit')}</option>
          {manageLevel && user && !guest ? <option value="manage">{t('disk.level.manage')}</option> : null}
          <option value="deny">{t('disk.level.deny')}</option>
        </Select>
      </span>
      <IconButton size="sm" label={t('perm.removeTarget', { name })} onClick={() => onRemove(k)} data-testid={`${testId}-remove`}>
        <X className="size-3.5" aria-hidden />
      </IconButton>
    </div>
  );
});
