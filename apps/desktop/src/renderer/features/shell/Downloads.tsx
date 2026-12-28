import { Loader2, Minus } from 'lucide-react';
import { memo, useEffect, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { TransferRow } from '../../components/TransferRow';
import { cx, IconButton } from '../../components/ui';
import { t } from '../../i18n';
import { fmt } from '../../lib/format';
import { cancelDownload, finishDownload } from '../../services/downloads';
import { HOME } from '../../stores/dms';
import { useDownloads } from '../../stores/downloads';
import { useSession } from '../../stores/session';
import { useUi } from '../../stores/ui';
import { useOpenApp } from '../../stores/webApps';

declare global {
  interface Window {
    /** Visual tests only: a download row without a real transfer (no file in the machine's Downloads). */
    __calabaDownload?: (id: string, name: string, received: number, total: number, done?: boolean) => void;
  }
}

/**
 * The running downloads (CBF-352, docs/08 «Скачивание»): a card in the toast stack, so it shows on
 * every screen; «Свернуть» folds it into DownloadsPill in the title bar. The card starts below two
 * header rows (a bar and the boards' second one), so it covers content, never a screen's controls.
 * Screen readers hear the start here and the end from its toast, not every percent.
 */
export function Downloads(): ReactNode {
  const ids = useDownloads(useShallow((s) => s.order));
  const started = useDownloads((s) => s.started);
  // The phone layout has no title bar to hold the pill: the card stays.
  const phone = useUi((s) => s.phone.on);
  const folded = useDownloads((s) => s.folded) && !phone;
  // A web app has no header rows, and every pixel above the card is taken from the site.
  const wsId = useUi((s) => s.activeWorkspaceId);
  const overApp = useOpenApp(wsId && wsId !== HOME ? wsId : null) !== null;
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
  return (
    <>
      <span className="sr-only" role="status">
        {started ? t('downloads.started', { name: started }) : ''}
      </span>
      {ids.length && !folded ? (
        <div className={cx('mat-popover pointer-events-auto flex max-h-60 w-72 flex-col gap-1 self-end overflow-y-auto rounded-[var(--radius-card)] p-2 shadow-[var(--shadow-popover)] mobile:mt-0 mobile:w-auto mobile:self-stretch', !overApp && 'mt-24')} role="region" aria-label={t('downloads.region')} data-testid="downloads">
          <div className="flex items-center justify-between gap-2 pl-1">
            <span className="text-caption font-semibold text-muted">{t('downloads.title', { n: ids.length })}</span>
            {phone ? null : (
              <IconButton size="sm" label={t('downloads.fold')} onClick={() => useDownloads.getState().fold(true)} data-testid="downloads-fold">
                <Minus className="size-3.5" aria-hidden />
              </IconButton>
            )}
          </div>
          {ids.map((id) => (
            <DownloadRow key={id} id={id} />
          ))}
        </div>
      ) : null}
    </>
  );
}

/** The folded card: a spinner and the count in the title bar, over no screen and no web app. */
export function DownloadsPill(): ReactNode {
  const n = useDownloads((s) => (s.folded ? s.order.length : 0));
  if (!n) return null;
  return (
    <button
      type="button"
      onClick={() => useDownloads.getState().fold(false)}
      className="flex h-(--control-h-bar) shrink-0 items-center gap-1.5 rounded-[var(--radius-control)] border border-line px-2.5 text-caption tabular-nums text-muted hover:bg-hover hover:text-fg"
      aria-label={t('downloads.unfold', { n })}
      title={t('downloads.unfold', { n })}
      data-testid="downloads-pill"
    >
      <Loader2 className="size-3.5 animate-spin" aria-hidden />
      {n}
    </button>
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
