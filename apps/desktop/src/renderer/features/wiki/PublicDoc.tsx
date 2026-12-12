/**
 * The document of a public wiki page (ADR-0096 §6) — the lazy chunk's entry for `/w/{code}`:
 * a fresh Y.Doc with the state stream applied and the same Tiptap editor, read-only. No sync
 * socket, no awareness; pictures come through the public files route. The page's comment marks
 * (CBF-302) decorate it too: the anchors resolve against this same Y.Doc, a tap opens the
 * read-only thread (PublicWikiComment carries the authors' names — no member directory here).
 */
import type { Editor } from '@tiptap/core';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import * as Y from 'yjs';
import { stateUpdates } from '../../lib/wiki/publicState';
import { wikiPublic } from '../../services/wikiPublic';
import { useWikiComments } from '../../stores/wikiComments';
import WikiEditor from './editor/WikiEditor';
import type { CommentMarkSource } from './editor/commentsMarks';
import { CommentsLayer } from './comments/CommentsLayer';

const NOBODY = { id: '', name: '' };

/** The Y.Doc of a state stream; null when the stream is damaged (a half document is never shown). */
function build(body: Uint8Array): Y.Doc | null {
  const d = new Y.Doc();
  try {
    d.transact(() => {
      for (const u of stateUpdates(body)) Y.applyUpdate(d, u);
    });
    return d;
  } catch {
    d.destroy();
    return null;
  }
}

/** One per answer (the page keys it by the body): the doc lives as long as the component. */
export default function PublicDoc({ code, body, onError }: { code: string; body: Uint8Array; onError: () => void }): ReactNode {
  const [doc] = useState(() => build(body));
  const [ed, setEd] = useState<Editor | null>(null);
  useEffect(() => {
    if (!doc) {
      onError();
      return;
    }
    return () => doc.destroy();
  }, [doc, onError]);
  const imagePath = useCallback((fileId: string) => wikiPublic.filePath(code, fileId), [code]);
  // Audio plays from the public files route (no session): the shared player's default app file
  // URL would 401 here, so the pill resolves its own source (CBF-301).
  const audioSrc = useCallback((fileId: string) => Promise.resolve(new URL(wikiPublic.filePath(code, fileId), window.location.origin).href), [code]);
  const comments = useMemo<CommentMarkSource>(
    () => ({
      anchors: () =>
        (useWikiComments.getState().publicThreads[code] ?? [])
          .filter((c) => !c.parentId)
          .map((c) => ({ id: c.id, anchor: c.anchor, resolved: c.resolved })),
      open: (id) => useWikiComments.getState().setActive(id),
      draft: () => undefined,
    }),
    [code],
  );
  if (!doc) return null;
  return (
    <>
      <WikiEditor
        doc={doc}
        editable={false}
        me={NOBODY}
        imagePath={imagePath}
        audioSrc={audioSrc}
        className="mt-4"
        comments={comments}
        onReady={(a) => setEd(a?.editor ?? null)}
      />
      {ed ? <CommentsLayer editor={ed} pageId="" workspaceId="" publicCode={code} canComment={false} /> : null}
    </>
  );
}
