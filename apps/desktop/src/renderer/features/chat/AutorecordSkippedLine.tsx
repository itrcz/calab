import { CircleSlash } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { t, useLocale } from '../../i18n';

/**
 * «Запись не началась: все слоты заняты» (ADR-0181 §2): a centred service line in the room's chat,
 * like RoomIconLine — once per call, when the meeting autorecord found no free recording slot.
 */
export const AutorecordSkippedLine = memo(function AutorecordSkippedLine(): ReactNode {
  useLocale();
  return (
    <div className="flex justify-center py-1" data-testid="autorecord-skipped-line">
      <div className="flex min-w-0 max-w-full items-center gap-2 rounded-full bg-[var(--color-fill)] px-3 py-1 text-caption text-muted">
        <CircleSlash aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{t('rec.autoSkipped')}</span>
      </div>
    </div>
  );
});
