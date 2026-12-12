/**
 * The comments of a page in one place (CBF-302): the desktop header's «Комментарии N» button
 * opens the panel under it — every thread as a row (the author, the start of the root, the
 * resolved mark, «фрагмент удалён» when the range's text is gone), «Показать решённые» on top.
 * A row click opens the thread at its range. On the phone the same rows fill the pushed screen
 * «Комментарии страницы» (PhoneComments). Rows are memo, subscribed to their own thread; the
 * counter is one number.
 */
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { Check, MessageSquare } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, Toggle, cx } from '../../../components/ui';
import { plural, t, useLocale } from '../../../i18n';
import { fmt, useTimeFormat } from '../../../lib/format';
import { fromWire } from '../../../lib/mentions';
import { loadComments } from '../../../services/wikiComments';
import { myUserId } from '../../../stores/session';
import { memberName } from '../../../stores/workspaces';
import { openThreads, useWikiComments } from '../../../stores/wikiComments';

const EMPTY: readonly string[] = [];

/** The snippet of a thread's root: its first line, mentions as names, markdown marks stripped. */
function snippet(workspaceId: string, body: string): string {
  const line = body.split('\n', 1)[0] ?? '';
  const named = fromWire(line, (id) => memberName(workspaceId, id) || '').text;
  return named.replace(/[*_`~|]{1,2}/g, '').replace(/\[|\]|\(|\)/g, '').trim().slice(0, 96);
}

export interface CommentsListProps {
  workspaceId: string;
  pageId: string;
  /** Opens the thread at its range (scrolls when the anchor still resolves). */
  onOpen: (id: string) => void;
  /** The phone's pushed screen: rows fill the page, the header and the toggle are the caller's. */
  phone?: boolean;
}

const Row = memo(function Row({ workspaceId, id, onOpen }: { workspaceId: string; id: string; onOpen: (id: string) => void }): ReactNode {
  useLocale();
  useTimeFormat();
  const authorId = useWikiComments((s) => s.byId[id]?.authorId ?? '');
  const body = useWikiComments((s) => snippet(workspaceId, s.byId[id]?.body ?? ''));
  const atMs = useWikiComments((s) => {
    const c = s.byId[id];
    return c?.createdAt ? timestampMs(c.createdAt) : 0;
  });
  const resolved = useWikiComments((s) => !!s.byId[id]?.resolved);
  const replies = useWikiComments((s) => (s.replies[id] ?? EMPTY).length);
  const mine = useWikiComments((s) => {
    const me = myUserId();
    return !!me && s.byId[id]?.authorId === me;
  });
  const gone = useWikiComments((s) => s.ranges[id] === null);
  const open = useCallback(() => onOpen(id), [id, onOpen]);
  return (
    <li>
      <button
        type="button"
        onClick={open}
        className="flex w-full items-start gap-2 rounded-[var(--radius-row)] px-2 py-2 text-left hover:bg-hover mobile:tap-min-h"
        data-testid="wiki-comments-row"
        data-resolved={resolved || undefined}
      >
        <span className="mt-0.5 grid size-6 shrink-0 place-items-center" aria-hidden>
          {resolved ? <Check className="size-4 text-success" /> : <MessageSquare className="size-4 text-muted" strokeWidth={1.75} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 truncate text-caption font-medium text-fg">{mine ? t('wikiComments.me') : memberName(workspaceId, authorId) || t('wikiComments.formerAuthor')}</span>
            {atMs ? <span className="shrink-0 text-micro text-muted">{fmt.relative(new Date(atMs))}</span> : null}
            {replies ? <span className="shrink-0 text-micro text-muted">{plural('wikiComments.replies', replies)}</span> : null}
          </span>
          <span className={cx('mt-0.5 block truncate text-caption', resolved ? 'text-muted line-through' : 'text-fg')}>{body || t('wikiComments.emptyBody')}</span>
          {gone ? <span className="mt-0.5 block text-micro text-muted">{t('wikiComments.rangeGone')}</span> : null}
        </span>
      </button>
    </li>
  );
});

export function CommentsList({ workspaceId, pageId, onOpen, phone = false }: CommentsListProps): ReactNode {
  useLocale();
  const showResolved = useWikiComments((s) => s.showResolved);
  const loaded = useWikiComments((s) => !!s.loaded[pageId]);
  const failed = useWikiComments((s) => !!s.failed[pageId]);
  // The selector's result must be stable (a fresh array per call would loop useSyncExternalStore):
  // two stable slices, the filter in a memo.
  const threads = useWikiComments((s) => s.threads[pageId] ?? EMPTY);
  const byId = useWikiComments((s) => s.byId);
  const ids = useMemo(() => threads.filter((id) => showResolved || !byId[id]?.resolved), [threads, byId, showResolved]);
  const retry = useCallback(() => void loadComments(pageId), [pageId]);
  return (
    <>
      {!phone ? (
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line pl-2 pr-1">
          <label className="flex min-w-0 items-center gap-2">
            <span className="truncate text-caption text-muted">{t('wikiComments.showResolved')}</span>
            <Toggle checked={showResolved} onChange={(v) => useWikiComments.getState().setShowResolved(v)} label={t('wikiComments.showResolved')} />
          </label>
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {ids.length === 0 ? (
          <p className="px-2 py-4 text-center text-caption text-muted">
            {!loaded ? (failed ? t('wikiComments.loadFailed') : t('wikiComments.loading')) : t('wikiComments.empty')}
            {!loaded && failed ? (
              <button type="button" className="ml-2 text-accent underline" onClick={retry} data-testid="wiki-comments-retry">
                {t('common.retry')}
              </button>
            ) : null}
          </p>
        ) : (
          <ul className="flex flex-col">
            {ids.map((id) => (
              <Row key={id} workspaceId={workspaceId} id={id} onOpen={onOpen} />
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

/** The desktop header's «Комментарии N» with its panel (a dropdown under the button). */
export function CommentsHeaderButton({ workspaceId, pageId }: { workspaceId: string; pageId: string }): ReactNode {
  useLocale();
  const count = useWikiComments((s) => (s.threads[pageId] ?? EMPTY).length);
  const openN = useWikiComments((s) => openThreads(s, pageId));
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const onOpen = useCallback((id: string) => {
    setOpen(false);
    useWikiComments.getState().setActive(id);
  }, []);
  useEffect(() => {
    if (!open) return undefined;
    // The panel itself lives in a portal at <body>: a click inside it is not «outside» either.
    const outside = (e: PointerEvent): void => {
      const t = e.target;
      if (!(t instanceof Node)) return;
      const within = (ref.current?.contains(t)) ?? false;
      const inPanel = t instanceof Element && !!t.closest('[data-testid="wiki-comments-panel"]');
      if (!within && !inPanel) setOpen(false);
    };
    window.addEventListener('pointerdown', outside, true);
    return () => window.removeEventListener('pointerdown', outside, true);
  }, [open]);
  return (
    <div ref={ref} className="relative flex">
      <Button variant="secondary" size="sm" onClick={() => setOpen((v) => !v)} aria-expanded={open} data-testid="wiki-comments-button">
        <MessageSquare className="size-3.5" aria-hidden />
        {plural('wikiComments.header', openN)}
        {count !== openN ? <span className="text-muted">/{count}</span> : null}
      </Button>
      {open
        ? createPortal(
            <div
              className="mat-popover anim-in fixed z-[var(--z-popover)] flex max-h-[min(480px,70vh)] w-[360px] flex-col overflow-hidden rounded-[var(--radius-card)] shadow-[var(--shadow-popover)]"
              style={panelStyle(ref.current)}
              data-testid="wiki-comments-panel"
            >
              <CommentsList workspaceId={workspaceId} pageId={pageId} onOpen={onOpen} />
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function panelStyle(anchor: HTMLElement | null): { left: number; top: number } {
  if (!anchor) return { left: -9999, top: -9999 };
  const r = anchor.getBoundingClientRect();
  const w = 360;
  return { left: Math.max(16, Math.min(r.right - w, window.innerWidth - w - 16)), top: Math.min(r.bottom + 6, window.innerHeight - 240) };
}
