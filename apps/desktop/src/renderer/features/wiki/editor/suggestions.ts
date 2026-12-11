/**
 * The suggestion popovers: `/` blocks, `@` people and `[[` pages. Tiptap's suggestion plugin tracks the
 * query; its render hooks only write the shared MenuStore (no DOM here), <SuggestionMenu> draws it.
 */
import { Extension, type Editor, type Range } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import { Suggestion, type SuggestionOptions, type SuggestionProps } from '@tiptap/suggestion';
import type { MentionCandidate } from '../../../lib/mentions';
import { filterBlocks, type BlockDef } from './blocks';
import type { EditorEnv } from './env';
import { rectOf } from './menuStore';
import type { PageCandidate } from './types';

function renderInto<T>(env: EditorEnv, kind: 'slash' | 'mention' | 'page'): SuggestionOptions<T, T>['render'] {
  return () => {
    let index = 0;
    const show = (p: SuggestionProps<T, T>): void => {
      const prev = env.menu.get();
      // Keep the highlighted row while the list stays the same length (typing narrows it).
      index = prev?.kind === kind && prev.items.length === p.items.length ? prev.index : 0;
      env.menu.set({ kind, items: p.items, index, rect: rectOf(p.clientRect), pick: (item) => p.command(item as T) });
    };
    return {
      onStart: show,
      onUpdate: show,
      onExit: () => env.menu.set(null),
      onKeyDown: ({ event }) => env.menu.key(event),
    };
  };
}

/** The `@` popover offers people and, in a task description, wiki pages as a «Документы» section below them. */
export type MentionItem = MentionCandidate | { kind: 'page'; page: PageCandidate };

export const isPageItem = (x: unknown): x is { kind: 'page'; page: PageCandidate } => typeof x === 'object' && x !== null && (x as { kind?: string }).kind === 'page';

export function mentionSuggestion(env: EditorEnv): Omit<SuggestionOptions<MentionItem, MentionItem>, 'editor'> {
  const docs = (): boolean => env.mentionDocs && !!env.pages;
  return {
    char: '@',
    pluginKey: new PluginKey('wikiMention'),
    allow: ({ editor }) => !editor.isActive('codeBlock') && (!!env.mentions || docs()),
    items: ({ query }) => [
      ...(env.mentions?.search(query) ?? []),
      ...(docs() ? env.pages?.search(query).map((page) => ({ kind: 'page' as const, page })) ?? [] : []),
    ],
    command: ({ editor, range, props }) => {
      const insert = isPageItem(props)
        ? [{ type: 'wikiPageLink', attrs: { pageId: props.page.id } }, { type: 'text', text: ' ' }]
        : [{ type: 'mention', attrs: { id: props.id, label: props.name } }, { type: 'text', text: ' ' }];
      editor
        .chain()
        .focus()
        .insertContentAt(range, insert)
        .run();
    },
    render: docs() ? remotePages(env, renderInto<MentionItem>(env, 'mention'), 'mention') : renderInto<MentionItem>(env, 'mention'),
  };
}

/** The blocks the `/` menu offers for a query: the env's set, an image only with an upload, page links only with pages. */
export function offeredBlocks(env: EditorEnv, query: string, editable: boolean): BlockDef[] {
  return filterBlocks(query).filter(
    (b) =>
      (!env.blocks || env.blocks.has(b.id)) &&
      (b.id !== 'image' || (!!env.upload && editable)) &&
      (b.id !== 'audio' || (!!env.uploadAudio && editable)) &&
      (b.id !== 'pageLink' || !!env.pages),
  );
}

function runBlock(editor: Editor, range: Range, b: BlockDef): void {
  b.run(editor.chain().focus().deleteRange(range)).run();
}

/** `/` at the start of a word opens the block menu (not inside code). */
export function slashCommands(env: EditorEnv) {
  return Extension.create({
    name: 'wikiSlash',
    addProseMirrorPlugins() {
      return [
        Suggestion<BlockDef, BlockDef>({
          editor: this.editor,
          char: '/',
          pluginKey: new PluginKey('wikiSlash'),
          allowSpaces: false,
          allow: ({ editor }) => editor.isEditable && !editor.isActive('codeBlock'),
          items: ({ query, editor }) => offeredBlocks(env, query, editor.isEditable),
          command: ({ editor, range, props }) => runBlock(editor, range, props),
          render: renderInto<BlockDef>(env, 'slash'),
        }),
      ];
    },
  });
}

