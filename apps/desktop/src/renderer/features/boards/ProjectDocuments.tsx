import * as Dropdown from '../../components/radix/dropdown-menu';
import { ChevronDown, ChevronRight, Ellipsis, FileText, Link2, Plus, Trash2 } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { BoardFeature, type BoardProjectDocument } from '@calaba/protocol';
import { PickerPopover } from '../../components/picker/Picker';
import type { PickerGroup, PickerItem } from '../../components/picker/pickerModel';
import { Spinner, Tip, cx } from '../../components/ui';
import { t } from '../../i18n';
import { ageOf } from '../../lib/boards/age';
import { fmt } from '../../lib/format';
import { TOP, childKey } from '../../lib/wiki/tree';
import { addProjectDocument, listProjectDocuments, removeProjectDocument, reorderProjectDocuments } from '../../services/boards';
import { copyPageLink, loadChildren, openWikiHit, searchPages, wikiApi } from '../../services/wiki';
import { reportPlanError } from '../../services/plan';
import { useBoards } from '../../stores/boards';
import { useProjectDocuments } from '../../stores/projectDocuments';
import { toast } from '../../stores/toasts';
import { useWiki } from '../../stores/wiki';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';
import { mayEditBoardItems } from './model';
import { useFeatureOn } from './useBoardView';
import { useBoardScoped } from './useTaskPerms';

const NO_DOCS: readonly BoardProjectDocument[] = [];

/** One picker row of «+ Добавить»: a page of the workspace's wiki. */
interface PageChoice extends PickerItem {
  label: string;
  pageId: string;
  icon: string;
  /** The row creates a new page from the query instead of picking one. */
  create?: boolean;
}

/**
 * The project's documents section (CBF-293): the wiki pages attached to the project, by position.
 * One collapsible band above the board's own content, like the task's «Вехи»: a 40 px head with
 * the count and the one action («+ Добавить», editors only), 36 px rows below (44 on the phone) —
 * the page's emoji or a quiet page glyph, the title («Без названия» dimmed), the page's age at the
 * right and, under a hover, the row menu (open, copy the link, detach; a detach never touches the
 * page itself). A row opens the page in the wiki section; a drag reorders the visible rows (PUT
 * …/documents/order — the server keeps the rows I do not see). The list loads with the screen
 * (GET …/documents) and stays current by BOARD_PROJECT_DOCUMENTS_UPDATE.
 */
export const ProjectDocuments = memo(function ProjectDocuments({ boardId, workspaceId, projectId }: { boardId: string; workspaceId: string; projectId: string }): ReactNode {
  const perms = useBoards((s) => s.boards[boardId]?.permissions);
  const scoped = useBoardScoped(boardId);
  const projectsOn = useFeatureOn(boardId, BoardFeature.PROJECTS);
  const canEdit = projectsOn && mayEditBoardItems(perms) && !scoped;
  const docs = useProjectDocuments(useShallow((s) => s.documents[`${boardId}:${projectId}`] ?? NO_DOCS));
  const [loaded, setLoaded] = useState(false);
  // The band folds like the task's milestones do — the head's chevron; local state, nothing persisted.
  const [open, setOpen] = useState(true);
  useEffect(() => {
    const ac = new AbortController();
    void listProjectDocuments(boardId, projectId, ac.signal).then(() => {
      if (!ac.signal.aborted) setLoaded(true);
    });
    return () => ac.abort();
  }, [boardId, projectId]);
  return (
    <section className="shrink-0 border-b border-line" data-testid="project-docs" data-count={docs.length}>
      <div className="flex h-10 items-center gap-2 pl-4 pr-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex h-7 min-w-0 items-center gap-2 rounded-[var(--radius-row)] px-2 text-caption font-medium text-muted hover:text-fg"
          data-testid="project-docs-toggle"
        >
          <ChevronDown className={cx('size-3.5 shrink-0 transition-transform duration-[var(--motion-fast)]', !open && '-rotate-90')} strokeWidth={2.25} aria-hidden />
          <span>{t('projects.docs.title')}</span>
          <span className="tabular-nums text-faint" data-testid="project-docs-count">
            {docs.length}
          </span>
        </button>
        <span className="min-w-0 flex-1" />
        {canEdit ? <DocsAddButton boardId={boardId} workspaceId={workspaceId} projectId={projectId} docs={docs} /> : null}
      </div>
      {open ? <DocsRows boardId={boardId} workspaceId={workspaceId} projectId={projectId} docs={docs} loaded={loaded} canEdit={canEdit} /> : null}
    </section>
  );
});

