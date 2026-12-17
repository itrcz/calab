/**
 * «Копировать текст» of a message (CBF-324): the clipboard gets the message as other apps read it —
 * rich text (text/html: bold, italic, links, quotes, code, tables) for Notes, mail and documents,
 * and plain text without markup characters for everything else; a spoiler stays masked (docs/08:
 * never shown outside its message). The markdown source rides along in
 * the HTML (`data-calab-md`) and in memory, so a paste back into a Calab field keeps the formatting.
 */
import { parseMarkdown, SPOILER_MASK, type MdNode } from './parse';
import { splitTables } from './table';

/** How a mention reads in the copy (`v`: user id, '&' + role id, 'everyone', 'here'). */
export type MentionText = (v: string) => string;

/** The attribute of the copied HTML that holds the markdown source. */
export const MD_ATTR = 'data-calab-md';

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c] ?? c);

function inlineHtml(nodes: MdNode[], mention: MentionText): string {
  let out = '';
  // The line break the parser keeps after a code block is the block's own end: no empty line after it.
  let afterBlock = false;
  for (const n of nodes) {
    const skip = afterBlock && n.t === 'br';
    afterBlock = n.t === 'codeblock' || n.t === 'quote';
    if (skip) continue;
    switch (n.t) {
      case 'text':
        out += esc(n.v);
        break;
      case 'br':
        out += '<br>';
        break;
      case 'code':
        out += `<code>${esc(n.v)}</code>`;
        break;
      case 'codeblock':
        out += `<pre><code>${esc(n.v)}</code></pre>`;
        break;
      case 'b':
        out += `<b>${inlineHtml(n.c, mention)}</b>`;
        break;
      case 'i':
        out += `<i>${inlineHtml(n.c, mention)}</i>`;
        break;
      case 's':
        out += `<s>${inlineHtml(n.c, mention)}</s>`;
        break;
      case 'u':
        out += `<u>${inlineHtml(n.c, mention)}</u>`;
        break;
      // Outside its message a spoiler never shows its content (docs/08): the copy holds the mask.
      case 'spoiler':
        out += SPOILER_MASK;
        break;
      case 'quote':
        out += `<blockquote>${inlineHtml(n.c, mention)}</blockquote>`;
        break;
      case 'link':
        out += `<a href="${esc(n.href)}">${inlineHtml(n.c, mention)}</a>`;
        break;
      case 'mention':
        out += esc(mention(n.v));
        break;
    }
  }
  return out;
}

const childText = (nodes: MdNode[], mention: MentionText): string => inlinePlain(nodes, mention);

/** Ensures `s` ends with a line break (a block starts on a line of its own). */
const lineEnd = (s: string): string => (!s || s.endsWith('\n') ? s : `${s}\n`);

function inlinePlain(nodes: MdNode[], mention: MentionText): string {
  let out = '';
  // A block (code, quote) ends its line: the next text starts on a new one, a break right after it is that end.
  let afterBlock = false;
  for (const n of nodes) {
    if (afterBlock) {
      afterBlock = false;
      out = lineEnd(out);
      if (n.t === 'br') continue;
    }
    switch (n.t) {
      case 'text':
      case 'code':
        out += n.v;
        break;
      case 'br':
        out += '\n';
        break;
      case 'codeblock':
      case 'quote': {
        const body = n.t === 'codeblock' ? n.v : childText(n.c, mention);
        out = `${lineEnd(out)}${body}`;
        afterBlock = true;
        break;
      }
      case 'link': {
        const text = childText(n.c, mention);
        // The address stays readable when the link has a text of its own: «Google (https://…)».
        out += text && text !== n.href ? `${text} (${n.href})` : n.href;
        break;
      }
      case 'mention':
        out += mention(n.v);
        break;
      case 'spoiler':
        out += SPOILER_MASK;
        break;
      default:
        out += childText(n.c, mention);
    }
  }
  return out;
}

/** A block may end with the break the parser keeps before the next line: one is enough. */
const trimEnd = (s: string): string => s.replace(/\n+$/, '');

/** The message as rich text: HTML of its formatting, the markdown source in `data-calab-md`. */
export function markdownToHtml(md: string, mention: MentionText): string {
  const body = splitTables(md)
    .map((p) =>
      p.kind === 'table'
        ? `<table>${p.rows
            .map((r, i) => `<tr>${r.map((c) => (i === 0 ? `<th>${inlineHtml(parseMarkdown(c), mention)}</th>` : `<td>${inlineHtml(parseMarkdown(c), mention)}</td>`)).join('')}</tr>`)
            .join('')}</table>`
        : inlineHtml(parseMarkdown(p.v), mention),
    )
    .join('');
  return `<div ${MD_ATTR}="${esc(md)}">${body}</div>`;
}

/** The message as plain text: no markup characters, links with their address, tables as tab-separated rows. */
export function markdownToPlain(md: string, mention: MentionText): string {
  return splitTables(md)
    .map((p) => (p.kind === 'table' ? p.rows.map((r) => r.map((c) => inlinePlain(parseMarkdown(c), mention)).join('\t')).join('\n') : trimEnd(inlinePlain(parseMarkdown(p.v), mention))))
    .join('\n');
}

/** The last copy (a WebKit clipboard may drop the attribute; plain text matching it pastes as its source). */
let last: { plain: string; md: string } | null = null;

/** Puts a message (or a fragment of it) on the clipboard as rich and plain text. */
export async function copyMarkdown(md: string, mention: MentionText): Promise<void> {
  const plain = markdownToPlain(md, mention);
  last = { plain, md };
  if (typeof ClipboardItem !== 'undefined') {
    try {
      const html = markdownToHtml(md, mention);
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([plain], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        }),
      ]);
      return;
    } catch {
      // No rich clipboard here (permissions, an old WebView): plain text still goes.
    }
  }
  await navigator.clipboard.writeText(plain);
}

/**
 * The markdown source of a message copied from Calab, from a paste's data (null: something else).
 * A Calab text field inserts it instead of the plain text, so the formatting comes back.
 */
export function pastedMarkdown(data: Pick<DataTransfer, 'getData'>): string | null {
  const html = data.getData('text/html');
  if (html.includes(MD_ATTR)) {
    const el = new DOMParser().parseFromString(html, 'text/html').querySelector(`[${MD_ATTR}]`);
    const md = el?.getAttribute(MD_ATTR);
    if (md) return md;
  }
  const plain = data.getData('text/plain');
  return last && plain && plain === last.plain ? last.md : null;
}
