/**
 * The floating comments UI over the wiki editor (CBF-302): the thread popover at its range and
 * the new-thread composer at the selection (desktop), the bottom sheet of both on the phone,
 * the read-only sheet of a public page. Mounted by WikiDoc / PublicDoc with the live editor —
 * the only one that can turn an anchor into viewport coordinates. Lazy and cheap: renders
 * nothing until a thread is open or a draft is being written; no timers, no animations beyond
 * the standard pop-in; follows the anchor on scroll and resize only while open.
 */
import type { Editor } from '@tiptap/core';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import type { PublicWikiComment } from '@calaba/protocol';
import { Check, RotateCcw } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, cx } from '../../../components/ui';
import { t } from '../../../i18n';
import { fmt } from '../../../lib/format';
import { anchorFromStruct, resolveAnchor } from '../../../lib/wiki/commentAnchor';
import { createThread, resolveThread } from '../../../services/wikiComments';
import { myUserId } from '../../../stores/session';
import { useWikiComments } from '../../../stores/wikiComments';
import { CommentComposer } from '../../chat/CommentComposer';
import { CommentRights, DraftBar, MENTION_LIMIT, ThreadBody } from './Thread';
import { Markdown } from '../../../lib/markdown/Markdown';

export interface CommentsLayerProps {
  editor: Editor;
  /** The page the comments belong to; the public page passes its own thread ids. */
  pageId: string;
  workspaceId: string;
  phone?: boolean;
  /** I may write comments (WIKI_VIEW on the page; false on the public page). */
  canComment: boolean;
  /** Resolve rights beyond my own threads (WIKI_MANAGE). */
  canManage?: boolean;
  /** The public page: threads resolve by id from `publicThreads`, read-only. */
  publicCode?: string;
}

const POPOVER_W = 360;
const NO_THREADS: readonly PublicWikiComment[] = [];

export const CommentsLayer = memo(function CommentsLayer({ editor, pageId, workspaceId, phone = false, canComment, canManage = false, publicCode }: CommentsLayerProps): ReactNode {
  const active = useWikiComments((s) => s.active);
  const draft = useWikiComments((s) => (s.draft?.pageId === pageId ? s.draft : null));
  // Ranges move with the document: the popover follows (the store's `ranges` is the plugin's word).
  const activeRange = useWikiComments((s) => (active ? s.ranges[active] : undefined));
  const root = useWikiComments((s) => (active && publicCode ? undefined : s.byId[active ?? '']));

  const close = useCallback(() => {
    const st = useWikiComments.getState();
    st.setActive(null);
    st.setDraft(null);
  }, []);

  const rightsOf = useCallback(
    (authorId: string): CommentRights => ({ write: canComment, resolve: canComment && (authorId === myUserId() || canManage) }),
    [canComment, canManage],
  );

  const submitDraft = useCallback(
    async (wire: string): Promise<boolean> => {
      const d = useWikiComments.getState().draft;
      if (d?.pageId !== pageId) return false;
      const c = await createThread(pageId, wire, d.anchor);
      if (!c) return false;
      const st = useWikiComments.getState();
      st.setDraft(null);
      if (!publicCode) st.setActive(c.id);
      return true;
    },
    [pageId, publicCode],
  );

  // The phone and the public page: a sheet at the bottom, no anchor to follow.
  if (phone || publicCode) {
    if (draft) {
      return createPortal(
        <div className="fixed inset-x-0 bottom-0 z-[var(--z-popover)]" data-testid="wiki-comment-sheet">
          <SheetCard onClose={close}>
            <DraftBar onClose={close} />
            <CommentComposer
              workspaceId={workspaceId}
              maxLength={4000}
              mentionLimit={MENTION_LIMIT}
              placeholder={t('wikiComments.newPlaceholder')}
              autoFocus
              onEscape={close}
              onSubmit={submitDraft}
              testId="wiki-comment-input"
              sendTestId="wiki-comment-send"
              className="px-2 pb-2 pt-2"
            />
          </SheetCard>
        </div>,
        document.body,
      );
    }
    if (!active) return null;
    return createPortal(
      <div className="fixed inset-x-0 bottom-0 z-[var(--z-popover)]" data-testid="wiki-comment-sheet">
        <SheetCard onClose={close}>
          {publicCode ? <PublicThread code={publicCode} id={active} onClose={close} /> : root ? (
            <ThreadCard pageId={pageId} workspaceId={workspaceId} id={root.id} rights={rightsOf(root.authorId)} onClose={close} scroll autoFocus reply />
          ) : (
            <GoneThread onClose={close} />
          )}
        </SheetCard>
      </div>,
      document.body,
    );
  }

  // Desktop: the popover at the anchor.
  const showDraft = !!draft;
  const anchor = draft ? anchorFromStruct(draft.anchor) : null;
  const draftRange = anchor ? resolveAnchor(editor, anchor) : null;
  return createPortal(
    <>
      {(showDraft || active) && (
        <PopoverAt editor={editor} range={showDraft ? draftRange : (activeRange ?? null)} testId="wiki-comment-popover">
          {showDraft ? (
            <>
              <DraftBar onClose={close} />
              <CommentComposer
                workspaceId={workspaceId}
                maxLength={4000}
                mentionLimit={MENTION_LIMIT}
                placeholder={t('wikiComments.newPlaceholder')}
                autoFocus
                onEscape={close}
                onSubmit={submitDraft}
                testId="wiki-comment-input"
                sendTestId="wiki-comment-send"
                className="px-2 pb-2 pt-2"
              />
            </>
          ) : root ? (
            <ThreadCard pageId={pageId} workspaceId={workspaceId} id={root.id} rights={rightsOf(root.authorId)} onClose={close} scroll autoFocus reply />
          ) : null}
          {!root && !showDraft ? <GoneThread onClose={close} /> : null}
        </PopoverAt>
      )}
    </>,
    document.body,
  );
});

