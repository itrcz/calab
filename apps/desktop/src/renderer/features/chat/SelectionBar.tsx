import { Forward } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { Button } from '../../components/ui';
import { t } from '../../i18n';
import { openForwardMany } from '../../services/forward';
import { useUi } from '../../stores/ui';
import { selectedInOrder, useChatSelect } from './chatSelect';

/**
 * The bottom bar of the selection mode (CBF-199) in place of the composer: «Отмена» (Esc too),
 * the count and «Переслать N», which opens the forward picker for the picked messages. The count
 * is the only thing that changes with a pick, so the bar is the one subscriber besides the rows.
 */
export function SelectionBar({ roomId }: { roomId: string }): ReactNode {
  const n = useChatSelect((s) => (s.roomId === roomId ? s.ids.size : 0));

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented || useUi.getState().dialog || document.querySelector('[role="menu"]')) return;
      useChatSelect.getState().clear();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="flex h-14 items-center gap-3 border-t border-line px-4" role="toolbar" aria-label={t('chat.select.bar')} data-testid="selection-bar">
      <Button variant="secondary" onClick={() => useChatSelect.getState().clear()} data-testid="selection-cancel">
        {t('common.cancel')}
      </Button>
      <span className="min-w-0 flex-1 truncate text-center text-body text-muted" role="status">
        {t('chat.select.count', { n })}
      </span>
      <Button variant="primary" disabled={n === 0} onClick={() => openForwardMany(roomId, selectedInOrder(roomId))} data-testid="selection-forward">
        <Forward className="size-4" aria-hidden />
        {t('chat.select.forward', { n })}
      </Button>
    </div>
  );
}