/** «+ Добавить»: the wiki picker (the search of `GET /api/search?type=wiki`) with a «Создать документ» row. */
function DocsAddButton({ boardId, workspaceId, projectId, docs }: { boardId: string; workspaceId: string; projectId: string; docs: readonly BoardProjectDocument[] }): ReactNode {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [results, setResults] = useState<readonly PageChoice[]>([]);
  const [loading, setLoading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  // A closed picker forgets its query (derived during render, no effect round trip).
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) {
      setText('');
      setResults([]);
    }
  }
  const attached = useMemo(() => new Set(docs.map((d) => d.wikiPageId)), [docs]);
  // Empty query: the workspace's top-level pages (loaded by the wiki section; a viewer who never
  // opened it gets them on the picker's first open — the wiki service dedupes the inflight load).
  const rootIds = useWiki(useShallow((s) => s.lists[childKey(workspaceId, TOP)] ?? []));
  useEffect(() => {
    if (open) void loadChildren(workspaceId, TOP);
  }, [open, workspaceId]);
  const known = useMemo((): readonly PageChoice[] => {
    const pages = useWiki.getState().pages;
    const out: PageChoice[] = [];
    for (const id of rootIds) {
      const p = pages[id];
      if (!p || p.trashedAt) continue;
      out.push({ id, pageId: id, search: [p.title], label: p.title || t('wiki.untitled'), icon: p.icon });
    }
    return out;
  }, [rootIds]);
  const groups = useMemo((): ReadonlyArray<PickerGroup<PageChoice>> => {
    const q = text.trim();
    const list = (q ? results : known).filter((p) => !attached.has(p.pageId));
    // The creation row stands last, as «Создать лейбл «…»» does; the picker is mounted for editors only.
    const create: PageChoice[] = [{ id: '__create', pageId: '', search: [q], label: q ? t('projects.docs.createNamed', { name: q }) : t('projects.docs.create'), icon: '', create: true }];
    return [
      { id: 'p', label: '', items: list },
      { id: 'c', label: '', items: create },
    ];
  }, [text, results, known, attached]);
  const search = useCallback(
    (query: string) => {
      pending.current?.abort();
      const q = query.trim();
      if (!q) {
        setResults([]);
        setLoading(false);
        return;
      }
      const ac = new AbortController();
      pending.current = ac;
      setLoading(true);
      searchPages(workspaceId, q, ac.signal)
        .then((hits) => {
          if (ac.signal.aborted) return;
          setResults(hits.map((h) => ({ id: h.id, pageId: h.id, search: [h.title], label: h.title || t('wiki.untitled'), icon: h.icon })));
          setLoading(false);
        })
        .catch(() => {
          if (!ac.signal.aborted) setLoading(false);
        });
    },
    [workspaceId],
  );
  const onPick = useCallback(
    (c: PageChoice) => {
      setOpen(false);
      if (c.create) void createAndAttach(boardId, workspaceId, projectId, text.trim());
      else void addProjectDocument(boardId, projectId, c.pageId);
    },
    [boardId, workspaceId, projectId, text],
  );
  return (
    <PickerPopover
      open={open}
      onOpenChange={setOpen}
      width={320}
      align="end"
      groups={groups}
      onQuery={search}
      loading={loading}
      onInput={setText}
      onSelect={onPick}
      placeholder={t('projects.docs.pickerPlaceholder')}
      label={t('projects.docs.add')}
      emptyText={t('projects.docs.pickerEmpty')}
      testId="project-docs-picker"
      renderItem={(c) => (
        <>
          {c.create ? (
            <Plus className="size-4 shrink-0 text-muted" aria-hidden />
          ) : (
            <span className="grid size-5 shrink-0 place-items-center text-body" aria-hidden>
              {c.icon || <FileText className="size-4 text-muted" />}
            </span>
          )}
          <span className="min-w-0 flex-1 truncate">{c.label}</span>
        </>
      )}
    >
      <button
        type="button"
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-caption text-muted hover:bg-hover hover:text-fg"
        data-testid="project-docs-add"
        aria-haspopup="dialog"
      >
        <Plus className="size-3.5" aria-hidden />
        <span>{t('projects.docs.add')}</span>
      </button>
    </PickerPopover>
  );
}

