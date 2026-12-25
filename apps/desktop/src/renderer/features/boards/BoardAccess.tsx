import { PermissionTargetType, RoomPermissionOverrideSchema, WorkspaceRole, type Board, type Role } from '@calaba/protocol';
import { create } from '@bufbuild/protobuf';
import { Check, ChevronDown, Plus, UsersRound, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { confirmAction } from '../../components/Confirm';
import type { PickerGroup } from '../../components/picker/pickerModel';
import * as Dropdown from '../../components/radix/dropdown-menu';
import { Button, Card, IconButton, Row, Tip, Toggle, cx } from '../../components/ui';
import { plural, t } from '../../i18n';
import {
  BOARD_LEVELS,
  addedOverride,
  beforePrivate,
  boardLevelOf,
  boardManagers,
  levelBits,
  mayReplaceOverride,
  memberBoardLevelBits,
  overrideListed,
  replaceOverride,
  rightsOverride,
  roleBoardLevelBits,
  withDrafts,
  type BoardLevel,
} from '../../lib/boards/access';
import { accessLevelOf, accessSteps, compactDrafts, isPrivateObject, toDrafts, type AccessLevel, type OverrideDraft } from '../../lib/permissions';
import { isFullRole, rolesOfMember, sortRoles } from '../../lib/roles';
import { updateBoard } from '../../services/boards';
import { boardsApi } from '../../services/boardsApi';
import { useBoards } from '../../stores/boards';
import { myUserId } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { memberName, useWorkspaces } from '../../stores/workspaces';
import { BotBadge, RoleMark, roleName } from '../people/MemberBits';
import { MemberPicker } from '../people/MemberPicker';
import { memberItems, type PeoplePickItem, type RolePickItem } from '../people/memberPickItems';
import { FixedAccessRow, PrivateFixedRows, TakeOverButton, useOwnerSeesPrivate, useWorkspaceOwnerId } from '../people/PrivateAccess';
import { WhoChangesAccess } from '../people/WhoChangesAccess';
import { menuBox, menuItem } from '../shell/menu';
import { AccessLevelPicker } from '../workspace/AccessLevel';
import { MemberAvatar } from './menus';
import { CREATE_TASKS, EDIT_TASKS, MANAGE_BOARD, VIEW_BOARD, mayManageAccess } from './model';

/*
 * «Доступ» of a board: who sees it (everyone / only the chosen), then one list of people and roles,
 * each with one level — the rights they really have, computed by the shared permission rule. Every
 * choice is saved at once. CBF-266: without MANAGE_BOARD the same list is text only; a task-scoped
 * viewer gets the creator and whom to ask (the server sends them no overrides, boards.ScopedForm).
 */

const { ROLE, USER } = PermissionTargetType;
const rowClass = 'flex min-h-12 items-center gap-2.5 px-3 py-1.5';

/**
 * «Позванные по карточкам: N» of a private board (ADR-0076): members who see only the cards they
 * were invited to. Its own fetch: nothing else re-renders. Nobody — no line.
 */
function TaskScopedCount({ boardId }: { boardId: string }): ReactNode {
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    void boardsApi
      .permissions(boardId)
      .then((r) => live && setN(r.taskScopedCount))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [boardId]);
  if (!n) return null;
  return (
    <div className="px-3 py-2 text-caption text-muted" data-testid="board-access-invited">
      <p className="text-fg">{t('boards.invitedByCards', { n })}</p>
      <p>{t('boards.invitedByCardsHint')}</p>
    </div>
  );
}

/**
 * CBF-266: whom to ask — one line in a read-only «Доступ». A viewer of the whole board gets the
 * names (boardManagers over the overrides they already hold); a task-scoped viewer has no
 * overrides, so the line stays generic.
 */
