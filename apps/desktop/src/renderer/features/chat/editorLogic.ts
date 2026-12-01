/**
 * Pure logic of message formatting (docs/08 «Форматирование в поле» and «Расширенный редактор»):
 * the key map shared by every composer field and the expanded editor, and the formatting edits.
 * The formatting is the markup the messages render (lib/markdown, ADR-0172: **bold**, *italic*,
 * ++underline++, ~~strike~~, `> ` quote, `code`, ``` blocks, ||spoiler||, [text](url)).
 */
import { hasChildren, parseMarkdown, type MdNode } from '../../lib/markdown/parse';

export interface KeyLike {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean | undefined;
}

/** ⌘⇧E / Ctrl+Shift+E in the composer field: open the editor (by the physical key — any layout). */
export function isExpandHotkey(e: KeyLike): boolean {
  return (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === 'KeyE' && !e.isComposing;
}

export type FormatKind = 'bold' | 'italic' | 'underline' | 'strike' | 'quote' | 'code' | 'spoiler' | 'link' | 'clear';

/** The order of the formatting buttons (editor bar, selection bar, context menu). */
export const FORMAT_KINDS: readonly FormatKind[] = ['bold', 'italic', 'underline', 'strike', 'quote', 'code', 'spoiler', 'link', 'clear'];

/**
 * Hotkeys as Telegram has them, by the physical key (any layout); ⌘E stays a second key for
 * monospace (it was the editor's). A link has none: ⌘K is the global search.
 */
const KEYS: Record<string, FormatKind> = { KeyB: 'bold', KeyI: 'italic', KeyU: 'underline', KeyE: 'code' };
const SHIFT_KEYS: Record<string, FormatKind> = { KeyX: 'strike', Period: 'quote', KeyM: 'code', KeyP: 'spoiler', KeyN: 'clear' };

/** Hotkey labels for tooltips and the context menu (MOD prefix is added by the caller). */
export const FORMAT_SHORTCUTS: Partial<Record<FormatKind, string>> = {
  bold: 'B',
  italic: 'I',
  underline: 'U',
  strike: '⇧X',
  quote: '⇧.',
  code: '⇧M',
  spoiler: '⇧P',
  clear: '⇧N',
};

/** The formatting a key press asks for, or null. */
export function formatKey(e: KeyLike): FormatKind | null {
  if (e.isComposing || !(e.metaKey || e.ctrlKey) || e.altKey) return null;
  return (e.shiftKey ? SHIFT_KEYS[e.code] : KEYS[e.code]) ?? null;
}

export type EditorKey = { type: 'send' } | { type: 'format'; kind: FormatKind } | null;

/** Keys of the editor's field. Enter is a plain newline (the browser's), so only ⌘/Ctrl+Enter sends. */
export function editorKey(e: KeyLike): EditorKey {
  if (e.isComposing) return null;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && !e.altKey && e.key === 'Enter') return e.shiftKey ? null : { type: 'send' };
  const kind = formatKey(e);
  return kind ? { type: 'format', kind } : null;
}

/** Replace `text[from, to)` with `insert`, then select `[selStart, selEnd)` (absolute offsets of the new text). */
export interface Edit {
  from: number;
  to: number;
  insert: string;
  selStart: number;
  selEnd: number;
}

type Wrap = Exclude<FormatKind, 'link' | 'quote' | 'clear'>;
const MARK: Record<Wrap, string> = { bold: '**', italic: '*', underline: '++', strike: '~~', code: '`', spoiler: '||' };
/** Every wrapping marker, longest first (clear formatting takes them off around the selection). */
const ALL_MARKS = ['**', '__', '~~', '++', '||', '`', '*', '_'];

/** Is `m` at `at` a lone marker (a single `*` next to another `*` belongs to bold)? */
function loneAt(text: string, at: number, m: string): boolean {
  if (text.slice(at, at + m.length) !== m) return false;
  if (m.length > 1 || m === '`') return true;
  return text[at - 1] !== m && text[at + 1] !== m;
}

const QUOTED = /^>(?: |$)/;

/**
 * Quote: whole lines get `> ` (a second press takes it off). A selection inside a line is moved
 * to lines of its own, as Telegram splits the paragraph around a quote.
 */
function quoteEdit(text: string, a: number, b: number): Edit {
  const ls = text.lastIndexOf('\n', a - 1) + 1;
  const nl = text.indexOf('\n', b > a && text[b - 1] === '\n' ? b - 1 : b);
  const le = nl === -1 ? text.length : nl;
  const lines = text.slice(ls, le).split('\n');
  if (lines.every((l) => QUOTED.test(l))) {
    const insert = lines.map((l) => l.slice(l.startsWith('> ') ? 2 : 1)).join('\n');
    return { from: ls, to: le, insert, selStart: ls, selEnd: ls + insert.length };
  }
  const quote = (s: string): string =>
    s
      .split('\n')
      .map((l) => (l ? `> ${l}` : '>'))
      .join('\n');
  const head = text.slice(ls, a);
  const tail = text.slice(b, le);
  if (a === b || (!head.trim() && !tail.trim())) {
    const line = text.slice(ls, le);
    // An empty line: `> ` and the caret after it, ready to type the quote.
    const insert = line ? quote(line) : '> ';
    return { from: ls, to: le, insert, selStart: a === b ? a + 2 : ls, selEnd: a === b ? a + 2 : ls + insert.length };
  }
  // Inside a line: the text around goes to lines of its own (spaces at the cut are dropped).
  const from = ls + head.trimEnd().length;
  const to = b + (tail.length - tail.trimStart().length);
  const body = quote(text.slice(a, b));
  const pre = head.trim() ? '\n' : '';
  const insert = `${pre}${body}${tail.trim() ? '\n' : ''}`;
  return { from, to, insert, selStart: from + pre.length, selEnd: from + pre.length + body.length };
}