/** A thread's card: the header (day · «Решить») and the body (rows + the reply field). */
const ThreadCard = memo(function ThreadCard({ pageId, workspaceId, id, rights, onClose, scroll = false, autoFocus = false, reply = false }: { pageId: string; workspaceId: string; id: string; rights: CommentRights; onClose: () => void; scroll?: boolean; autoFocus?: boolean; reply?: boolean }): ReactNode {
  const resolved = useWikiComments((s) => !!s.byId[id]?.resolved);
  const startMs = useWikiComments((s) => {
    const c = s.byId[id];
    return c?.createdAt ? timestampMs(c.createdAt) : 0;
  });
  const resolve = useCallback(() => {
    void resolveThread(pageId, id, !resolved);
  }, [pageId, id, resolved]);
  return (
    <div className="flex max-h-[min(420px,60vh)] flex-col" data-testid="wiki-comment-thread" data-thread-id={id} data-resolved={resolved || undefined}>
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        {resolved ? (
          <span className="flex min-w-0 items-center gap-1 text-caption text-success" data-testid="wiki-comment-resolved">
            <Check className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{t('wikiComments.resolved')}</span>
          </span>
        ) : null}
        <span className="flex-1" />
        {startMs ? <span className="shrink-0 text-caption text-muted">{fmt.dayLabel(new Date(startMs))}</span> : null}
        {rights.resolve ? (
          <Button variant={resolved ? 'ghost' : 'secondary'} size="sm" className="shrink-0" onClick={resolve} data-testid="wiki-comment-resolve">
            {resolved ? <RotateCcw className="size-3.5" aria-hidden /> : <Check className="size-3.5" aria-hidden />}
            {resolved ? t('wikiComments.reopen') : t('wikiComments.resolve')}
          </Button>
        ) : null}
      </div>
      <ThreadBody pageId={pageId} workspaceId={workspaceId} id={id} rights={rights} reply={reply} autoFocus={autoFocus} scroll={scroll} />
    </div>
  );
});

