/**
 * The comment marks of the wiki editor (CBF-302, ADR-0189): every live thread's anchor resolved
 * against the current document becomes an inline decoration — an accent underline that is not a
 * mark, the document is never touched. A click on a mark opens the thread (the caret still lands
 * where it was clicked: commenting and editing the same phrase must not fight). Resolved threads
 * keep a dimmed mark; a thread whose range is gone («фрагмент удалён») has none.
 *
 * The plugin recomputes on every document change and every change of the comments store, and
 * writes what it resolved back to the store (`ranges`) — the only place that can — without ever
 * looping (the store keeps an identical map as is). It runs in read mode too (the public page,
 * the phone's view): the marks stay clickable there.
 */
import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { JsonObject } from '@bufbuild/protobuf';
import type { Node as PMNode } from '@tiptap/pm/model';
import { anchorFromStruct, resolveAnchorIn, type AnchorBinding, bindingOfState } from '../../../lib/wiki/commentAnchor';
import { useWikiComments } from '../../../stores/wikiComments';

export const wikiCommentsKey = new PluginKey<DecorationSet>('wikiCommentsMarks');

/** One thread to decorate: what the store holds, whatever page kind it came from. */
export interface CommentMarkSource {
  anchors: () => Array<{ id: string; anchor: JsonObject | undefined; resolved: boolean }>;
  /** A click on the mark of thread id (the popover / sheet opens). */
  open: (id: string) => void;
  /** Starts a new thread on the current selection (the bubble bar's button, ⌘⌥M, the phone toolbar). */
  draft: () => void;
}

export function wikiCommentsMarks(src: CommentMarkSource): Extension {
  return Extension.create({
    name: 'wikiCommentsMarks',
    addProseMirrorPlugins() {
      const editor = this.editor as Editor;
      const compute = (state: EditorState, binding: AnchorBinding | null): DecorationSet => {
        const active = useWikiComments.getState().active;
        const next: Record<string, { from: number; to: number } | null> = {};
        const decos: Decoration[] = [];
        if (binding) {
          for (const t of src.anchors()) {
            const a = t.anchor ? anchorFromStruct(t.anchor) : null;
            // An anchor we cannot parse (an unknown version, damaged bytes) behaves like a deleted range.
            const range = a ? resolveAnchorIn(binding, state.doc as PMNode, a) : null;
            next[t.id] = range;
            if (!range) continue;
            decos.push(
              Decoration.inline(range.from, range.to, {
                class: 'wiki-comment-mark',
                'data-thread-id': t.id,
                ...(t.resolved ? { 'data-resolved': '' } : {}),
                ...(active === t.id ? { 'data-active': '' } : {}),
              }, { threadId: t.id }),
            );
          }
        }
        // What other documents (another open page, a public page) resolved stays.
        for (const [k, v] of Object.entries(useWikiComments.getState().ranges)) if (!(k in next)) next[k] = v;
        useWikiComments.getState().setRanges(next);
        return DecorationSet.create(state.doc, decos);
      };
      const plugin = new Plugin<DecorationSet>({
        key: wikiCommentsKey,
        state: {
          init: (_config, state) => compute(state, bindingOfState(state)),
          apply: (tr, old, _oldState, newState) => {
            if (tr.docChanged || tr.getMeta(wikiCommentsKey)) return compute(newState, bindingOfState(newState));
            return old.map(tr.mapping, tr.doc);
          },
        },
        props: {
          // What the view draws: without this the set is just state.
          decorations: (state: EditorState) => wikiCommentsKey.getState(state),
          handleClick(view, pos) {
            const at = wikiCommentsKey.getState(view.state)?.find(pos, pos) ?? [];
            for (const d of at) if (typeof d.spec.threadId === 'string') src.open(d.spec.threadId);
            return false; // the caret lands where it was clicked: editing a marked phrase stays possible
          },
          // A tap on the phone: ProseMirror drops mouse events within 500 ms of a touch, so the
          // handleClick above never runs there — the DOM click on the mark's own element does
          // (read mode included; opening twice is harmless, it is the same thread).
          handleDOMEvents: {
            click: (_view, event) => {
              const t = event.target;
              if (!(t instanceof Element)) return false;
              const mark = t.closest('.wiki-comment-mark');
              const id = mark?.getAttribute('data-thread-id');
              if (id) src.open(id);
              return false;
            },
          },
        },
        view: () => {
          const unsubscribe = useWikiComments.subscribe(() => {
            if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(wikiCommentsKey, true));
          });
          return { destroy: unsubscribe };
        },
      });
      return [plugin];
    },
  });
}