/** The text of parsed markup without any of it (a link keeps its text, a quote its lines). */
function plainOf(nodes: MdNode[]): string {
  let out = '';
  for (const n of nodes) {
    if (n.t === 'text' || n.t === 'code' || n.t === 'codeblock') out += n.v;
    else if (n.t === 'br') out += '\n';
    else if (n.t === 'mention') out += `@${n.v}`;
    else if (hasChildren(n)) out += (n.t === 'quote' && out && !out.endsWith('\n') ? '\n' : '') + plainOf(n.c) + (n.t === 'quote' ? '\n' : '');
  }
  return out;
}

/** The parser's escapes (wiki-doc inline.ts) and the private-use range that stands in for them. */
const ESCAPED = /\\[\\`*_~[\]()@|+>]/g;
const ESC_BASE = 0xe000;

/** Clear formatting: markers around the selection come off, and every piece of markup inside it. */
function clearEdit(text: string, a: number, b: number): Edit {
  for (let grew = true; grew; ) {
    grew = false;
    for (const m of ALL_MARKS) {
      if (a >= m.length && text.slice(a - m.length, a) === m && text.slice(b, b + m.length) === m) {
        a -= m.length;
        b += m.length;
        grew = true;
        break;
      }
    }
  }
  // Quote prefixes of the selected lines too (a selection inside a quote line starts after them).
  const ls = text.lastIndexOf('\n', a - 1) + 1;
  if (QUOTED.test(text.slice(ls))) a = ls;
  const sel = text.slice(a, b);
  // Escapes stay escapes (`\*` must not come out as a bare `*` that reads as markup): each one is
  // a private-use stand-in while parsing — a non-word character, as the escaped one is.
  const kept: string[] = [];
  const masked = sel.replace(ESCAPED, (m) => String.fromCharCode(ESC_BASE + kept.push(m) - 1));
  const insert = plainOf(parseMarkdown(masked))
    .replace(/\n$/, sel.endsWith('\n') ? '\n' : '')
    .replace(/[\ue000-\uf8ff]/g, (c) => kept[c.charCodeAt(0) - ESC_BASE] ?? c);
  return { from: a, to: b, insert, selStart: a, selEnd: a + insert.length };
}

/**
 * The edit that formats the selection `[start, end)`; a second press on the same format takes the
 * markers off. Spaces at the edges of the selection stay outside (the parser wants a non-space next
 * to the marker). Without a selection the markers go in as a pair with the caret between.
 */
export function formatSelection(text: string, start: number, end: number, kind: FormatKind): Edit {
  let a = Math.min(start, end);
  let b = Math.max(start, end);
  while (a < b && /\s/.test(text[a] ?? '')) a++;
  while (b > a && /\s/.test(text[b - 1] ?? '')) b--;
  const sel = text.slice(a, b);

  if (kind === 'quote') return quoteEdit(text, a, b);
  if (kind === 'clear') return clearEdit(text, a, b);
  if (kind === 'link') {
    if (/^https?:\/\/\S+$/.test(sel)) return { from: a, to: b, insert: `[](${sel})`, selStart: a + 1, selEnd: a + 1 };
    const insert = `[${sel}](https://)`;
    // No text yet: the caret goes between the brackets; otherwise the placeholder address is selected.
    return sel ? { from: a, to: b, insert, selStart: a + sel.length + 3, selEnd: a + insert.length - 1 } : { from: a, to: b, insert, selStart: a + 1, selEnd: a + 1 };
  }

  const m = MARK[kind];
  if (kind === 'code' && sel.includes('\n')) {
    // A multi-line selection is a code block, not an inline span.
    if (/^```[^\n]*\n[\s\S]*\n```$/.test(sel)) {
      const inner = sel.replace(/^```[^\n]*\n/, '').replace(/\n```$/, '');
      return { from: a, to: b, insert: inner, selStart: a, selEnd: a + inner.length };
    }
    const insert = `\`\`\`\n${sel}\n\`\`\``;
    return { from: a, to: b, insert, selStart: a + 4, selEnd: a + 4 + sel.length };
  }
  // Markers just outside the selection: take them off.
  if (a >= m.length && loneAt(text, a - m.length, m) && loneAt(text, b, m)) {
    return { from: a - m.length, to: b + m.length, insert: sel, selStart: a - m.length, selEnd: a - m.length + sel.length };
  }
  // Markers inside the selection (the whole span selected with them).
  if (sel.length > 2 * m.length && loneAt(sel, 0, m) && loneAt(sel, sel.length - m.length, m)) {
    const inner = sel.slice(m.length, sel.length - m.length);
    return { from: a, to: b, insert: inner, selStart: a, selEnd: a + inner.length };
  }
  return { from: a, to: b, insert: m + sel + m, selStart: a + m.length, selEnd: a + m.length + sel.length };
}

/** Applies an edit to a string (the unit-test oracle and the fallback when `execCommand` is gone). */
export function applyEdit(text: string, e: Edit): { text: string; selStart: number; selEnd: number } {
  return { text: text.slice(0, e.from) + e.insert + text.slice(e.to), selStart: e.selStart, selEnd: e.selEnd };
}