/** How long a picker waits after a keystroke before asking the server. */
const REMOTE_DELAY_MS = 200;
const PAGE_ROWS = 10;
/** The `@` popover's «Документы» section stays this short (the `[[` picker is the deep search). */
const DOC_ROWS = 7;

/**
 * Wraps a render with the server search (`type=wiki`): after a pause in typing, the hits join the
 * still-open list of `kind` — deduplicated, as whole rows (`page`) or below the people
 * (`mention`, capped at DOC_ROWS). The local list keeps working while the request flies and when
 * it fails.
 */
function remotePages<T>(env: EditorEnv, base: SuggestionOptions<T, T>['render'], kind: 'page' | 'mention'): SuggestionOptions<T, T>['render'] {
  return () => {
    const r = base?.() ?? {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ctl: AbortController | null = null;
    let query = '';
    /** The server's hits for `query` (kept so a re-render of the local list keeps them). */
    let found: PageCandidate[] = [];
    const stop = (): void => {
      clearTimeout(timer);
      ctl?.abort();
      ctl = null;
    };
    const merge = (): void => {
      const st = env.menu.get();
      if (st?.kind !== kind || !found.length) return;
      if (kind === 'page') {
        const have = st.items as PageCandidate[];
        const ids = new Set(have.map((p) => p.id));
        const extra = found.filter((p) => !ids.has(p.id));
        if (extra.length) env.menu.set({ ...st, items: [...have, ...extra].slice(0, PAGE_ROWS) });
        return;
      }
      const have = st.items as MentionItem[];
      const ids = new Set(have.filter(isPageItem).map((x) => x.page.id));
      const extra = found
        .filter((p) => !ids.has(p.id))
        .slice(0, Math.max(0, DOC_ROWS - ids.size))
        .map((page) => ({ kind: 'page' as const, page }));
      if (extra.length) env.menu.set({ ...st, items: [...have, ...extra] });
    };
    // The server's hits for this query join the list (deduplicated) while it is still open on it.
    const remote = (q: string): void => {
      stop();
      query = q;
      found = [];
      const src = env.pages;
      if (!src || !q.trim()) return;
      timer = setTimeout(() => {
        const c = new AbortController();
        ctl = c;
        src.remote(q, c.signal).then(
          (hits) => {
            if (c.signal.aborted || query !== q) return;
            found = hits;
            merge();
          },
          () => undefined,
        );
      }, REMOTE_DELAY_MS);
    };
    return {
      ...r,
      onStart: (p: SuggestionProps<T, T>) => {
        r.onStart?.(p);
        remote(p.query);
      },
      onUpdate: (p: SuggestionProps<T, T>) => {
        r.onUpdate?.(p);
        if (p.query !== query) remote(p.query);
        else merge();
      },
      onExit: (p: SuggestionProps<T, T>) => {
        stop();
        r.onExit?.(p);
      },
    };
  };
}

/**
 * `[[` opens the page picker (owner 14.10): loaded pages at once, the server search (`type=wiki`)
 * merged in after a pause in typing; the pick replaces `[[query` with a page link.
 */
export function pageLinks(env: EditorEnv) {
  return Extension.create({
    name: 'wikiPageLinks',
    addProseMirrorPlugins() {
      return [
        Suggestion<PageCandidate, PageCandidate>({
          editor: this.editor,
          char: '[[',
          pluginKey: new PluginKey('wikiPageLinks'),
          allowSpaces: true,
          allowedPrefixes: null,
          allow: ({ editor }) => editor.isEditable && !editor.isActive('codeBlock') && !!env.pages,
          items: ({ query }) => env.pages?.search(query).slice(0, PAGE_ROWS) ?? [],
          command: ({ editor, range, props }) => {
            editor
              .chain()
              .focus()
              .insertContentAt(range, [
                { type: 'wikiPageLink', attrs: { pageId: props.id } },
                { type: 'text', text: ' ' },
              ])
              .run();
          },
          render: remotePages(env, renderInto<PageCandidate>(env, 'page'), 'page'),
        }),
      ];
    },
  });
}
