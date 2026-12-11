import { FileText, Search } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { BoardFeature, type BoardProjectDocument } from '@calaba/protocol';
import { Bar } from '../../components/Bar';
import { Button, Input, cx } from '../../components/ui';
import { t } from '../../i18n';
import { useMobile } from '../../lib/mobile';
import { reorderProjectDocuments, listProjectDocuments } from '../../services/boards';
import { useBoards } from '../../stores/boards';
import { useBoardsUi } from '../../stores/boardsUi';
import { useProjectDocuments } from '../../stores/projectDocuments';
import { DocRow, DocsAddButton } from './ProjectDocuments';
import { mayEditBoardItems } from './model';
import { useFeatureOn } from './useBoardView';
import { useBoardScoped } from './useTaskPerms';

const docName = (d: BoardProjectDocument): string => d.title || t('wiki.untitled');

/**
 * The full documents list of a project (CBF-294): replaces the board's content in place (the task
 * archive's mechanic, `useBoardsUi.projectDocsOf`); Esc, «К проекту» or the phone's back return.
 * Every attached page in the project's order, its own scroll (≤ 200 rows — plain, no
 * virtualization), a local title filter, «+ Добавить» with the band's picker, the mouse drag for
 * the order (the drop line is the truth; the server keeps the rows this viewer cannot see put)
 * and the row menu of the summary's rows. The band on the project screen opens it («Показать
 * все» / the head).
 */
export function ProjectDocsList({ boardId, workspaceId, projectId }: { boardId: string; workspaceId: string; projectId: string }): ReactNode {
  const perms = useBoards((s) => s.boards[boardId]?.permissions);
  const scoped = useBoardScoped(boardId);
  const projectsOn = useFeatureOn(boardId, BoardFeature.PROJECTS);
  const canEdit = projectsOn && mayEditBoardItems(perms) && !scoped;
  const docs = useProjectDocuments(useShallow((s) => s.documents[`${boardId}:${projectId}`] ?? []));
  const [loaded, setLoaded] = useState(false);
  const [text, setText] = useState('');
  const project = useBoards((s) => s.boards[boardId]?.projects.find((p) => p.id === projectId));
  const mobile = useMobile();
  useEffect(() => {
    const ac = new AbortController();
    void listProjectDocuments(boardId, projectId, ac.signal).then(() => {
      if (!ac.signal.aborted) setLoaded(true);
    });
    return () => ac.abort();
  }, [boardId, projectId]);
  const back = useCallback((): void => useBoardsUi.getState().setProjectDocsOf(null), []);
  const query = text.trim().toLowerCase();
  const shown = useMemo(() => (query ? docs.filter((d) => docName(d).toLowerCase().includes(query)) : docs), [docs, query]);

  // The drag (the band's rows dropped it; here the whole order is editable): a mouse press that
  // moves past 5 px, an accent line at the drop, the drop writes the whole visible order.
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
    // The drag is a mouse gesture only: a touch scroll started on a row never turns into a reorder.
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
      // it; the slots right of `from` shift left once the dragged row leaves.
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

  const field = (
    <Input
      icon={<Search />}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        // Esc leaves the field and the list at once (the boards' Esc sees the field is gone).
        if (e.key === 'Escape') (e.target as HTMLInputElement).blur();
      }}
      placeholder={t('projects.docs.listSearch')}
      aria-label={t('projects.docs.listSearch')}
      maxLength={100}
      data-testid="project-docs-filter"
    />
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="project-docs-list-screen">
      <Bar plain className="gap-2 pl-2 pr-3 mobile:pl-1" data-testid="project-docs-list-header">
        <Button variant="ghost" size="md" onClick={back} data-testid="project-docs-back">
          {t('projects.docs.back')}
        </Button>
        <h1 className="flex min-w-0 flex-1 items-center gap-2 truncate text-headline font-semibold mobile:text-list" title={project?.name}>
          <FileText className="size-[18px] shrink-0 text-muted" aria-hidden />
          <span className="truncate">{t('projects.docs.listTitle')}</span>
          {project ? <span className="hidden min-w-0 truncate text-caption font-normal text-muted lg:inline">{project.name}</span> : null}
        </h1>
        {canEdit ? <DocsAddButton boardId={boardId} workspaceId={workspaceId} projectId={projectId} docs={docs} /> : null}
        {mobile ? null : <div className="w-60">{field}</div>}
      </Bar>
      {mobile ? <div className="shrink-0 px-3 pb-2">{field}</div> : null}
      <div ref={list} className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto" data-testid="project-docs-scroll">
        <div className="px-2 py-1">
          {!loaded ? null : shown.map((d) => (
            <DocRow
              key={d.wikiPageId}
              boardId={boardId}
              workspaceId={workspaceId}
              projectId={projectId}
              doc={d}
              canEdit={canEdit}
              dragging={drag === d.wikiPageId}
              onPointerDown={canEdit ? onRowPointerDown : undefined}
            />
          ))}
          {loaded && docs.length > 0 && !shown.length ? (
            <p className="px-4 py-8 text-center text-body text-muted" data-testid="project-docs-nomatch">
              {t('projects.docs.listNoMatch')}
            </p>
          ) : null}
          {loaded && !docs.length ? (
            <p className="px-4 py-8 text-center text-body text-muted" data-testid="project-docs-list-empty">
              {t('projects.docs.empty')}
            </p>
          ) : null}
        </div>
        {line !== null ? <div aria-hidden className="pointer-events-none absolute inset-x-4 z-10 h-0.5 rounded-full bg-accent" style={{ top: line }} /> : null}
      </div>
    </div>
  );
}
