import { confirmAction } from '../../../components/Confirm';
import { t } from '../../../i18n';
import { ApiError } from '../../../lib/api/client';
import { api } from '../../../lib/api/endpoints';
import { pushOnTab } from '../../../lib/phoneNav';
import { activeCallsKey } from '../../../lib/sipPbx';
import { queryClient } from '../../../lib/queryClient';
import { hangUpSipCall } from '../../../services/sip';
import { hangupInbound, type TransferTarget } from '../../../services/sipInbound';
import { hangupPersonal } from '../../../services/sipOutbound';
import { myUserId } from '../../../stores/session';
import { useSipInbound } from '../../../stores/sipInbound';
import { useSipOutbound } from '../../../stores/sipOutbound';
import { useTelephonyUi } from '../../../stores/telephonyUi';
import { toast } from '../../../stores/toasts';
import { useUi } from '../../../stores/ui';
import type { LiveModel } from './liveGroups';

/*
 * What the board's rows do (CBF-314 C3) — only the server's own actions: «Открыть в журнале»,
 * «Перевести» an answered inbound call, «Завершить звонок» (with a confirmation). My own call goes
 * through its service (the island's state, leaving the call's room); somebody else's through the
 * REST call the server checks (MANAGE_INTEGRATIONS). The board itself follows SIP_CALLS_CHANGED.
 */

/** The call in «Звонки» with its detail (desktop), the detail screen (phone). */
export function openInJournal(callId: string): void {
  const ui = useUi.getState();
  if (ui.phone.on) {
    ui.setPhone((n) => pushOnTab(n, 'telephony', { kind: 'telCall', callId }));
    return;
  }
  const tel = useTelephonyUi.getState();
  tel.setPage('calls');
  tel.openDetail(callId);
}

const refresh = (ws: string): void => void queryClient.invalidateQueries({ queryKey: activeCallsKey(ws) });

/** Transfer an answered inbound call (ADR-0132) — the same errors as the island's own transfer. */
export async function transferLive(ws: string, callId: string, to: TransferTarget): Promise<boolean> {
  try {
    await api.sip.transfer(ws, callId, to);
    refresh(ws);
    return true;
  } catch (e) {
    const code = e instanceof ApiError ? e.code : '';
    toast.error(code === 'ERROR_CODE_BUSY' ? t('call.sipTransferBusy') : e instanceof ApiError && e.status === 422 ? t('call.sipTransferNobody') : t('call.sipTransferFailed'));
    return false;
  }
}

/** «Завершить звонок» after «Завершить звонок с …?». */
export async function hangupLive(ws: string, m: LiveModel, name: string): Promise<void> {
  if (!(await confirmAction(t('tel.live.hangupAsk', { name }), t('tel.live.hangupText'), t('tel.live.hangup')))) return;
  const me = myUserId();
  try {
    if (m.dir === 'in') {
      if (m.answeredBy === me && useSipInbound.getState().active?.id === m.id) await hangupInbound(m.id);
      else await api.sip.hangupInbound(m.id);
    } else if (m.personal) {
      if (m.startedBy === me && useSipOutbound.getState().call?.id === m.id) await hangupPersonal();
      else await api.sip.hangupPersonal(ws, m.id);
    } else {
      await hangUpSipCall(m.roomId, m.id);
    }
  } catch (e) {
    // 409 / 404: it is over already — the board catches up below.
    if (!(e instanceof ApiError && (e.status === 409 || e.status === 404))) toast.fail(e, t('tel.live.hangupFailed'));
  }
  refresh(ws);
}