function BoardWhoChangesAccess({ board, restricted }: { board: Board; restricted: boolean }): ReactNode {
  const members = useWorkspaces((s) => s.byId[board.workspaceId]?.members);
  const roles = useWorkspaces((s) => s.byId[board.workspaceId]?.roles);
  // The owner's «видит приватное» decides whether the owner manages a private board.
  const sees = useOwnerSeesPrivate(board.workspaceId);
  const names = useMemo(() => {
    if (board.taskScoped || !members || !roles) return [];
    // This viewer is read-only by the server's word: never name them, whatever the local count says.
    const me = myUserId();
    return boardManagers(board, roles, Object.values(members), sees)
      .filter((m) => m.user?.id !== me)
      .map((m) => m.nickname || m.user?.displayName || '')
      .filter(Boolean);
  }, [board, members, roles, sees]);
  return <WhoChangesAccess names={names} generic={t(restricted ? 'boards.access.whoPrivate' : 'boards.access.whoPublic')} testId="board-access-who" />;
}

/** The level of a row as a menu: every option says what it lets the target do. */
function LevelMenu({ name, level, options, disabled, allowed, onPick }: { name: string; level: BoardLevel | 'custom'; options: readonly BoardLevel[]; disabled: boolean; allowed: (l: BoardLevel) => boolean; onPick: (l: BoardLevel) => void }): ReactNode {
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`${t('boards.access.level', { name })} — ${t(`boards.access.level.${level}`)}`}
          data-testid="board-access-level"
          className="tap-hit inline-flex h-7 max-w-44 shrink-0 items-center gap-1 rounded-[var(--radius-control)] px-2 text-body text-fg hover:bg-hover data-[state=open]:bg-active mobile:-ml-2 mobile:max-w-full"
        >
          <span className="min-w-0 truncate">{t(`boards.access.level.${level}`)}</span>
          <ChevronDown className="size-3.5 shrink-0 text-muted" aria-hidden />
        </button>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={cx(menuBox, 'w-[27rem] max-w-[calc(100vw-32px)]')} sideOffset={4} align="end" collisionPadding={16} data-testid="board-access-level-menu">
          <Dropdown.RadioGroup value={level} onValueChange={(v) => v !== level && onPick(v as BoardLevel)}>
            {options.map((l) => {
              const ok = allowed(l);
              return (
                <Dropdown.RadioItem key={l} value={l} disabled={!ok} className={cx(menuItem, 'group !h-auto !whitespace-normal py-1.5')} data-testid={`board-access-level-${l}`}>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span>{t(`boards.access.level.${l}`)}</span>
                    <span className="text-caption text-muted group-data-[highlighted]:text-accent-fg">{t(ok ? `boards.access.level.${l}Hint` : 'boards.access.cannot')}</span>
                  </span>
                  {l === level ? <Check className="size-4 shrink-0" aria-hidden /> : null}
                </Dropdown.RadioItem>
              );
            })}
          </Dropdown.RadioGroup>
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** What a set of rights that is no level lets its target do, in words («Особые права»). */
const RIGHTS = [
  [VIEW_BOARD, 'boards.perm.view'],
  [CREATE_TASKS, 'boards.perm.create'],
  [EDIT_TASKS, 'boards.perm.edit'],
  [MANAGE_BOARD, 'boards.perm.manage'],
] as const;
const rightsText = (bits: bigint): string =>
  RIGHTS.filter(([bit]) => bits & bit)
    .map(([, k]) => t(k))
    .join(' · ');

const scrollToRow = (el: HTMLElement | null): void => el?.scrollIntoView({ block: 'nearest' });

interface AccessRow {
  key: string;
  target: Pick<OverrideDraft, 'targetType' | 'targetId'>;
  name: string;
  caption: string;
  bits: bigint;
  /** Set for a role row. */
  role?: Role;
  bot?: boolean;
  creator?: boolean;
  /** «Все участники пространства» of a public board. */
  everyone?: boolean;
  /** Owner / admin of a public board: overrides do not apply to them. */
  full?: boolean;
}

