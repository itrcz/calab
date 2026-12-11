// @vitest-environment jsdom
/**
 * The comment anchor (CBF-302, ADR-0189): a selection becomes a pair of Yjs RelativePositions
 * (base64 in a small jsonb object on the wire) and resolves against the document the editor
 * holds — the same range while the text stands, shifted when text is typed before it, gone when
 * the range's text is deleted. No hard ProseMirror offsets anywhere: that is the point.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import WikiEditor from '../../features/wiki/editor/WikiEditor';
import { fromMarkdown } from './markdown';
import { anchorFromStruct, anchorOfPositions, anchorToStruct, resolveAnchor } from './commentAnchor';

vi.mock('../../platform', () => ({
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
});

/** An editor over a Y.Doc seeded with the markdown, like a wiki page. */
function mount(md: string): Editor {
  const doc = new Y.Doc();
  const json = fromMarkdown(md);
  // The same seeding the mock server uses: y-prosemirror's shape, elements by node name.
  const fill = (parent: Y.XmlFragment | Y.XmlElement, nodes: readonly unknown[]): void => {
    for (const n of nodes) {
      const node = n as { type: string; text?: string; attrs?: Record<string, unknown>; content?: unknown[] };
      if (node.type === 'text') {
        const t = new Y.XmlText();
        parent.push([t]);
        t.insert(0, node.text ?? '', {});
        continue;
      }
      const el = new Y.XmlElement(node.type);
      parent.push([el]);
      fill(el, node.content ?? []);
    }
  };
  fill(doc.getXmlFragment('default'), json.content ?? []);
  host = document.createElement('div');
  document.body.append(host);
  let editor: Editor | null = null;
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(WikiEditor, {
        doc,
        editable: true,
        me: { id: 'u1', name: 'A' },
        onReady: (a) => {
          editor = a?.editor ?? null;
        },
      }),
    );
  });
  if (!editor) throw new Error('editor not ready');
  return editor;
}

/** Selects [from, to) in the editor (the user's selection at the moment of commenting). */
function select(editor: Editor, from: number, to: number): void {
  act(() => {
    const sel = TextSelection.create(editor.state.doc, from, to);
    editor.view.dispatch(editor.state.tr.setSelection(sel));
  });
}

const MD = 'First paragraph with words\n\nSecond paragraph here\n';

describe('commentAnchor', () => {
  it('round-trips the wire form; garbage parses to nothing', () => {
    const a = anchorOfPositionsOf();
    const wire = anchorToStruct(a);
    expect(wire).toEqual({ v: '1', start: expect.any(String), end: expect.any(String) });
    const back = anchorFromStruct(wire);
    expect(back).not.toBeNull();
    expect(Array.from(back!.start)).toEqual(Array.from(a.start));
    expect(anchorFromStruct({ v: '2', start: '!' })).toBeNull();
    expect(anchorFromStruct(undefined)).toBeNull();
  });

  it('resolves to the same range while the text stands, shifts on edits before it', () => {
    const editor = mount(MD);
    // "paragraph with" inside the first paragraph (positions of the rendered doc).
    const from = 'First '.length + 1; // inside the paragraph text
    const to = from + 'paragraph'.length;
    select(editor, from, to);
    const a = anchorOfPositionsOf(editor);
    let range = resolveAnchor(editor, anchorFromStruct(anchorToStruct(a))!);
    expect(range).toEqual({ from, to });
    // Typing before the range shifts it, not breaks it.
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('New text ', 1));
    });
    range = resolveAnchor(editor, anchorFromStruct(anchorToStruct(a))!);
    expect(range).toEqual({ from: from + 'New text '.length, to: to + 'New text '.length });
  });

  it('is gone when the range’s text is deleted', () => {
    const editor = mount(MD);
    const from = 'First '.length + 1;
    const to = from + 'paragraph'.length;
    select(editor, from, to);
    const wire = anchorToStruct(anchorOfPositionsOf(editor));
    act(() => {
      editor.view.dispatch(editor.state.tr.delete(from, to));
    });
    expect(resolveAnchor(editor, anchorFromStruct(wire)!)).toBeNull();
  });

  it('makes no anchor without a Y.Doc (a task description editor)', () => {
    host = document.createElement('div');
    document.body.append(host);
    let editor: Editor | null = null;
    root = createRoot(host);
    act(() => {
      root?.render(
        createElement(WikiEditor, {
          doc: null,
          content: fromMarkdown(MD),
          editable: true,
          me: { id: 'u1', name: 'A' },
          onReady: (a) => {
            editor = a?.editor ?? null;
          },
        }),
      );
    });
    const ed = editor as Editor | null;
    if (!ed) throw new Error('editor not ready');
    select(ed, 7, 16);
    expect(anchorOfPositions(ed, 7, 16)).toBeNull();
  });
});

/** anchorOfPositions over the current selection, or of fixed bytes for the wire test. */
function anchorOfPositionsOf(editor?: Editor) {
  if (editor) {
    const sel = editor.state.selection;
    return anchorOfPositions(editor, sel.from, sel.to)!;
  }
  return { start: new Uint8Array([1, 2, 3]), end: new Uint8Array([4, 5]) };
}
