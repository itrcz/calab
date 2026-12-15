/**
 * A selection inside a rendered message back to its markdown-lite (CBF-312 stage 2, ADR-0195):
 * «Создать задачу из фрагмента» takes exactly the selected text with its formatting. The message
 * renderer (lib/markdown/Markdown.tsx) draws a known set of elements, so the selected part of
 * that DOM is written back as markup: bold, italic, strike, underline, spoiler, inline code, code
 * blocks, quotes, links, mentions (`@<id>` from `data-mention`), line breaks. A style or code cut
 * by the selection wraps only the selected part; an atomic element cut in the middle (a mention,
 * a bare link) gives the selected characters as plain text — never more than was selected.
 * Pure (reads the DOM it is given, no globals); unit-tested in selectionMarkdown.test.ts.
 */

const STYLE: Record<string, string> = { STRONG: '**', B: '**', EM: '*', I: '*', S: '~~', DEL: '~~', U: '++' };

interface Part {
  /** The markdown of the selected part. */
  md: string;
  /** Its plain text (what the reader saw selected): tells a whole element from a cut one. */
  text: string;
}

/** The selected part of a text node (whole when it lies inside the range). */
function clipText(node: Text, range: Range): string {
  const v = node.data;
  const from = node === range.startContainer ? range.startOffset : 0;
  const to = node === range.endContainer ? range.endOffset : v.length;
  return v.slice(from, to);
}

const isHttp = (href: string | null): href is string => !!href && /^https?:\/\//i.test(href);

/** Every non-empty line prefixed with `> ` (an empty one with `>`): a quote block of markdown-lite. */
const quoteLines = (md: string): string =>
  md
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n');

/** Wraps `md` in `mark` keeping the edge spaces outside (`** a**` would not parse as bold). */
function wrap(mark: string, md: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(md);
  if (!m?.[2]) return md;
  return `${m[1] ?? ''}${mark}${m[2]}${mark}${m[3] ?? ''}`;
}

function walk(node: Node, range: Range): Part {
  if (!range.intersectsNode(node)) return { md: '', text: '' };
  if (node.nodeType === 3) {
    const v = clipText(node as Text, range);
    return { md: v, text: v };
  }
  if (node.nodeType !== 1) return { md: '', text: '' };
  const el = node as Element;
  if (el.getAttribute('aria-hidden') === 'true' && !el.closest('.md-spoiler')) return { md: '', text: '' };
  if (el.tagName === 'BUTTON' && !el.querySelector('[data-mention]')) return { md: '', text: '' };
  if (el.tagName === 'BR') return { md: '\n', text: '\n' };
  // A code block: only its code (the header with the language and the copy button is chrome).
  if (el.getAttribute('data-testid') === 'code-block') {
    const code = el.querySelector('pre');
    const inner = code ? children(code, range) : { md: '', text: '' };
    if (!inner.text) return inner;
    const fence = inner.text.includes('```') ? '````' : '```';
    return { md: `${fence}\n${inner.text.replace(/\n$/, '')}\n${fence}`, text: inner.text };
  }
  const inner = children(el, range);
  if (!inner.text) return inner;
  const whole = inner.text === el.textContent;
  const mention = el.getAttribute('data-mention');
  if (mention) return { md: whole ? `@${mention}` : inner.text, text: inner.text };
  if (el.tagName === 'CODE' && !el.closest('pre')) {
    const tick = inner.text.includes('`') ? '``' : '`';
    const pad = tick.length > 1 ? ' ' : '';
    return { md: `${tick}${pad}${inner.text}${pad}${tick}`, text: inner.text };
  }
  if (el.tagName === 'A') {
    const href = el.getAttribute('href');
    // A task key (CBF-311) is plain text in the source; a non-web href is not a markdown link.
    if (el.hasAttribute('data-task-key') || !isHttp(href)) return inner;
    // A bare address: the whole one is itself; a cut one is only its selected characters.
    if (el.textContent === href) return { md: whole ? href : inner.text, text: inner.text };
    return { md: `[${inner.md.replace(/\n/g, ' ')}](${href})`, text: inner.text };
  }
  if (el.tagName === 'BLOCKQUOTE') return { md: `\n${quoteLines(inner.md.replace(/^\n+|\n+$/g, ''))}\n`, text: inner.text };
  if (el.classList.contains('md-spoiler') || el.getAttribute('data-testid') === 'md-spoiler-shown') return { md: wrap('||', inner.md), text: inner.text };
  const mark = STYLE[el.tagName];
  return mark ? { md: wrap(mark, inner.md), text: inner.text } : inner;
}

function children(el: Element, range: Range): Part {
  let md = '';
  let text = '';
  for (const c of Array.from(el.childNodes)) {
    const p = walk(c, range);
    md += p.md;
    text += p.text;
  }
  return { md, text };
}

/**
 * The markdown of the part of `range` inside `root` (the rendered text of one message), or null
 * when the range is not wholly inside it or nothing visible is selected. `source`: the message's
 * own text, returned as is when the whole text is selected (escapes and the author's markers kept).
 */
export function rangeToMarkdown(root: Element, range: Range, source?: string): string | null {
  if (range.collapsed || !root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const p = children(root, range);
  if (!p.text.trim()) return null;
  if (source !== undefined) {
    // The whole text as the reader sees it (hidden chrome such as the time spacer left out).
    const all = root.ownerDocument.createRange();
    all.selectNodeContents(root);
    if (p.text.trim() === children(root, all).text.trim()) return source;
  }
  // Block edges (a quote, a code block) leave line breaks of their own: no blank runs, no edges.
  const md = p.md.replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
  return listMarkerBefore(root, range) + md;
}

/** A list line's marker (`- `, `* `, `1. `) — at most this long; markdown-lite lists are plain text. */
const LIST_MARKER = /^\s*(?:[-*•]|\d{1,9}[.)])\s+$/;

/**
 * The marker of the list line the selection starts in, when it starts right at the line's content
 * (only the marker before it on that line): the first selected line keeps its bullet like the
 * next ones. Started mid-line: '' (exactly what was selected). Quote lines carry their `>` already.
 */
function listMarkerBefore(root: Element, range: Range): string {
  const start = range.startContainer;
  const el = start.nodeType === 1 ? (start as Element) : start.parentElement;
  if (el?.closest('blockquote, pre, code')) return '';
  const before = root.ownerDocument.createRange();
  before.setStart(root, 0);
  before.setEnd(range.startContainer, range.startOffset);
  if (before.collapsed) return '';
  const text = children(root, before).text;
  const line = text.slice(text.lastIndexOf('\n') + 1);
  return LIST_MARKER.test(line) ? `${line.trim()} ` : '';
}

/** Two ranges cover the same text (the selection did not change between two moments). */
export function sameRange(a: Range, b: Range): boolean {
  try {
    return a.compareBoundaryPoints(Range.START_TO_START, b) === 0 && a.compareBoundaryPoints(Range.END_TO_END, b) === 0;
  } catch {
    // Different documents / a node gone from the tree.
    return false;
  }
}
