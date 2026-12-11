import * as Dropdown from '../../components/radix/dropdown-menu';
import { ChevronDown, ChevronRight, Ellipsis, FileStack, FileText, Link2, Plus, Trash2 } from 'lucide-react';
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
import { addProjectDocument, listProjectDocuments, removeProjectDocument } from '../../services/boards';
import { copyPageLink, loadChildren, loadTemplates, openWikiHit, searchPages, wikiApi } from '../../services/wiki';
import { reportPlanError } from '../../services/plan';
import { useBoards } from '../../stores/boards';
import { useBoardsUi } from '../../stores/boardsUi';
import { useProjectDocuments } from '../../stores/projectDocuments';
import { toast } from '../../stores/toasts';
import { useWiki } from '../../stores/wiki';
import { useWikiTemplates } from '../../stores/wikiTemplates';
import { menuBox, menuItem, menuSeparator } from '../shell/menu';
import { mayEditBoardItems } from './model';
import { useFeatureOn } from './useBoardView';
import { useBoardScoped } from './useTaskPerms';

const NO_DOCS: readonly BoardProjectDocument[] = [];
/** The summary shows the first rows only; the full order lives on the documents list screen. */
const SUMMARY_ROWS = 3;

/** One picker row of «+ Добавить»: a page of the workspace's wiki. */
interface PageChoice extends PickerItem {
  label: string;
  pageId: string;
  icon: string;
  /** The row creates a new page from the query instead of picking one. */
  create?: boolean;
  /** The row creates a new page as a copy of this template (CBF-304). */
  templateOf?: string;
}

