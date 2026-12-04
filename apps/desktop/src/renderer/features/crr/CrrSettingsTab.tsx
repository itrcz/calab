import { CONVERSATION_BITS, RecordingMode, WorkspaceRole, type RecordingPolicyLogEntry, type Role } from '@calaba/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleDot } from 'lucide-react';
import { memo, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { confirmAction } from '../../components/Confirm';
import { PlanLock } from '../../components/PlanLock';
import { RoomIcon } from '../../components/RoomIcon';
import { Button, Card, Empty, Row, Select, Spinner, Toggle } from '../../components/ui';
import { plural, t } from '../../i18n';
import { ApiError } from '../../lib/api/client';
import { api } from '../../lib/api/endpoints';
import { errorText } from '../../lib/api/errors';
import {
  AUDIO_KEEP_DAYS,
  RECORDING_SETTING,
  TEXT_KEEP_DAYS,
  audioFits,
  inheritedContinuous,
  isPermanentVoice,
  keepOptions,
  logLine,
  recChoiceOf,
  retentionPatch,
  type RecChoice,
} from '../../lib/crr';
import { fmt, toDate } from '../../lib/format';
import { mayManageRecordings, mayViewJournals } from '../../lib/permissions';
import { planHasCRR } from '../../lib/plan';
import { isCustomRole, sortRoles } from '../../lib/roles';
import { useRooms } from '../../stores/rooms';
import { useSession } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { memberName, useMemberRoles, useWorkspaces } from '../../stores/workspaces';
import { roleName } from '../people/MemberBits';
import { CrrEnableDialog } from './CrrEnableDialog';
import { ensureAuditorRole } from './auditor';

/*
 * Workspace settings → «Запись» (ADR-0181 §6–§8, docs/08 «Постоянная запись комнат»):
 * - «Постоянная запись комнат»: the workspace key — the owner alone switches it (on: the dialog
 *   with what is recorded, who sees it, retention, providers, the employees' notice, auditors;
 *   off: a confirmation); Business only (PlanLock otherwise, like «AI интеграция»); 409
 *   CRR_NOT_AVAILABLE (the deployment) — a line under the switch. With the key on —
 *   «Записывать новые комнаты» and the retention of audio and text (MANAGE_RECORDINGS).
 * - «Комнаты»: every permanent voice room I see with its own setting (MANAGE_RECORDINGS) — rooms
 *   that existed before the key stay off until switched here (§6.2).
 * - «Кто читает все переговоры»: checkboxes over VIEW_CONVERSATIONS of the custom roles (the owner
 *   only; an interface over the roles' bit, §6.4) and «Создать роль «Аудитор записей»».
 * - «Автозапись встреч» (mode B, §2): the default of temporary rooms (MANAGE_RECORDINGS; any plan).
 * - «Журнал изменений» (§6.6): the owner or VIEW_JOURNALS.
 * Every change applies at once; the server checks the rights and the plan again.
 */
export function CrrSettingsTab({ workspaceId }: { workspaceId: string }): ReactNode {
  const me = useSession((s) => s.me?.user?.id ?? '');
  const roles = useMemberRoles(workspaceId, me);
  const owner = useWorkspaces((s) => s.byId[workspaceId]?.role === WorkspaceRole.OWNER);
  const plan = useWorkspaces((s) => planHasCRR(s.byId[workspaceId]?.ws.plan));
  const on = useWorkspaces((s) => !!s.byId[workspaceId]?.ws.crrEnabled);
  const manage = mayManageRecordings(roles);
  const journals = owner || mayViewJournals(roles);
  return (
    <>
      <p className="px-1 text-body text-muted">{t('crr.intro')}</p>
      {plan ? (
        <KeyCard workspaceId={workspaceId} owner={owner} manage={manage} />
      ) : (
        <PlanLock plan="business" testId="crr-plan-lock">
          <Card title={t('crr.card')} footer={t('crr.planAbout')}>
            <Row label={t('crr.key')}>
              <Toggle label={t('crr.key')} checked={false} disabled onChange={() => undefined} />
            </Row>
          </Card>
        </PlanLock>
      )}
      {plan && on && manage ? <RoomsCard workspaceId={workspaceId} /> : null}
      {plan ? <ReadersCard workspaceId={workspaceId} owner={owner} /> : null}
      {manage ? <MeetingCard workspaceId={workspaceId} /> : null}
      {journals ? <LogCard workspaceId={workspaceId} /> : null}
    </>
  );
}

async function patchWs(workspaceId: string, init: Parameters<typeof api.workspaces.update>[1]): Promise<void> {
  const r = await api.workspaces.update(workspaceId, init);
  if (r.workspace) useWorkspaces.getState().updateWorkspace(r.workspace);
}

const notAvailable = (e: unknown): boolean => e instanceof ApiError && e.extra.reason === 'CRR_NOT_AVAILABLE';

const daysText = (d: number): string => (d === 0 ? t('crr.forever') : plural('crr.days', d));

function KeyCard({ workspaceId, owner, manage }: { workspaceId: string; owner: boolean; manage: boolean }): ReactNode {
  const qc = useQueryClient();
  const on = useWorkspaces((s) => !!s.byId[workspaceId]?.ws.crrEnabled);
  const byDefault = useWorkspaces((s) => !!s.byId[workspaceId]?.ws.crrDefaultNewRooms);
  const audio = useWorkspaces((s) => s.byId[workspaceId]?.ws.crrAudioKeepDays || 30);
  // 0 = forever (workspace.proto).
  const text = useWorkspaces((s) => s.byId[workspaceId]?.ws.crrTextKeepDays ?? 0);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const run = (init: Parameters<typeof api.workspaces.update>[1]): void => {
    setBusy(true);
    void patchWs(workspaceId, init)
      .then(() => qc.invalidateQueries({ queryKey: ['crr-log', workspaceId] }))
      .catch((e: unknown) => toast.error(errorText(e)))
      .finally(() => setBusy(false));
  };
  const toggleKey = (v: boolean): void => {
    if (v) {
      setDialog(true);
      return;
    }
    void confirmAction(t('crr.off.title'), t('crr.off.text'), t('crr.off.confirm')).then((ok) => ok && run({ crrEnabled: false }));
  };
  const keyHint = !owner ? t('crr.keyHint') : on ? t('crr.keyHintOwner') : undefined;
  return (
    <>
      <Card title={t('crr.card')} footer={on ? t('crr.keepHint') : t('crr.planAbout')}>
        <Row label={t('crr.key')} hint={keyHint}>
          <span data-testid="crr-key">
            <Toggle label={t('crr.key')} checked={on} disabled={!owner || busy} onChange={toggleKey} />
          </span>
        </Row>
        {unavailable ? (
          <p className="px-3 py-2 text-caption text-danger-text" role="alert" data-testid="crr-unavailable">
            {t('crr.notAvailable')}
          </p>
        ) : null}
        {on ? (
          <>
            <Row label={t('crr.defaultNew')} hint={manage ? t('crr.defaultNewHint') : t('crr.manageHint')}>
              <span data-testid="crr-default-new">
                <Toggle label={t('crr.defaultNew')} checked={byDefault} disabled={!manage || busy} onChange={(v) => run({ crrDefaultNewRooms: v })} />
              </span>
            </Row>
            <Row label={t('crr.audioKeep')} htmlFor={`crr-audio-${workspaceId}`}>
              <Select
                id={`crr-audio-${workspaceId}`}
                className="w-40"
                value={audio}
                disabled={!manage || busy}
                data-testid="crr-audio-keep"
                onChange={(e) => run(retentionPatch('audio', Number(e.target.value), { audio, text }))}
              >
                {keepOptions(AUDIO_KEEP_DAYS, audio).map((d) => (
                  <option key={d} value={d} disabled={!audioFits(d, text)}>
                    {daysText(d)}
                  </option>
                ))}
              </Select>
            </Row>
            <Row label={t('crr.textKeep')} htmlFor={`crr-text-${workspaceId}`}>
              <Select
                id={`crr-text-${workspaceId}`}
                className="w-40"
                value={text}
                disabled={!manage || busy}
                data-testid="crr-text-keep"
                onChange={(e) => run(retentionPatch('text', Number(e.target.value), { audio, text }))}
              >
                {keepOptions(TEXT_KEEP_DAYS, text).map((d) => (
                  <option key={d} value={d}>
                    {daysText(d)}
                  </option>
                ))}
              </Select>
            </Row>
          </>
        ) : null}
      </Card>
      {dialog ? (
        <CrrEnableDialog
          workspaceId={workspaceId}
          audio={daysText(audio)}
          text={daysText(text)}
          onClose={() => setDialog(false)}
          onUnavailable={() => setUnavailable(true)}
          isUnavailable={notAvailable}
        />
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- rooms

function RoomsCard({ workspaceId }: { workspaceId: string }): ReactNode {
  const ids = useRooms(
    useShallow((s) =>
      Object.values(s.byId)
        .filter((r) => r.workspaceId === workspaceId && isPermanentVoice(r))
        .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
        .map((r) => r.id),
    ),
  );
  return (
    <Card title={t('crr.rooms')} footer={t('crr.roomsHint')}>
      <div data-testid="crr-rooms">
        {ids.length === 0 ? <Empty>{t('crr.roomsEmpty')}</Empty> : ids.map((id) => <CrrRoomRow key={id} workspaceId={workspaceId} roomId={id} />)}
      </div>
    </Card>
  );
}

/** One permanent voice room: icon, name, the red mark when recorded now, its own setting. */
const CrrRoomRow = memo(function CrrRoomRow({ workspaceId, roomId }: { workspaceId: string; roomId: string }): ReactNode {
  const qc = useQueryClient();
  const name = useRooms((s) => s.byId[roomId]?.name ?? '');
  const own = useRooms((s) => s.byId[roomId]?.continuousRecording);
  const isPrivate = useRooms((s) => s.byId[roomId]?.isPrivate ?? false);
  const recorded = useRooms((s) => s.byId[roomId]?.recordingMode === RecordingMode.CONTINUOUS);
  const byDefault = useWorkspaces((s) => inheritedContinuous({ isPrivate }, s.byId[workspaceId]?.ws));
  const [busy, setBusy] = useState(false);
  const set = (v: RecChoice): void => {
    setBusy(true);
    void api.rooms
      .update(roomId, { continuousRecording: RECORDING_SETTING[v] })
      .then((r) => {
        if (r.room) useRooms.getState().upsert(r.room);
        void qc.invalidateQueries({ queryKey: ['crr-log', workspaceId] });
      })
      .catch((e: unknown) => toast.error(errorText(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="flex min-h-10 items-center gap-2 px-3 py-1.5 mobile:flex-wrap" data-testid="crr-room-row" data-settings-row>
      <RoomIcon roomId={roomId} size={16} />
      <span className="min-w-0 flex-1 truncate text-body" data-settings-label title={name}>
        {name}
      </span>
      {recorded ? (
        <span role="img" aria-label={t('crr.mark.continuous')} title={t('crr.mark.continuous')} data-testid="crr-room-state" className="inline-flex shrink-0">
          <CircleDot className="size-3.5 text-danger-text" aria-hidden />
        </span>
      ) : null}
      <Select aria-label={name} className="w-56 mobile:w-full" value={recChoiceOf(own)} disabled={busy} onChange={(e) => set(e.target.value as RecChoice)}>
        <option value="inherit">{t(byDefault ? 'crr.choice.inheritOn' : 'crr.choice.inheritOff')}</option>
        <option value="on">{t('crr.choice.on')}</option>
        <option value="off">{t('crr.choice.off')}</option>
      </Select>
    </div>
  );
});

// ---------------------------------------------------------------- readers (§6.4)

const NO_ROLES: readonly Role[] = [];

function ReadersCard({ workspaceId, owner }: { workspaceId: string; owner: boolean }): ReactNode {
  const qc = useQueryClient();
  const all = useWorkspaces((s) => s.byId[workspaceId]?.roles ?? NO_ROLES);
  const roles = sortRoles(all.filter(isCustomRole));
  const [busy, setBusy] = useState(false);
  const auditor = roles.find((r) => (r.permissions & CONVERSATION_BITS.VIEW) !== 0n);
  const set = (role: Role, v: boolean): void => {
    setBusy(true);
    const permissions = v ? role.permissions | CONVERSATION_BITS.VIEW : role.permissions & ~CONVERSATION_BITS.VIEW;
    void api.roles
      .update(workspaceId, role.id, { permissions })
      .then((r) => {
        if (r.role) useWorkspaces.getState().upsertRole(r.role);
        void qc.invalidateQueries({ queryKey: ['crr-log', workspaceId] });
      })
      .catch((e: unknown) => toast.error(errorText(e)))
      .finally(() => setBusy(false));
  };
  const createAuditor = (): void => {
    setBusy(true);
    void ensureAuditorRole(workspaceId)
      .catch((e: unknown) => toast.error(errorText(e)))
      .finally(() => setBusy(false));
  };
  return (
    <Card title={t('crr.readers')} footer={t('crr.readersHint')}>
      <div data-testid="crr-readers">
        {roles.length === 0 ? <p className="px-3 py-2.5 text-body text-muted">{t('crr.readersEmpty')}</p> : null}
        {roles.map((r) => (
          <Row key={r.id} label={`@${roleName(r)}`} htmlFor={`crr-reader-${r.id}`}>
            {/* A phone wants a 44 px target (docs/08): the label around the box is the hit area. */}
            <label className="grid place-items-center mobile:-my-3 mobile:size-11">
              <input
                id={`crr-reader-${r.id}`}
                type="checkbox"
                checked={(r.permissions & CONVERSATION_BITS.VIEW) !== 0n}
                disabled={!owner || busy}
                title={owner ? undefined : t('roles.conversations.ownerOnly')}
                data-testid="crr-reader"
                onChange={(e) => set(r, e.target.checked)}
                className="size-[18px] cursor-pointer rounded-[4px] accent-[var(--color-accent-strong)] disabled:cursor-default disabled:opacity-50"
              />
            </label>
          </Row>
        ))}
        {owner && !auditor ? (
          <div className="px-3 py-2">
            <Button variant="secondary" size="sm" busy={busy} onClick={createAuditor} data-testid="crr-auditor-create">
              {t('crr.auditorCreate')}
            </Button>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- meetings (§2)

function MeetingCard({ workspaceId }: { workspaceId: string }): ReactNode {
  const on = useWorkspaces((s) => !!s.byId[workspaceId]?.ws.meetingAutorecord);
  const [busy, setBusy] = useState(false);
  return (
    <Card title={t('crr.meetingCard')}>
      <Row label={t('crr.meetingAuto')} hint={t('crr.meetingAutoHint')}>
        <span data-testid="crr-meeting-auto">
          <Toggle
            label={t('crr.meetingAuto')}
            checked={on}
            disabled={busy}
            onChange={(v) => {
              setBusy(true);
              void patchWs(workspaceId, { meetingAutorecord: v })
                .catch((e: unknown) => toast.error(errorText(e)))
                .finally(() => setBusy(false));
            }}
          />
        </span>
      </Row>
    </Card>
  );
}

// ---------------------------------------------------------------- the journal (§6.6)

function LogCard({ workspaceId }: { workspaceId: string }): ReactNode {
  // Re-read when the workspace's recording settings change (the server journals each change).
  const stamp = useWorkspaces((s) => {
    const w = s.byId[workspaceId]?.ws;
    return w ? `${String(w.crrEnabled)}${String(w.crrDefaultNewRooms)}${w.crrAudioKeepDays}/${w.crrTextKeepDays}${String(w.meetingAutorecord)}` : '';
  });
  const log = useQuery({
    queryKey: ['crr-log', workspaceId, stamp],
    queryFn: ({ signal }) => api.workspaces.recordingLog(workspaceId, '', signal),
    retry: false,
    refetchOnWindowFocus: false,
  });
  return (
    <Card title={t('crr.log')}>
      <div className="flex flex-col px-3 py-2" data-testid="crr-log">
        {log.isPending ? (
          <div className="grid h-10 place-items-center">
            <Spinner />
          </div>
        ) : log.error ? (
          <p className="text-caption text-danger-text">{errorText(log.error)}</p>
        ) : log.data.entries.length === 0 ? (
          <p className="py-1 text-body text-muted">{t('crr.logEmpty')}</p>
        ) : (
          log.data.entries.slice(0, 20).map((e) => <LogRow key={e.id} workspaceId={workspaceId} entry={e} />)
        )}
      </div>
    </Card>
  );
}

const LogRow = memo(function LogRow({ workspaceId, entry }: { workspaceId: string; entry: RecordingPolicyLogEntry }): ReactNode {
  const line = logLine(entry);
  const room = useRooms((s) => (line.roomId ? (s.byId[line.roomId]?.name ?? '') : ''));
  const role = useWorkspaces((s) => {
    const r = line.roleId ? s.byId[workspaceId]?.roles.find((x) => x.id === line.roleId) : undefined;
    return r ? roleName(r) : '';
  });
  const who = entry.actorId ? memberName(workspaceId, entry.actorId) : t('crr.someone');
  const value =
    line.value === 'allow' || line.value === 'deny'
      ? t(line.value === 'allow' ? 'crr.value.allow' : 'crr.value.deny')
      : line.value === 'on' || line.value === 'off' || line.value === 'inherit'
        ? t(line.value === 'on' ? 'crr.value.on' : line.value === 'off' ? 'crr.value.off' : 'crr.value.inherit')
        : t('crr.value.none');
  const user = line.userId ? memberName(workspaceId, line.userId) : '';
  const text = t(line.key, {
    name: who,
    room: room || t('crr.hiddenRoom'),
    role: role ? `@${role}` : t('crr.deletedRole'),
    user,
    target: line.userId ? user : role ? `@${role}` : t('crr.deletedRole'),
    value,
    audio: daysText(line.audio ?? 0),
    text: daysText(line.text ?? 0),
  });
  return (
    <div className="flex min-h-8 items-baseline gap-3 py-1" data-testid="crr-log-row">
      <span className="min-w-0 flex-1 text-body">{text}</span>
      <span className="shrink-0 text-caption tabular-nums text-faint">{fmt.stamp(toDate(entry.at))}</span>
    </div>
  );
});
