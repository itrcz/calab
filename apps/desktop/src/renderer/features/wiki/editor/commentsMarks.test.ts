// @vitest-environment jsdom
/**
 * The comment marks plugin (CBF-302): a thread whose anchor resolves against the document
 * becomes an inline decoration the view actually draws (the span with the class and the thread
 * id), the resolved range lands in the store for the list's «фрагмент удалён», and a mark's
 * click opens its thread. The anchor itself is covered by lib/wiki/commentAnchor.test.ts.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { WikiPageCommentSchema } from '@calaba/protocol';
import * as Y from 'yjs';
import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { anchorOfPositions, anchorToStruct } from '../../../lib/wiki/commentAnchor';
import type { JsonObject } from '@bufbuild/protobuf';
import type { WikiPageComment } from '@calaba/protocol';
import { useWikiComments } from '../../../stores/wikiComments';
import WikiEditor from './WikiEditor';
import { wikiCommentsKey } from './commentsMarks';

vi.mock('../../../platform', () => ({
  platform: { kind: 'web', apiBase: '', directMedia: false, mediaUrl: () => new Promise<string>(() => undefined), apiFetch: vi.fn(), app: { openExternal: vi.fn() } },
}));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const rect = (): DOMRect => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) });
  Range.prototype.getBoundingClientRect = rect;
  Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
  document.elementFromPoint = () => null;
  Element.prototype.scrollIntoView = () => undefined;
});

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  useWikiComments.setState({ byId: {}, threads: {}, replies: {}, loaded: {}, failed: {}, ranges: {}, active: null, draft: null });
});

const FROM = 'First '.length + 1;
const TO = FROM + 'paragraph'.length;

/** An editor over a Y.Doc with two plain paragraphs, with the comments plugin on. */
function mount(): Editor {
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment('default');
  for (const text of ['First paragraph with words', 'Second paragraph here']) {
    const t = new Y.XmlText();
    t.insert(0, text);
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [t]);
    frag.push([p]);
  }
  let editor: Editor | null = null;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(WikiEditor, {
        doc,
        editable: true,
        me: { id: 'u1', name: 'A' },
        comments: {
          anchors: () => useWikiComments.getState().threads.p1?.map((id) => {
            const c = useWikiComments.getState().byId[id];
            return { id, anchor: c?.anchor, resolved: !!c?.resolved };
          }) ?? [],
          open: (id) => useWikiComments.getState().setActive(id),
          draft: () => undefined,
        },
        onReady: (a) => {
          editor = a?.editor ?? null;
        },
      }),
    );
  });
  if (!editor) throw new Error('editor not ready');
  return editor;
}

/** A comment row for the store, the wire way. */
function comment(id: string, anchor: JsonObject, resolved = false): WikiPageComment {
  return create(WikiPageCommentSchema, { id, pageId: 'p1', authorId: '', parentId: '', body: 'x', mentions: [], resolved, resolvedBy: '', anchor });
}

describe('commentsMarks', () => {
  it('draws a thread over its anchored range, opens it on a click, dims resolved, drops gone', () => {
    const ed = mount();
    // Select "paragraph" and focus (the bubble bar shows on a focused selection) the way the app does.
    act(() => {
      ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, FROM, TO)));
      ed.view.focus();
    });
    const wire = anchorToStruct(anchorOfPositions(ed, ed.state.selection.from, ed.state.selection.to)!);
    // The comments arrive after the editor (the live path): a store change makes it recompute.
    act(() => {
      useWikiComments.getState().setPage('p1', [comment('th1', wire)]);
    });
    const set = wikiCommentsKey.getState(ed.state);
    expect(set?.find().map((d) => ({ from: d.from, to: d.to }))).toEqual([{ from: FROM, to: TO }]);
    // The bubble bar offers «Комментировать» on a selection (env.comments is wired).
    const add = document.querySelector('[data-testid="wiki-comment-add"]');
    expect(add).not.toBeNull();
    const mark = ed.view.dom.querySelector('.wiki-comment-mark');
    expect(mark).not.toBeNull();
    expect(mark?.getAttribute('data-thread-id')).toBe('th1');
    expect(useWikiComments.getState().ranges.th1).toEqual({ from: FROM, to: TO });
    // A click on the mark opens the thread.
    act(() => {
      ed.view.someProp('handleClick', (f) => f(ed.view, FROM, new MouseEvent('click', { bubbles: true })));
    });
    expect(useWikiComments.getState().active).toBe('th1');
    // The same thread resolved dims; an unparsable anchor (a version we do not know) behaves like
    // a deleted range: no mark, the list will say «фрагмент удалён».
    act(() => {
      useWikiComments.getState().setPage('p1', [
        comment('th1', wire, true),
        comment('th2', { v: '1', start: '!', end: '!' }),
      ]);
    });
    expect(ed.view.dom.querySelectorAll('.wiki-comment-mark').length).toBe(1);
    expect(ed.view.dom.querySelector('.wiki-comment-mark')?.hasAttribute('data-resolved')).toBe(true);
    expect(useWikiComments.getState().ranges.th2).toBeNull();
  });
});