/**
 * The project's documents summary (CBF-294): a compact band above the board's own content that
 * never grows past a few rows — the head («Документы · N», the fold chevron, «+ Добавить» for
 * editors), the first rows in the project's order and, when there are more, the «Показать все»
 * row that opens the full documents list (the board's content stays under it, the board search
 * hides the band). The rows read like the list's: the page's emoji or a quiet glyph, the title
 * («Без названия» dimmed), the page's age, the hover menu; no drag here — the order changes on
 * the list screen only. The list loads with the screen (GET …/documents) and stays current by
 * BOARD_PROJECT_DOCUMENTS_UPDATE.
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
  const shown = open ? docs.slice(0, SUMMARY_ROWS) : [];
  const more = docs.length > SUMMARY_ROWS;
  const openAll = useCallback((): void => useBoardsUi.getState().setProjectDocsOf(boardId), [boardId]);
  return (
    <section className="shrink-0 border-b border-line" data-testid="project-docs" data-count={docs.length}>
      <div className="flex h-10 items-center gap-1 pl-2 pr-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={t('projects.docs.foldLabel')}
          className="grid h-7 w-6 shrink-0 place-items-center rounded-[var(--radius-row)] text-muted hover:bg-hover hover:text-fg"
          data-testid="project-docs-toggle"
        >
          <ChevronDown className={cx('size-3.5 transition-transform duration-[var(--motion-fast)]', !open && '-rotate-90')} strokeWidth={2.25} aria-hidden />
        </button>
        <button
          type="button"
          onClick={openAll}
          className="flex h-7 min-w-0 items-center gap-2 rounded-[var(--radius-row)] px-1.5 text-caption font-medium text-muted hover:text-fg"
          data-testid="project-docs-title"
          title={t('projects.docs.openAll')}
        >
          <span>{t('projects.docs.title')}</span>
          <span className="tabular-nums text-faint" data-testid="project-docs-count">
            {docs.length}
          </span>
        </button>
        <span className="min-w-0 flex-1" />
        {canEdit ? <DocsAddButton boardId={boardId} workspaceId={workspaceId} projectId={projectId} docs={docs} /> : null}
      </div>
      {open ? (
        <>
          {!loaded ? <Spinner className="mx-auto my-3" /> : null}
          {loaded && !docs.length ? (
            <p className="px-6 pb-3 text-caption text-muted" data-testid="project-docs-empty">
              {t(canEdit ? 'projects.docs.empty' : 'projects.docs.none')}
            </p>
          ) : null}
          {shown.map((d) => (
            <DocRow key={d.wikiPageId} boardId={boardId} workspaceId={workspaceId} projectId={projectId} doc={d} canEdit={canEdit} />
          ))}
          {more ? (
            <button
              type="button"
              onClick={openAll}
              className="mx-2 mb-1 flex h-8 items-center gap-1 rounded-[var(--radius-row)] px-2 text-caption text-accent-text hover:bg-hover"
              data-testid="project-docs-show-all"
            >
              {t('projects.docs.showAll', { n: docs.length })}
              <ChevronRight className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </>
      ) : null}
    </section>
  );
});

/** «+ Добавить»: the wiki picker (the search of `GET /api/search?type=wiki`) with a «Создать документ» row. */
export function DocsAddButton({ boardId, workspaceId, projectId, docs }: { boardId: string; workspaceId: string; projectId: string; docs: readonly BoardProjectDocument[] }): ReactNode {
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
  // The workspace's document templates (CBF-304): creating from one copies its content. Read with
  // the picker's first open, cached in the store.
  const tplState = useWikiTemplates((s) => s.load[workspaceId]);
  const templates = useWikiTemplates((s) => s.templates[workspaceId]);
  useEffect(() => {
    if (open) {
      void loadChildren(workspaceId, TOP);
      if (!tplState) void loadTemplates(workspaceId);
    }
  }, [open, workspaceId, tplState]);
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
    // Templates stand above the pages: creating from one is the picker's shortcut for a document
    // that starts filled (a query filters them by title like everything else).
    const tpls: PageChoice[] =
      tplState === 'ready'
        ? (templates ?? [])
            .filter((x) => !q || (x.title || t('wiki.untitled')).toLocaleLowerCase().includes(q.toLocaleLowerCase()))
            .map((x) => ({ id: `tpl:${x.id}`, pageId: '', templateOf: x.id, search: [x.title], label: x.title || t('wiki.untitled'), icon: x.icon }))
        : [];
    // The creation row stands last, as «Создать лейбл «…»» does; the picker is mounted for editors only.
    const create: PageChoice[] = [{ id: '__create', pageId: '', search: [q], label: q ? t('projects.docs.createNamed', { name: q }) : t('projects.docs.create'), icon: '', create: true }];
    return [
      ...(tpls.length ? [{ id: 'tpl', label: t('wiki.template.section'), items: tpls }] : []),
      { id: 'p', label: '', items: list },
      { id: 'c', label: '', items: create },
    ];
  }, [text, results, known, attached, templates, tplState]);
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
      if (c.templateOf) {
        const tpl = (templates ?? []).find((x) => x.id === c.templateOf);
        const title = text.trim() || (tpl ? t('wiki.template.copyOf', { name: tpl.title || t('wiki.untitled') }) : '');
        void createAndAttach(boardId, workspaceId, projectId, title, c.templateOf);
      } else if (c.create) void createAndAttach(boardId, workspaceId, projectId, text.trim());
      else void addProjectDocument(boardId, projectId, c.pageId);
    },
    [boardId, workspaceId, projectId, text, templates],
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
          ) : c.templateOf ? (
            <span className="grid size-5 shrink-0 place-items-center text-body" aria-hidden>
              {c.icon || <FileStack className="size-4 text-muted" aria-hidden />}
            </span>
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
 * «Создать документ»: a wiki page (a new top-level one, the title from the query; from a template
 * — with its content copied, CBF-304) attached to the project at once; the page itself stays in
 * the wiki's tree. A plan limit (the page cap) goes to its own toast; a failure to attach (no
 * WIKI_VIEW, the plan cap on documents) — the generic text.
 */
async function createAndAttach(boardId: string, workspaceId: string, projectId: string, title: string, templateOf = ''): Promise<void> {
  try {
    const r = await wikiApi.create(workspaceId, '', title.slice(0, 200), '', templateOf);
    if (!r.page) return;
    useWiki.getState().upsert(r.page);
    await addProjectDocument(boardId, projectId, r.page.id);
  } catch (e) {
    if (reportPlanError(e, workspaceId)) return;
    toast.fail(e, t('wiki.err.create'));
  }
}

/** One document row: emoji or the page glyph, the title, the age, the hover menu. A click opens the page. */
export const DocRow = memo(function DocRow({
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
  dragging?: boolean;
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
      className={cx(
        'group/doc flex h-9 touch-pan-y items-center gap-2 rounded-[var(--radius-row)] px-2 hover:bg-hover mobile:h-11',
        dragging && 'opacity-40',
        onPointerDown && 'cursor-grab',
      )}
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
