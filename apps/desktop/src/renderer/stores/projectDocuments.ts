import type { BoardProjectDocument } from '@calaba/protocol';
import { create } from 'zustand';

/**
 * The documents of a board project (CBF-293): the wiki pages attached to one project. A separate,
 * small store (as the board archive's): the lists never enter the main boards store, so the events
 * of every board cannot grow it — a project's list lands here only when something asked for it
 * (the project's screen mounts). The event 131 (BOARD_PROJECT_DOCUMENTS_UPDATE) replaces a loaded
 * list whole; a list nobody loaded yet keeps loading when its screen opens (GET …/documents).
 */

/** The store's key of one project's list. */
export const projectDocsKey = (boardId: string, projectId: string): string => `${boardId}:${projectId}`;

interface ProjectDocsState {
  /** key → the list by position, or null while a load failed / was aborted. */
  documents: Readonly<Record<string, readonly BoardProjectDocument[] | null>>;
  /** The whole list of one project after a GET, a write's answer or the event 131. */
  setDocuments: (boardId: string, projectId: string, docs: readonly BoardProjectDocument[]) => void;
  /** A live event for a list this session never loaded is dropped here. */
  applyUpdate: (boardId: string, projectId: string, docs: readonly BoardProjectDocument[]) => void;
  /** One row is gone (detach; the page itself stays). */
  removeDocument: (boardId: string, projectId: string, pageId: string) => void;
  /** The board is gone for me (deleted, archived, access lost): its lists leave. */
  dropBoard: (boardId: string) => void;
}

export const useProjectDocuments = create<ProjectDocsState>()((set) => ({
  documents: {},
  setDocuments: (boardId, projectId, docs) => set((d) => ({ documents: { ...d.documents, [projectDocsKey(boardId, projectId)]: docs } })),
  applyUpdate: (boardId, projectId, docs) =>
    set((d) => (projectDocsKey(boardId, projectId) in d.documents ? { documents: { ...d.documents, [projectDocsKey(boardId, projectId)]: docs } } : {})),
  removeDocument: (boardId, projectId, pageId) =>
    set((d) => {
      const list = d.documents[projectDocsKey(boardId, projectId)];
      if (!list) return {};
      const next = list.filter((x) => x.wikiPageId !== pageId);
      if (next.length === list.length) return {};
      return { documents: { ...d.documents, [projectDocsKey(boardId, projectId)]: next } };
    }),
  dropBoard: (boardId) =>
    set((d) => {
      const prefix = `${boardId}:`;
      const documents = Object.fromEntries(Object.entries(d.documents).filter(([k]) => !k.startsWith(prefix)));
      return Object.keys(documents).length === Object.keys(d.documents).length ? {} : { documents };
    }),
}));
