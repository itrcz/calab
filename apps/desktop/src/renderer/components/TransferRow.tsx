import { CircleAlert, Clock, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx, IconButton, Spinner } from './ui';

/**
 * One transfer in a card: name, a figure on the right and a bar, a spinner, a note or an error
 * below, «×». Shared by the Disk uploads (CBF-328) and the downloads (CBF-352).
 */
export function TransferRow({
  name,
  figure,
  progress,
  waiting,
  error,
  wrapError,
  closeLabel,
  onClose,
  testid,
  figureTestid,
}: {
  name: string;
  figure?: string | null;
  /** 0…100; null — the total is unknown: a spinner instead of the bar. */
  progress: number | null;
  /** Instead of the bar: the transfer waits (its words). */
  waiting?: string | null;
  error?: string | null;
  wrapError?: boolean;
  closeLabel: string;
  onClose: () => void;
  testid: string;
  figureTestid?: string | undefined;
}): ReactNode {
  return (
    <div className="flex items-center gap-2 px-1" data-testid={testid}>
      <div className="min-w-0 flex-1">
        <div className="flex justify-between gap-2 text-caption">
          <span className="truncate" title={name}>
            {name}
          </span>
          {figure ? (
            <span className="shrink-0 tabular-nums text-muted" data-testid={figureTestid}>
              {figure}
            </span>
          ) : null}
        </div>
        {error ? (
          // A folder's summary («Не загружено 1 из 2: …») is long: it wraps instead of being clipped without an ellipsis.
          <p className={cx('flex gap-1 text-caption text-danger-text', wrapError ? 'items-start break-words' : 'items-center truncate')} title={error}>
            <CircleAlert className={cx('size-3 shrink-0', wrapError && 'mt-0.5')} aria-hidden />
            {error}
          </p>
        ) : waiting ? (
          <p className="flex items-center gap-1 truncate text-caption text-muted" data-testid="disk-upload-waiting">
            <Clock className="size-3 shrink-0" aria-hidden />
            {waiting}
          </p>
        ) : progress === null ? (
          <Spinner className="mt-0.5 size-3.5" />
        ) : (
          <div className="mt-1 h-1 overflow-hidden rounded-full bg-[var(--color-fill-hover)]" role="progressbar" aria-label={name} aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
            <div className="h-full rounded-full bg-accent" style={{ width: `${progress}%` }} />
          </div>
        )}
      </div>
      <IconButton size="sm" label={closeLabel} onClick={onClose}>
        <X className="size-3.5" aria-hidden />
      </IconButton>
    </div>
  );
}