/** The public page's thread: names instead of the directory, no field, no resolving. */
const PublicThread = memo(function PublicThread({ code, id, onClose }: { code: string; id: string; onClose: () => void }): ReactNode {
  const rows = useWikiComments((s) => s.publicThreads[code] ?? NO_THREADS);
  const root = rows.find((r) => r.id === id);
  if (!root) {
    return <GoneThread onClose={onClose} />;
  }
  const replies = rows.filter((r) => r.parentId === id);
  return (
    <div className="flex max-h-[min(420px,60vh)] flex-col overflow-y-auto" data-testid="wiki-comment-thread" data-thread-id={id} data-resolved={root.resolved || undefined}>
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        {root.resolved ? (
          <span className="flex min-w-0 items-center gap-1 text-caption text-success" data-testid="wiki-comment-resolved">
            <Check className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{t('wikiComments.resolved')}</span>
          </span>
        ) : null}
        <span className="flex-1" />
        {root.createdAt ? <span className="shrink-0 text-caption text-muted">{fmt.dayLabel(new Date(timestampMs(root.createdAt)))}</span> : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto bg-feed px-2 py-1">
        {[root, ...replies].map((c) => (
          <PublicRow key={c.id} name={c.authorName} body={c.body} atMs={c.createdAt ? timestampMs(c.createdAt) : 0} />
        ))}
      </div>
    </div>
  );
});

const PublicRow = memo(function PublicRow({ name, body, atMs }: { name: string; body: string; atMs: number }): ReactNode {
  return (
    <div className="flex flex-col gap-0.5 rounded-[var(--radius-row)] px-2 py-1.5 hover:bg-hover" data-testid="wiki-comment">
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-caption font-medium text-fg">{name || t('wikiComments.formerAuthor')}</span>
        {atMs ? <span className="shrink-0 text-micro text-muted">{fmt.time(new Date(atMs))}</span> : null}
      </div>
      <div className="text-body text-fg">
        <Markdown text={body} mention={(v: string, key: string) => <span key={key}>{v}</span>} />
      </div>
    </div>
  );
});

/** The thread disappeared while its popover was open (deleted elsewhere). */
function GoneThread({ onClose }: { onClose: () => void }): ReactNode {
  return (
    <div className="flex items-center gap-2 px-3 py-3 text-body text-muted" role="status">
      <span className="min-w-0 flex-1">{t('wikiComments.gone')}</span>
      <Button variant="secondary" size="sm" onClick={onClose}>
        {t('common.close')}
      </Button>
    </div>
  );
}

/** The phone / public sheet: a card at the bottom; a tap on the backdrop or Esc closes. */
function SheetCard({ children, onClose }: { children: ReactNode; onClose: () => void }): ReactNode {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      className="fixed inset-0 z-[var(--z-popover)] flex flex-col justify-end"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="mat-popover anim-in mx-auto flex w-full max-w-[560px] flex-col overflow-hidden rounded-t-[var(--radius-card)] shadow-[var(--shadow-popover)]">{children}</div>
    </div>
  );
}

/** A popover placed at a document range; follows scroll and resize while open. */
function PopoverAt({ editor, range, children, testId }: { editor: Editor; range: { from: number; to: number } | null; children: ReactNode; testId?: string }): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const place = useCallback(() => {
    const el = ref.current;
    if (!el || editor.isDestroyed) return;
    if (!range) {
      el.style.visibility = 'hidden';
      return;
    }
    try {
      const a = editor.view.coordsAtPos(range.from);
      const b = editor.view.coordsAtPos(range.to, -1);
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const mid = (Math.min(a.left, b.left) + Math.max(a.right, b.right)) / 2;
      const left = Math.max(16, Math.min(mid - w / 2, window.innerWidth - w - 16));
      const top = a.top - h - 8 < 8 ? Math.max(a.bottom, b.bottom) + 8 : a.top - h - 8;
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.visibility = '';
    } catch {
      el.style.visibility = 'hidden';
    }
  }, [editor, range]);
  useLayoutEffect(() => {
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [place]);
  // A click outside closes (a click on another mark reopens with that thread: pointerdown runs
  // first, closes; the mark's click then sets its own active). Esc too — the focus may well stay
  // in the editor, so the popover's own onKeyDown is not enough.
  useEffect(() => {
    const close = (): void => {
      const st = useWikiComments.getState();
      st.setActive(null);
      st.setDraft(null);
    };
    const outside = (e: PointerEvent): void => {
      if (ref.current && e.target instanceof Node && !ref.current.contains(e.target)) close();
    };
    const esc = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      const t = e.target;
      if (t instanceof Node && ref.current?.contains(t)) {
        close();
        return;
      }
      // Another open dialog (the delete confirm, the expanded editor) owns this Esc.
      if (t instanceof Element && t.closest('[role="dialog"]')) return;
      close();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', esc, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', esc, true);
    };
  }, []);
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={t('wikiComments.thread')}
      className="mat-popover anim-in fixed z-[var(--z-popover)] flex w-[min(360px,calc(100vw-32px))] flex-col overflow-hidden rounded-[var(--radius-card)] shadow-[var(--shadow-popover)]"
      style={{ left: -9999, top: -9999 }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          const st = useWikiComments.getState();
          st.setActive(null);
          st.setDraft(null);
        }
      }}
      {...(testId ? { 'data-testid': testId } : {})}
    >
      {children}
    </div>
  );
}
