import { RecordingMode } from '@calaba/protocol';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Row, Select } from '../../components/ui';
import { t } from '../../i18n';
import { api } from '../../lib/api/endpoints';
import { errorText } from '../../lib/api/errors';
import { RECORDING_SETTING, inheritedContinuous, isPermanentVoice, isTempVoice, recChoiceOf, type RecChoice } from '../../lib/crr';
import { mayManageRecordings } from '../../lib/permissions';
import { planHasCRR } from '../../lib/plan';
import { useRooms } from '../../stores/rooms';
import { useSession } from '../../stores/session';
import { toast } from '../../stores/toasts';
import { useMemberRoles, useWorkspaces } from '../../stores/workspaces';

/**
 * The recording rows of a voice room's «Запись встреч» card (ADR-0181 §6, §2):
 * - a permanent room: «Постоянная запись» — «Как в пространстве (вкл./выкл.)» / «Записывать» /
 *   «Не записывать», only while the workspace has the key (and the plan); MANAGE_RECORDINGS changes
 *   it, anyone else sees it disabled. The hint says what applies now (Room.recording_mode).
 * - a temporary room: «Автозапись встречи» with the same three choices; whoever manages the room
 *   (the tab is theirs), disabled without the GPTunneL connection (the server would not start it).
 */
export function RoomCrrRows({ roomId }: { roomId: string }): ReactNode {
  const room = useRooms((s) => s.byId[roomId]);
  if (!room) return null;
  if (isPermanentVoice(room)) return <ContinuousRow roomId={roomId} workspaceId={room.workspaceId} />;
  if (isTempVoice(room)) return <MeetingRow roomId={roomId} workspaceId={room.workspaceId} />;
  return null;
}

async function patch(roomId: string, init: Parameters<typeof api.rooms.update>[1]): Promise<void> {
  try {
    const r = await api.rooms.update(roomId, init);
    if (r.room) useRooms.getState().upsert(r.room);
  } catch (e) {
    toast.error(errorText(e));
  }
}

function ContinuousRow({ roomId, workspaceId }: { roomId: string; workspaceId: string }): ReactNode {
  const own = useRooms((s) => s.byId[roomId]?.continuousRecording);
  const isPrivate = useRooms((s) => s.byId[roomId]?.isPrivate ?? false);
  const allowed = useRooms((s) => s.byId[roomId]?.allowRecording ?? false);
  const mode = useRooms((s) => s.byId[roomId]?.recordingMode ?? RecordingMode.UNSPECIFIED);
  const key = useWorkspaces((s) => {
    const w = s.byId[workspaceId]?.ws;
    return !!w?.crrEnabled && planHasCRR(w.plan);
  });
  const byDefault = useWorkspaces((s) => inheritedContinuous({ isPrivate }, s.byId[workspaceId]?.ws));
  const me = useSession((s) => s.me?.user?.id ?? '');
  const manage = mayManageRecordings(useMemberRoles(workspaceId, me));
  const [busy, setBusy] = useState(false);
  // Hidden without the workspace key (ADR-0181 §6.1): it would record nothing.
  if (!key) return null;
  const value = recChoiceOf(own);
  const set = (v: RecChoice): void => {
    setBusy(true);
    void patch(roomId, { continuousRecording: RECORDING_SETTING[v] }).finally(() => setBusy(false));
  };
  const state = !allowed
    ? t('crr.room.disallowed')
    : value === 'inherit' && isPrivate
      ? t('crr.room.private')
      : t(mode === RecordingMode.CONTINUOUS ? 'crr.room.now' : 'crr.room.notNow');
  return (
    <Row
      label={t('crr.room.continuous')}
      htmlFor={`crr-${roomId}`}
      hint={
        manage ? (
          state
        ) : (
          <>
            {state}
            <br />
            {t('crr.manageHint')}
          </>
        )
      }
    >
      <Select
        id={`crr-${roomId}`}
        className="w-60"
        value={value}
        disabled={!manage || busy}
        data-testid="room-crr-continuous"
        onChange={(e) => set(e.target.value as RecChoice)}
      >
        <option value="inherit">{t(byDefault ? 'crr.choice.inheritOn' : 'crr.choice.inheritOff')}</option>
        <option value="on">{t('crr.choice.on')}</option>
        <option value="off">{t('crr.choice.off')}</option>
      </Select>
    </Row>
  );
}

function MeetingRow({ roomId, workspaceId }: { roomId: string; workspaceId: string }): ReactNode {
  const own = useRooms((s) => s.byId[roomId]?.meetingAutorecord);
  const allowed = useRooms((s) => s.byId[roomId]?.allowRecording ?? false);
  const byDefault = useWorkspaces((s) => !!s.byId[workspaceId]?.ws.meetingAutorecord);
  // The GPTunneL connection (ADR-0025): without it the server cannot start a recording.
  const gpt = useQuery({ queryKey: ['gptunnel', workspaceId], queryFn: () => api.recording.integration(workspaceId), retry: false, refetchOnWindowFocus: false });
  const paired = gpt.data?.integration?.paired ?? !gpt.isSuccess;
  const [busy, setBusy] = useState(false);
  const value = recChoiceOf(own);
  const set = (v: RecChoice): void => {
    setBusy(true);
    void patch(roomId, { meetingAutorecord: RECORDING_SETTING[v] }).finally(() => setBusy(false));
  };
  const hint = !allowed ? t('crr.room.disallowed') : !paired ? t('crr.room.meetingNotPaired') : t('crr.room.meetingHint');
  return (
    <Row label={t('crr.room.meeting')} htmlFor={`crr-meeting-${roomId}`} hint={hint}>
      <Select
        id={`crr-meeting-${roomId}`}
        className="w-60"
        value={value}
        disabled={!allowed || !paired || busy}
        data-testid="room-crr-meeting"
        onChange={(e) => set(e.target.value as RecChoice)}
      >
        <option value="inherit">{t(byDefault ? 'crr.choice.inheritOn' : 'crr.choice.inheritOff')}</option>
        <option value="on">{t('crr.choice.on')}</option>
        <option value="off">{t('crr.choice.off')}</option>
      </Select>
    </Row>
  );
}
