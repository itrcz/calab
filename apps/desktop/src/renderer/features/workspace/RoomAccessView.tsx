import { PERMISSION_BITS, PermissionTargetType, WorkspaceRole, type Room } from '@calaba/protocol';
import { useMemo, useState, type ReactNode } from 'react';
import { Avatar } from '../../components/Avatar';
import { Card, cx } from '../../components/ui';
import { t } from '../../i18n';
import { accessLevelOf, isPrivateObject, triOf } from '../../lib/permissions';
import { roomManagers, ruledOverrides, showsRules, visibleRoomBits } from '../../lib/roomAccess';
import { roleColorCss } from '../../lib/roles';
import { useRooms } from '../../stores/rooms';
import { useSession } from '../../stores/session';
import { memberName, useMemberRoles, useWorkspaces } from '../../stores/workspaces';
import { RoleMark, roleName } from '../people/MemberBits';
import { FixedAccessRow, PrivateFixedRows, useOwnerSeesPrivate } from '../people/PrivateAccess';
import { TriValue, WhoChangesAccess } from '../people/WhoChangesAccess';
import { AccessLevelPicker } from './AccessLevel';
import { PERM_LABEL } from './RoomDialogs';

/*
 * Room settings → «Доступ» for a viewer who does not manage the room (CBF-309; boards: CBF-266):
 * everything is text, nothing mutates. The level, the creator (and the owner while they see
 * private), whom to ask, then the roles and people the room has rules for, with their rights as
 * allow / deny. A guest gets the level, the creator and the generic «whom to ask» only. The data is
 * Room.permission_overrides every viewer already holds; the server (PUT needs MANAGE_ROOM) is as is.
 */

/** «Whom to ask» of a room: its own subscription to the member list, nothing else re-renders with it. */
function RoomWho({ room, names }: { room: Room; names: boolean }): ReactNode {
  const members = useWorkspaces((s) => s.byId[room.workspaceId]?.members);
  const roles = useWorkspaces((s) => s.byId[room.workspaceId]?.roles);
  const sees = useOwnerSeesPrivate(room.workspaceId);
  const me = useSession((s) => s.me?.user?.id ?? '');
  const list = useMemo(() => {
    if (!names || !members || !roles) return [];
    // This viewer is read-only by the server's word: never name them, whatever the local count says.
    return roomManagers(room, roles, Object.values(members), sees)
      .filter((m) => m.user?.id !== me)
      .map((m) => m.nickname || m.user?.displayName || '')
      .filter(Boolean);
  }, [names, room, members, roles, sees, me]);
  return <WhoChangesAccess names={list} generic={t(isPrivateObject(room) ? 'room.access.whoPrivate' : 'room.access.whoPublic')} testId="room-access-who" />;
}

interface Target {
  key: string;
  label: string;
  userId: string;
  roleId: string;
  color: number;
  builtin: WorkspaceRole | undefined;
  allow: bigint;
  deny: bigint;
}

