import type { WikiTemplate } from '@calaba/protocol';
import { create } from 'zustand';

/**
 * The workspace's document templates (CBF-304, `GET …/wiki/templates`): a small list (≤ 50) read
 * when creation offers them — the wiki's «+», the project's «Создать документ» — and refreshed by
 * the next open after a change (our own toggles patch it at once through toggle). Pages themselves
 * live in stores/wiki; this holds only what the pickers show.
 */
export type TemplateLoadState = 'loading' | 'ready' | 'error';

interface WikiTemplatesState {
  templates: Readonly<Record<string, readonly WikiTemplate[]>>;
  load: Readonly<Record<string, TemplateLoadState>>;
  setList: (ws: string, list: readonly WikiTemplate[]) => void;
  setLoad: (ws: string, v: TemplateLoadState) => void;
  /** A page became a template (or stopped being one): the list follows without a refetch. */
  toggle: (ws: string, t: WikiTemplate, on: boolean) => void;
  dropWorkspace: (wsId: string) => void;
}

export const useWikiTemplates = create<WikiTemplatesState>()((set) => ({
  templates: {},
  load: {},
  setList: (ws, list) =>
    set((s) => (s.load[ws] === 'ready' && sameList(s.templates[ws], list) ? s : { templates: { ...s.templates, [ws]: list }, load: { ...s.load, [ws]: 'ready' } })),
  setLoad: (ws, v) => set((s) => (s.load[ws] === v ? s : { load: { ...s.load, [ws]: v } })),
  toggle: (ws, t, on) =>
    set((s) => {
      const cur = s.templates[ws] ?? [];
      const next = on ? (cur.some((x) => x.id === t.id) ? cur : [t, ...cur]) : cur.filter((x) => x.id !== t.id);
      return sameList(cur, next) ? s : { templates: { ...s.templates, [ws]: next } };
    }),
  dropWorkspace: (wsId) =>
    set((s) => {
      if (!(wsId in s.templates) && !(wsId in s.load)) return s;
      const templates = { ...s.templates };
      const load = { ...s.load };
      delete templates[wsId];
      delete load[wsId];
      return { templates, load };
    }),
}));

function sameList(a: readonly WikiTemplate[] | undefined, b: readonly WikiTemplate[] | undefined): boolean {
  return !!a && !!b && a.length === b.length && a.every((x, i) => x.id === b[i]?.id);
}