/**
 * «Создать документ»: a wiki page (a new top-level one, the title from the query) attached to the
 * project at once; the page itself stays in the wiki's tree. A plan limit (the page cap) goes to
 * its own toast; a failure to attach (no WIKI_VIEW, the plan cap on documents) — the generic text.
 */
async function createAndAttach(boardId: string, workspaceId: string, projectId: string, title: string): Promise<void> {
  try {
    const r = await wikiApi.create(workspaceId, '', title.slice(0, 200), '');
    if (!r.page) return;
    useWiki.getState().upsert(r.page);
    await addProjectDocument(boardId, projectId, r.page.id);
  } catch (e) {
    if (reportPlanError(e, workspaceId)) return;
    toast.fail(e, t('wiki.err.create'));
  }
}

/** The rows: the loading spinner, the empty hint or the rows with the drag and the row menu. */
function DocsRows({ boardId, workspaceId, projectId, docs, loaded, canEdit }: { boardId: string; workspaceId: string; projectId: string; docs: readonly BoardProjectDocument[]; loaded: boolean; canEdit: boolean }): ReactNode {
  // The drag (the projects page's mechanic): a press that moves past 5 px, an accent line at the
  // drop, the drop writes the whole visible order (the server keeps the hidden rows put).
  const list = useRef<HTMLDivElement>(null);
  const press = useRef<{ id: string; x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [line, setLine] = useState<number | null>(null);
  const dropAt = useCallback(
    (clientY: number): { id: string; before: boolean } | null => {
      const el = list.current;
      if (!el) return null;
      for (const row of [...el.querySelectorAll<HTMLElement>('[data-doc-row]')]) {
        const r = row.getBoundingClientRect();
        if (clientY >= r.top && clientY <= r.bottom) return { id: row.dataset.docRow ?? '', before: clientY < r.top + r.height / 2 };
      }
      return null;
    },
    [],
  );
  const onRowPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>, id: string) => {
    // The drag is a mouse gesture only: on a touch the band scrolls (touch-action: pan-y), and a
    // scroll started on a row must never turn into a reorder.
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    press.current = { id, x: e.clientX, y: e.clientY };
  }, []);
  useEffect(() => {
    const move = (e: PointerEvent): void => {
      const p = press.current;
      if (!p) return;
      if (!drag && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 5) return;
      if (!drag) setDrag(p.id);
      const at = dropAt(e.clientY);
      const el = list.current;
      if (!el || !at) {
        setLine(null);
        return;
      }
      const row = el.querySelector<HTMLElement>(`[data-doc-row="${at.id}"]`);
      if (!row) {
        setLine(null);
        return;
      }
      const r = row.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      setLine((at.before ? r.top : r.bottom) - box.top + el.scrollTop - 1);
    };
    const up = (e: PointerEvent): void => {
      const p = press.current;
      press.current = null;
      if (!p || !drag) return;
      const at = dropAt(e.clientY);
      setDrag(null);
      setLine(null);
      if (!at || at.id === p.id) return;
      const ids = docs.map((d) => d.wikiPageId);
      const target = ids.indexOf(at.id);
      const from = ids.indexOf(p.id);
      if (target < 0 || from < 0) return;
      // The drop line is the truth: above the target's middle inserts before it, below — after
      // it. `raw` is the slot in the current order; after the dragged row leaves, the slots
      // right of `from` shift left by one.
      const raw = at.before ? target : target + 1;
      const index = raw > from ? raw - 1 : raw;
      if (index === from) return; // the row returned to its own place
      const next = ids.filter((x) => x !== p.id);
      next.splice(index, 0, p.id);
      void reorderProjectDocuments(boardId, projectId, next);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [drag, dropAt, docs, boardId, projectId]);
  if (!loaded) return <Spinner className="mx-auto my-3" />;
  if (!docs.length)
    return (
      <p className="px-6 pb-3 text-caption text-muted" data-testid="project-docs-empty">
        {t('projects.docs.empty')}
      </p>
    );
  return (
    <div ref={list} className="relative flex flex-col pb-1" data-testid="project-docs-list">
      {docs.map((d) => (
        <DocRow key={d.wikiPageId} boardId={boardId} workspaceId={workspaceId} projectId={projectId} doc={d} canEdit={canEdit} dragging={drag === d.wikiPageId} onPointerDown={canEdit ? onRowPointerDown : undefined} />
      ))}
      {line !== null ? <div aria-hidden className="pointer-events-none absolute inset-x-4 z-10 h-0.5 rounded-full bg-accent" style={{ top: line }} /> : null}
    </div>
  );
}

/** One document row: emoji or the page glyph, the title, the age, the hover menu. A click opens the page. */
const DocRow = memo(function DocRow({
  boardId,
  workspaceId,
  projectId,
  doc,
  canEdit,
  dragging,
  onPointerDown,
}: {
  boardId: string;
  workspaceId: string;
  projectId: string;
  doc: BoardProjectDocument;
  canEdit: boolean;
  dragging: boolean;
  onPointerDown?: ((e: ReactPointerEvent<HTMLDivElement>, id: string) => void) | undefined;
}): ReactNode {
  const [menu, setMenu] = useState(false);
  // The age freezes at the mount and refreshes when the row re-renders with a new updatedAt (a
  // live event, a detach) — no timer of its own (docs/14: nothing ticks in the quiet).
  const [now] = useState(() => Date.now());
  const open = useCallback((): void => openWikiHit(workspaceId, doc.wikiPageId), [workspaceId, doc.wikiPageId]);
  const at = doc.updatedAt ? timestampMs(doc.updatedAt) : 0;
  const age = ageOf(at, now);
  const name = doc.title || t('wiki.untitled');
  return (
    <div
      onPointerDown={onPointerDown ? (e) => onPointerDown(e, doc.wikiPageId) : undefined}
      className={cx('group/doc mx-2 flex h-9 touch-pan-y items-center gap-2 rounded-[var(--radius-row)] px-2 hover:bg-hover mobile:h-11', dragging && 'opacity-40', onPointerDown && 'cursor-grab')}
      data-doc-row={doc.wikiPageId}
      data-testid="project-docs-row"
    >
      <span className="grid size-5 shrink-0 place-items-center text-body" aria-hidden>
        {doc.icon || <FileText className="size-4 text-muted" />}
      </span>
      <button type="button" onClick={open} className="flex min-w-0 flex-1 items-center text-left" data-testid="project-docs-open" title={name}>
        <span className={cx('min-w-0 truncate text-body', !doc.title && 'text-faint')}>{name}</span>
      </button>
      {age ? (
        <Tip label={t('projects.docs.updatedTip', { when: fmt.dateTime(new Date(at), 'short') })}>
          <span className="shrink-0 text-caption text-faint tabular-nums" data-testid="project-docs-age">
            {t(age.key, { n: age.n })}
          </span>
        </Tip>
      ) : null}
      <Dropdown.Root modal={false} open={menu} onOpenChange={setMenu}>
        <Dropdown.Trigger asChild>
          <button
            type="button"
            aria-label={t('projects.docs.rowMenu', { name })}
            className={cx(
              'grid size-6 shrink-0 place-items-center rounded-[var(--radius-icon)] text-muted hover:bg-hover hover:text-fg mobile:size-8',
              menu ? 'opacity-100' : 'opacity-0 group-hover/doc:opacity-100 focus-visible:opacity-100 mobile:opacity-100',
            )}
            data-testid="project-docs-more"
          >
            <Ellipsis className="size-4" aria-hidden />
          </button>
        </Dropdown.Trigger>
        <Dropdown.Portal>
          <Dropdown.Content className={cx(menuBox, 'w-56')} sideOffset={4} align="end" collisionPadding={16}>
            <Dropdown.Item className={menuItem} onSelect={open} data-testid="project-docs-open-item">
              <ChevronRight className="size-4" aria-hidden /> {t('projects.docs.open')}
            </Dropdown.Item>
            <Dropdown.Item className={menuItem} onSelect={() => copyPageLink(doc.wikiPageId)} data-testid="project-docs-copy">
              <Link2 className="size-4" aria-hidden /> {t('projects.docs.copyLink')}
            </Dropdown.Item>
            {canEdit ? (
              <>
                <Dropdown.Separator className={menuSeparator} />
                <Dropdown.Item className={cx(menuItem, 'text-danger-text')} onSelect={() => void removeProjectDocument(boardId, projectId, doc.wikiPageId)} data-testid="project-docs-remove">
                  <Trash2 className="size-4" aria-hidden /> {t('projects.docs.remove')}
                </Dropdown.Item>
              </>
            ) : null}
          </Dropdown.Content>
        </Dropdown.Portal>
      </Dropdown.Root>
    </div>
  );
});