function Rules({ room }: { room: Room }): ReactNode {
  // Two stable references, not the whole entry (it changes with voice / presence of the workspace).
  const roles = useWorkspaces((s) => s.byId[room.workspaceId]?.roles);
  const members = useWorkspaces((s) => s.byId[room.workspaceId]?.members);
  const [selected, setSelected] = useState('');
  const bits = useMemo(() => visibleRoomBits(room), [room]);
  // Only what the viewer's store resolves to a name: an id it cannot name is never shown. A target
  // whose rules are all outside the listed rights (a voice bit in a text room) would be an empty table.
  const targets = useMemo((): Target[] => {
    const out: Target[] = [];
    for (const o of ruledOverrides(room)) {
      if (!bits.some((name) => triOf(o, PERMISSION_BITS[name]) !== 'inherit')) continue;
      const base = { key: `${o.targetType}:${o.targetId}`, allow: o.allow, deny: o.deny };
      if (o.targetType === PermissionTargetType.ROLE) {
        const r = roles?.find((x) => x.id === o.targetId);
        if (r) out.push({ ...base, label: `@${roleName(r)}`, userId: '', roleId: r.id, color: r.color, builtin: r.builtin });
      } else if (members?.[o.targetId]) {
        out.push({ ...base, label: memberName(room.workspaceId, o.targetId), userId: o.targetId, roleId: '', color: 0, builtin: undefined });
      }
    }
    return [...out.filter((x) => x.roleId), ...out.filter((x) => x.userId)];
  }, [room, roles, members, bits]);
  const current = targets.find((x) => x.key === selected) ?? targets[0];
  if (!current) {
    return (
      <p className="px-1 text-body text-muted" data-testid="room-access-no-rules">
        {t('room.access.noRules')}
      </p>
    );
  }
  const shown = bits.filter((name) => triOf(current, PERMISSION_BITS[name]) !== 'inherit');
  return (
    <div className="flex gap-4 mobile:flex-col" data-testid="room-access-rules">
      <div className="flex w-52 shrink-0 flex-col gap-0.5 mobile:w-full">
        {targets.map((x) => {
          const on = current.key === x.key;
          const m = x.userId ? members?.[x.userId] : undefined;
          return (
            <button
              key={x.key}
              type="button"
              aria-pressed={on}
              onClick={() => setSelected(x.key)}
              className={cx('flex h-8 min-w-0 items-center gap-1.5 rounded-[var(--radius-row)] px-2 text-left text-body', on ? 'bg-accent-strong text-accent-fg' : 'text-fg hover:bg-hover')}
              data-testid="room-access-target"
            >
              {m ? (
                <Avatar userId={x.userId} name={x.label} {...(m.user?.avatarFileId ? { fileId: m.user.avatarFileId } : {})} size={20} />
              ) : (
                <span className="grid size-5 shrink-0 place-items-center" aria-hidden>
                  <span className="size-2.5 rounded-full" style={{ background: x.color ? roleColorCss(x.color) : 'var(--color-label-tertiary)' }} />
                </span>
              )}
              <span className="min-w-0 truncate">{x.label}</span>
              {x.builtin !== undefined && x.roleId ? <RoleMark role={x.builtin} tone={on ? 'inherit' : 'role'} /> : null}
            </button>
          );
        })}
      </div>
      <div className="min-w-0 flex-1">
        <table className="w-full overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-card)] text-body">
          <caption className="sr-only">{current.label}</caption>
          <tbody>
            {shown.map((name) => (
              <tr key={name} className="border-b border-[var(--color-card-line)] last:border-b-0" data-settings-row>
                <th scope="row" className="px-3 py-2 text-left font-normal">
                  <span data-settings-label>{t(PERM_LABEL[name])}</span>
                </th>
                <td className="w-32 px-3 py-2 text-right">
                  <TriValue value={triOf(current, PERMISSION_BITS[name])} testId="room-access-value" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="px-1 pt-2 text-caption text-muted">{t('room.access.restFooter')}</p>
      </div>
    </div>
  );
}

export function RoomAccessView({ roomId }: { roomId: string }): ReactNode {
  const room = useRooms((s) => s.byId[roomId]);
  const me = useSession((s) => s.me?.user?.id ?? '');
  const roles = useMemberRoles(room?.workspaceId, me);
  if (!room) return null;
  const priv = isPrivateObject(room);
  const rules = showsRules(roles);
  return (
    <>
      <Card title={t('room.accessCard')} footer={priv ? t('room.access.privateRead') : undefined}>
        <AccessLevelPicker value={accessLevelOf(room)} disabled onChange={() => undefined} kind="room" workspaceId={room.workspaceId} readOnly />
        <div className="flex flex-col gap-1 px-3 pb-2" data-testid="room-access-fixed">
          {priv ? (
            <PrivateFixedRows workspaceId={room.workspaceId} creatorId={room.createdBy} isPrivate />
          ) : room.createdBy ? (
            <FixedAccessRow workspaceId={room.workspaceId} userId={room.createdBy} kind="creator" />
          ) : null}
          <RoomWho room={room} names={rules} />
        </div>
      </Card>
      {rules ? <Rules room={room} /> : null}
    </>
  );
}