export function AccessTab({ board }: { board: Board }): ReactNode {
  const readOnly = !mayManageAccess(board.permissions);
  const restricted = isPrivateObject(board);
  const ws = board.workspaceId;
  const allRoles = useWorkspaces((s) => s.byId[ws]?.roles);
  const members = useWorkspaces((s) => s.byId[ws]?.members);
  const ownerFixed = useOwnerSeesPrivate(ws) && restricted;
  const ownerId = useWorkspaceOwnerId(ws);
  const roles = useMemo(() => sortRoles(allRoles ?? []), [allRoles]);
  // The list follows the board; what is being saved stands in for it until the answer.
  const [pending, setPending] = useState<OverrideDraft[] | null>(null);
  const [switching, setSwitching] = useState(false);
  const [adding, setAdding] = useState(false);
  /** The row added last: tinted and scrolled to. */
  const [fresh, setFresh] = useState('');
  const busy = switching || pending !== null;
  const drafts = useMemo(() => pending ?? toDrafts(board.permissionOverrides), [pending, board.permissionOverrides]);
  const findDraft = (x: AccessRow['target']): OverrideDraft | undefined => drafts.find((d) => d.targetType === x.targetType && d.targetId === x.targetId);

  const rows = useMemo((): AccessRow[] => {
    const view = withDrafts(board, drafts);
    const roleRow = (r: Role): AccessRow => {
      const everyone = r.builtin === WorkspaceRole.MEMBER;
      const n = Object.values(members ?? {}).filter((m) => m.role !== WorkspaceRole.GUEST && rolesOfMember(roles, m).some((x) => x.id === r.id)).length;
      return {
        key: `role:${r.id}`,
        target: { targetType: ROLE, targetId: r.id },
        name: everyone ? t('boards.access.everyone') : `@${roleName(r)}`,
        caption: everyone && !restricted ? t('boards.access.everyoneHint') : plural('boards.access.roleCount', n),
        bits: roleBoardLevelBits(view, roles, r.id),
        role: r,
        everyone: everyone && !restricted,
      };
    };
    const userRow = (id: string): AccessRow => {
      const m = members?.[id];
      const held = m ? rolesOfMember(roles, m) : [];
      return {
        key: `user:${id}`,
        target: { targetType: USER, targetId: id },
        name: memberName(ws, id),
        caption: held
          .filter((r) => r.builtin !== WorkspaceRole.MEMBER)
          .map(roleName)
          .join(', '),
        bits: m ? memberBoardLevelBits(view, roles, m) : 0n,
        bot: !!m?.user?.isBot,
        creator: id === board.createdBy,
        full: !restricted && held.some(isFullRole),
      };
    };
    const out: AccessRow[] = [];
    const base = roles.find((r) => r.builtin === WorkspaceRole.MEMBER);
    if (!restricted && base) out.push(roleRow(base));
    // A creator who left the workspace is a FixedAccessRow: they hold no rights.
    if (board.createdBy && members?.[board.createdBy] && !(ownerFixed && board.createdBy === ownerId)) out.push(userRow(board.createdBy));
    for (const r of roles) {
      if (r.builtin === WorkspaceRole.GUEST || (r === base && !restricted)) continue;
      if (restricted ? ownerFixed && r.builtin === WorkspaceRole.OWNER : isFullRole(r)) continue;
      const d = drafts.find((x) => x.targetType === ROLE && x.targetId === r.id);
      const row = roleRow(r);
      if (d && overrideListed(board, d, row.bits)) out.push(row);
    }
    const people = drafts
      .filter((d) => d.targetType === USER && d.targetId !== board.createdBy && !(ownerFixed && d.targetId === ownerId))
      .map((d) => ({ d, row: userRow(d.targetId) }))
      .filter(({ d, row }) => overrideListed(board, d, row.bits))
      .map(({ row }) => row)
      .sort((a, b) => a.name.localeCompare(b.name));
    return [...out, ...people];
  }, [board, drafts, members, ownerFixed, ownerId, restricted, roles, ws]);

  /** The overrides with `target`'s replaced by `next` (or dropped); resolves to whether it was saved. */
  const replace = async (target: AccessRow['target'], next: OverrideDraft | undefined): Promise<boolean> => {
    const list = compactDrafts(next ? replaceOverride(board, roles, drafts, next) : drafts.filter((d) => d.targetType !== target.targetType || d.targetId !== target.targetId));
    const me = members?.[myUserId()];
    if (me && !(memberBoardLevelBits(withDrafts(board, list), roles, me) & MANAGE_BOARD)) {
      if (!(await confirmAction(t('boards.access.loseT'), t('boards.access.lose', { name: board.name }), t('boards.access.loseA')))) return false;
    }
    return save(list);
  };
  const save = async (list: OverrideDraft[]): Promise<boolean> => {
    setPending(list);
    try {
      const r = await boardsApi.setPermissions(board.id, { overrides: list.map((d) => create(RoomPermissionOverrideSchema, d)) });
      if (r.board) useBoards.getState().upsertBoard(r.board);
      return true;
    } catch (e: unknown) {
      toast.fail(e, t('boards.err.save'));
      return false;
    } finally {
      setPending(null);
    }
  };
  const overrideFor = (x: Pick<AccessRow, 'target'>, l: BoardLevel): OverrideDraft => rightsOverride(board, roles, drafts, x.target, levelBits(l));
  const setBoardLevel = (to: AccessLevel): void => {
    setSwitching(true);
    const own = to === 'private' ? beforePrivate(drafts, myUserId()) : null;
    void (own ? save(compactDrafts(own)) : Promise.resolve(true))
      .then((ok) => (ok ? accessSteps(accessLevelOf(board), to).reduce<Promise<unknown>>((p, body) => p.then(() => updateBoard(board.id, body)), Promise.resolve()) : undefined))
      .finally(() => setSwitching(false));
  };
  const add = (item: PeoplePickItem): void => {
    setAdding(false);
    const view = withDrafts(board, drafts);
    const member = item.kind === 'member' ? members?.[item.userId] : undefined;
    const now = item.kind === 'role' ? roleBoardLevelBits(view, roles, item.roleId) : member ? memberBoardLevelBits(view, roles, member) : 0n;
    const target = item.kind === 'role' ? { targetType: ROLE, targetId: item.roleId } : { targetType: USER, targetId: item.userId };
    setFresh(item.kind === 'role' ? item.id : `user:${item.userId}`);
    void replace(target, addedOverride(board, roles, drafts, target, now, board.permissions));
  };

  const pickGroups = useMemo((): Array<PickerGroup<PeoplePickItem>> => {
    const listed = new Set(rows.map((r) => r.key));
    const people = memberItems(Object.values(members ?? {}), {
      roles,
      decorate: (m) => {
        const id = m.user?.id ?? '';
        if (m.role === WorkspaceRole.GUEST) return { disabled: true, note: t('boards.perm.noGuests') };
        if (listed.has(`user:${id}`)) return { disabled: true, note: t('picker.listed') };
        if (restricted ? ownerFixed && id === ownerId : rolesOfMember(roles, m).some(isFullRole)) return { disabled: true, note: t('access.fullAccess') };
        return undefined;
      },
    });
    const rs = roles
      .filter((r) => r.builtin !== WorkspaceRole.GUEST && (restricted ? !(ownerFixed && r.builtin === WorkspaceRole.OWNER) : !isFullRole(r)))
      .map((r): RolePickItem => {
        const on = listed.has(`role:${r.id}`);
        return { kind: 'role', id: `role:${r.id}`, roleId: r.id, role: r.builtin, color: r.color, label: roleName(r), note: on ? t('picker.listed') : '', search: [roleName(r), r.name], ...(on ? { disabled: true } : {}) };
      });
    return [
      { id: 'members', label: t('picker.members'), items: people },
      { id: 'roles', label: t('picker.roles'), items: rs },
    ];
  }, [members, ownerFixed, ownerId, restricted, roles, rows]);

  // A task-scoped viewer (CBF-266): who made the board and whom to ask, nothing of its rules.
  if (board.taskScoped) {
    return (
      <Card title={t('boards.access')}>
        <div className="flex flex-col gap-1 px-3 py-2" data-testid="board-access-reduced">
          {restricted ? <PrivateFixedRows workspaceId={ws} creatorId={board.createdBy} isPrivate /> : board.createdBy ? <FixedAccessRow workspaceId={ws} userId={board.createdBy} kind="creator" /> : null}
          <BoardWhoChangesAccess board={board} restricted={restricted} />
        </div>
      </Card>
    );
  }
  const creatorLeft = !!board.createdBy && !!members && !members[board.createdBy];
  return (
    <>
      {/* ADR-0058 addendum 2026-10-14: «Для всех» / «Только выбранные»; text without MANAGE_BOARD (CBF-266). */}
      <Card title={t('room.whoSees')} footer={restricted && readOnly ? t('boards.set.privateHint') : undefined}>
        <AccessLevelPicker value={accessLevelOf(board)} disabled={busy} onChange={setBoardLevel} kind="board" workspaceId={ws} readOnly={readOnly} />
      </Card>
      <section className="flex flex-col gap-1.5" data-settings-row data-testid="board-access">
        <div className="flex min-h-7 items-center justify-between gap-3">
          <h3 className="px-1 text-caption font-semibold text-muted" data-settings-label>
            {t('boards.access.people')}
          </h3>
          {readOnly ? null : (
            <MemberPicker open={adding} onOpenChange={setAdding} groups={pickGroups} onSelect={add} placeholder={t('picker.searchPeople')} label={t('access.add')} align="end" testId="board-access-picker">
              <Button variant="secondary" size="sm" disabled={busy} data-testid="board-access-add">
                <Plus className="size-3.5" aria-hidden /> {t('boards.access.add')}
              </Button>
            </MemberPicker>
          )}
        </div>
        <div className="divide-y divide-[var(--color-card-line)] overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-card)]">
          {creatorLeft ? <FixedAccessRow workspaceId={ws} userId={board.createdBy} kind="creator" className={rowClass} /> : null}
          {ownerFixed && ownerId ? <FixedAccessRow workspaceId={ws} userId={ownerId} kind={ownerId === board.createdBy ? 'creator' : 'wsOwner'} className={rowClass} /> : null}
          {rows.map((x) => {
            const cur = findDraft(x.target);
            const level = boardLevelOf(x.bits);
            const caption = level === 'custom' && !x.full ? rightsText(x.bits) : x.caption;
            // The creator always sees their private board; a bot has no «own tasks»; «no access» for everyone is the private level.
            const options = BOARD_LEVELS.filter((l) => !(l === 'none' && x.everyone) && !(l === 'own' && x.bot) && !((l === 'none' || l === 'own') && x.creator && restricted));
            const removable = !x.everyone && !x.creator && !!cur;
            const mayRemove = mayReplaceOverride(board.permissions, cur, undefined);
            return (
              <div key={x.key} ref={x.key === fresh ? scrollToRow : undefined} className={cx(rowClass, x.key === fresh && 'bg-hover')} data-testid="board-access-row">
                {x.role ? (
                  <span className="grid size-7 shrink-0 place-items-center rounded-full bg-[var(--color-fill-hover)] text-caption font-semibold text-muted" aria-hidden>
                    {x.everyone ? <UsersRound className="size-4" /> : '@'}
                  </span>
                ) : (
                  <MemberAvatar workspaceId={ws} userId={x.target.targetId} size={28} />
                )}
                {/* Phone: the level under the name — side by side both would be cut. */}
                <div className="flex min-w-0 flex-1 items-center gap-2.5 mobile:flex-col mobile:items-start mobile:gap-0">
                  <span className="flex min-w-0 max-w-full flex-1 flex-col">
                    <span className="flex items-center gap-1.5 text-body">
                      <span className="min-w-0 truncate">{x.name}</span>
                      {x.role && !x.everyone ? <RoleMark role={x.role.builtin} tone="muted" /> : null}
                      {x.bot ? <BotBadge /> : null}
                      {x.creator ? <span className="shrink-0 text-caption text-muted">· {t('access.creator')}</span> : null}
                    </span>
                    {caption ? <span className="truncate text-caption text-muted mobile:whitespace-normal">{caption}</span> : null}
                  </span>
                  {x.full || readOnly ? (
                    <span className="shrink-0 px-2 text-body text-muted mobile:px-0" data-testid="board-access-value">
                      {t(x.full ? 'access.fullAccess' : `boards.access.level.${level}`)}
                    </span>
                  ) : (
                    <LevelMenu
                      name={x.name}
                      level={level}
                      options={options}
                      disabled={busy}
                      allowed={(l) => mayReplaceOverride(board.permissions, cur, overrideFor(x, l))}
                      onPick={(l) => void replace(x.target, overrideFor(x, l))}
                    />
                  )}
                </div>
                {readOnly ? null : removable ? (
                  <Tip label={t(mayRemove ? 'boards.access.removeTip' : 'boards.access.cannot', { name: x.name })}>
                    <IconButton size="sm" className="rounded-full" label={t('boards.access.removeTip', { name: x.name })} disabled={busy || !mayRemove} onClick={() => void replace(x.target, undefined)} data-testid="board-access-remove">
                      <X className="size-3.5" aria-hidden />
                    </IconButton>
                  </Tip>
                ) : (
                  <span className="size-7 shrink-0 mobile:tap-size" aria-hidden />
                )}
              </div>
            );
          })}
          {restricted ? null : (
            <div className={rowClass} data-testid="board-access-admins">
              <span className="grid size-7 shrink-0 place-items-center rounded-full bg-[var(--color-fill-hover)] text-caption font-semibold text-muted" aria-hidden>
                @
              </span>
              <div className="flex min-w-0 flex-1 items-center gap-2.5 mobile:flex-col mobile:items-start mobile:gap-0">
                <span className="min-w-0 max-w-full flex-1 truncate text-body">{t('boards.access.admins')}</span>
                <span className="shrink-0 px-2 text-body text-muted mobile:px-0">{t('access.fullAccess')}</span>
              </div>
              {readOnly ? null : <span className="size-7 shrink-0 mobile:tap-size" aria-hidden />}
            </div>
          )}
          {restricted && !readOnly ? <TaskScopedCount boardId={board.id} /> : null}
        </div>
        {restricted && !readOnly && rows.every((x) => x.creator) ? <p className="px-1 text-caption text-muted">{t('boards.access.empty')}</p> : null}
        {readOnly ? <BoardWhoChangesAccess board={board} restricted={restricted} /> : null}
        {readOnly ? null : (
          <TakeOverButton
            workspaceId={ws}
            itemOwnerId={board.createdBy}
            isPrivate={restricted}
            name={board.name}
            run={() => boardsApi.takeOver(board.id).then((r) => r.board && useBoards.getState().upsertBoard(r.board))}
            testId="board-take-over"
          />
        )}
      </section>
      {/* CBF-248, ADR-0182: what people without access see of this board's tasks in «Связи». */}
      <Card title={t('boards.relTitles.card')}>
        <Row label={t('boards.relTitles.label')} hint={t('boards.relTitles.hint')}>
          {readOnly ? (
            <span className="text-body text-muted" data-testid="board-rel-titles-read">
              {t(board.relationTitles ? 'boards.access.on' : 'boards.access.off')}
            </span>
          ) : (
            <Toggle label={t('boards.relTitles.label')} checked={board.relationTitles} onChange={(v) => void updateBoard(board.id, { relationTitles: v })} />
          )}
        </Row>
      </Card>
    </>
  );
}
