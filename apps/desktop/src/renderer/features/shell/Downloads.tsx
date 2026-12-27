import { memo, useEffect, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { TransferRow } from '../../components/TransferRow';
import { t } from '../../i18n';
import { fmt } from '../../lib/format';
import { cancelDownload, finishDownload } from '../../services/downloads';
import { useDownloads } from '../../stores/downloads';
import { useSession } from '../../stores/session';

declare global {
  interface Window {
    /** Visual tests only: a download row without a real transfer (no file in the machine's Downloads). */
    __calabaDownload?: (id: string, name: string, received: number, total: number, done?: boolean) => void;
  }
}

/**
 * The running downloads (CBF-352, docs/08 «Скачивание»): one card at the top of the toast stack,
 * so it shows on every screen and the «сохранён» toast takes its place.
 */
export function Downloads(): ReactNode {
  const ids = useDownloads(useShallow((s) => s.order));
  const visualTest = useSession((s) => s.appInfo?.visualTest === true);
  useEffect(() => {
    if (!visualTest) return;
    window.__calabaDownload = (id, name, received, total, done) => {
      const s = useDownloads.getState();
      s.add(id, id, name);
      s.progress(id, received, total);
      if (done) finishDownload(id, 'completed');
    };
    return () => {
      delete window.__calabaDownload;
    };
  }, [visualTest]);
  if (!ids.length) return null;
  return (
    <div className="mat-popover pointer-events-auto flex max-h-60 w-72 flex-col gap-1 self-end overflow-y-auto rounded-[var(--radius-card)] p-2 shadow-[var(--shadow-popover)] mobile:w-auto mobile:self-stretch" role="status" aria-label={t('downloads.region')} data-testid="downloads">
      <span className="px-1 text-caption font-semibold text-muted">{t('downloads.title', { n: ids.length })}</span>
      {ids.map((id) => (
        <DownloadRow key={id} id={id} />
      ))}
    </div>
  );
}

const DownloadRow = memo(function DownloadRow({ id }: { id: string }): ReactNode {
  const d = useDownloads((s) => s.byId[id]);
  if (!d) return null;
  const pct = d.total > 0 ? Math.min(100, Math.floor((d.received / d.total) * 100)) : null;
  return (
    <TransferRow
      testid="download-row"
      figureTestid="download-figure"
      name={d.name}
      figure={pct !== null ? `${pct}%` : d.received > 0 ? fmt.size(d.received) : null}
      progress={pct}
      closeLabel={t('common.cancel')}
      onClose={() => cancelDownload(id)}
    />
  );
});
