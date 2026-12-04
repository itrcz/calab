import { CircleDot } from 'lucide-react';
import type { ReactNode } from 'react';
import { t } from '../../i18n';

/**
 * «Встреча записывается» on the guest join page, by the name field (ADR-0181 §2.3, §8): the room
 * records its meetings by itself or a recording is running (GetRoomInviteResponse.recorded).
 * Information only — nothing to accept; in the room the guest sees the same «● REC» as everyone.
 * The quiet card of ApprovalNote with the recording mark of docs/08.
 */
export function RecordedNote(): ReactNode {
  return (
    <div className="flex items-center gap-2.5 rounded-[var(--radius-card)] bg-hover px-3 py-2.5 text-left" data-testid="recorded-note">
      <CircleDot className="size-4 shrink-0 text-danger-text" strokeWidth={1.75} aria-hidden />
      <p className="text-body font-medium">{t('guest.recorded')}</p>
    </div>
  );
}
