/**
 * MIME helpers of the engine: body-structure inspection and list snippets (header sync), and the
 * full body parse with mailparser on `messages.get` (§5).
 */
import { simpleParser, type AddressObject, type ParsedMail, type SimpleParserOptions } from 'mailparser';
import type { MailAddress, MailAttachment } from '../../shared/mail';
import { INVITE_FILE_NAME, isCalendarPart } from '../../shared/invite';
import { sniffCharset, SniffingIconv, trimUtf8Tail } from './charset';
import type { StoredBody } from './store';

/** The subset of imapflow's MessageStructureObject we read. */
export interface BodyStructure {
  part?: string | undefined;
  type: string;
  parameters?: Record<string, string> | undefined;
  encoding?: string | undefined;
  size?: number | undefined;
  disposition?: string | undefined;
  dispositionParameters?: Record<string, string> | undefined;
  childNodes?: BodyStructure[] | undefined;
}

export const SNIPPET_MAX = 200;
/** Bytes of the text part fetched for a snippet. */
export const SNIPPET_FETCH = 2048;

/** The part to build a snippet from: the first text/plain, else the first text/html (not attachments). */
export function snippetPart(bs: BodyStructure | undefined): { part: string; type: string; encoding: string; charset: string } | null {
  if (!bs) return null;
  let html: { part: string; type: string; encoding: string; charset: string } | null = null;
  const walk = (n: BodyStructure, path: string): { part: string; type: string; encoding: string; charset: string } | null => {
    const type = n.type.toLowerCase();
    if (n.childNodes?.length) {
      if (type === 'message/rfc822') return null;
      for (const c of n.childNodes) {
        const r = walk(c, c.part ?? path);
        if (r) return r;
      }
      return null;
    }
    if ((n.disposition ?? '').toLowerCase() === 'attachment') return null;
    const info = { part: n.part ?? path, type, encoding: (n.encoding ?? '7bit').toLowerCase(), charset: n.parameters?.['charset'] ?? '' };
    if (type === 'text/plain') return info;
    if (type === 'text/html' && !html) html = info;
    return null;
  };
  return walk(bs, '1') ?? html;
}

/** Real attachments (not inline body parts): drives the paper clip before the body is downloaded. */
export function hasAttachments(bs: BodyStructure | undefined): boolean {
  if (!bs) return false;
  const walk = (n: BodyStructure): boolean => {
    if (n.childNodes?.length) return n.childNodes.some(walk);
    const disp = (n.disposition ?? '').toLowerCase();
    const type = n.type.toLowerCase();
    if (disp === 'attachment') return true;
    if (disp === 'inline') return false;
    return !type.startsWith('text/') && !type.startsWith('multipart/') && !!(n.parameters?.['name'] ?? n.dispositionParameters?.['filename']);
  };
  return walk(bs);
}

function decodeQp(s: string): Buffer {
  const bytes: number[] = [];
  const t = s.replace(/=\r?\n/g, '');
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) {
      bytes.push(parseInt(t.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(t.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes);
}

export function decodeCharset(buf: Uint8Array, charset: string): string {
  const enc = sniffCharset(buf, charset);
  // a partial fetch may end mid-letter: drop the cut sequence instead of rendering U+FFFD
  return new TextDecoder(enc).decode(enc === 'utf-8' ? trimUtf8Tail(buf) : buf);
}

/** Undoes the transfer encoding of a (possibly truncated) part: the raw content bytes. */
export function transferDecode(raw: Uint8Array, encoding: string): Uint8Array {
  if (encoding === 'base64') {
    const clean = Buffer.from(raw).toString('latin1').replace(/[^A-Za-z0-9+/=]/g, '');
    return Buffer.from(clean.slice(0, clean.length - (clean.length % 4)), 'base64');
  }
  if (encoding === 'quoted-printable') return decodeQp(Buffer.from(raw).toString('latin1'));
  return raw;
}

/** Decodes a (possibly truncated) transfer-encoded part to text. */
export function decodePart(raw: Uint8Array, encoding: string, charset: string): string {
  return decodeCharset(transferDecode(raw, encoding), charset);
}

const META_CHARSET = /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([\w.:-]+)/i;

/** The charset an html document declares in `<meta charset>` / `<meta http-equiv content="…; charset=…">`. */
export function htmlMetaCharset(bytes: Uint8Array): string {
  const head = Buffer.from(bytes.subarray(0, 4096)).toString('latin1');
  return META_CHARSET.exec(head)?.[1] ?? '';
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…' };

/** True when `text` is markup rather than prose: starts with a doctype / comment / well-known html tag. */
export function looksLikeHtml(text: string): boolean {
  return /^\s*(?:\uFEFF)?<(?:!--|!doctype|\?xml|\/?(?:html|head|body|meta|style|table|tbody|tr|td|th|div|p|span|center|font|a|img|br|h[1-6]|ul|ol|li|section|article|header|footer|b|i|u|strong|em)\b)/i.test(text);
}

/**
 * Crude HTML → text for snippets (not for display): drops comments / head / style / script / doctype,
 * tags (also a tag cut at the end of the partial fetch), decodes entities, collapses whitespace.
 */
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?(-->|$)/g, ' ')
    .replace(/<(head|style|script|title|noscript)\b[\s\S]*?(<\/\1\s*>|$)/gi, ' ')
    .replace(/<br\b[^>]*>|<\/(p|div|tr|li|h\d|table)\s*>/gi, '\n')
    .replace(/<[!?/]?[a-z][^>]*(>|$)|<![^>]*(>|$)|<\?[^>]*(>|$)/gi, ' ')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e.startsWith('#')) {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[\u00a0\u200b-\u200f\u2060\ufeff]/g, ' ');
}

/** List preview: quoted lines dropped, whitespace collapsed, ≤ 200 chars. */
export function makeSnippet(text: string): string {
  const lines = text.split(/\r?\n/).filter((l) => !/^\s*>/.test(l));
  const s = lines.join(' ').replace(/\s+/g, ' ').trim();
  return s.length > SNIPPET_MAX ? `${s.slice(0, SNIPPET_MAX - 1).trimEnd()}…` : s;
}

/**
 * List preview of a partially fetched text part: the same transfer + charset decoding as the
 * body (sniffing included); an html part without a charset parameter falls back to its <meta>.
 */
export function snippetFrom(raw: Uint8Array, part: { type: string; encoding: string; charset: string }): string {
  const bytes = transferDecode(raw, part.encoding);
  const charset = part.charset || (part.type === 'text/html' ? htmlMetaCharset(bytes) : '');
  const text = decodeCharset(bytes, charset);
  // A text/plain part that is really markup (some bulk senders) is stripped like html.
  return makeSnippet(part.type === 'text/html' || looksLikeHtml(text) ? htmlToText(text) : text);
}

/** `<a@b> <c@d>` → ['<a@b>', '<c@d>'] (Message-IDs keep their brackets, as in the headers). */
export function parseMessageIds(v: string): string[] {
  return [...v.matchAll(/<[^<>\s]+>/g)].map((m) => m[0]).slice(0, 100);
}

/** The References header out of a raw header block (folded lines joined). */
export function referencesFromHeaders(headers: Uint8Array | undefined): string[] {
  if (!headers) return [];
  const text = Buffer.from(headers).toString('latin1').replace(/\r?\n[ \t]+/g, ' ');
  const m = /^references:(.*)$/im.exec(text);
  return m?.[1] ? parseMessageIds(m[1]) : [];
}

const REMOTE = /\b(src|background|poster)\s*=\s*["']?\s*(https?:)?\/\/|url\(\s*["']?\s*(https?:)?\/\//i;

export function hasRemoteImages(html: string | null): boolean {
  return !!html && REMOTE.test(html);
}

export interface ParsedBody {
  body: StoredBody;
  attachments: Array<MailAttachment & { data: Uint8Array }>;
  bcc: MailAddress[];
}

function addresses(a: AddressObject | AddressObject[] | undefined): MailAddress[] {
  const list = Array.isArray(a) ? a : a ? [a] : [];
  const out: MailAddress[] = [];
  for (const o of list) for (const v of o.value) if (v.address) out.push({ name: v.name, address: v.address.toLowerCase() });
  return out;
}

const REPLACEMENT = '�';

/** mailparser news this class up per charset stream (`new Iconv(from, 'UTF-8//TRANSLIT//IGNORE')`); @types/mailparser types the option as an iconv-lite decoder instance instead of its constructor. */
const PARSER_OPTIONS = {
  keepCidLinks: true,
  skipImageLinks: true,
  skipTextToHtml: true,
  skipTextLinks: true,
  Iconv: SniffingIconv,
} as unknown as SimpleParserOptions;

function dirtyCount(s: string | null | undefined): number {
  if (!s) return 0;
  let n = 0;
  for (const ch of s) if (ch === REPLACEMENT) n++;
  return n;
}

/**
 * Relabel text/plain and text/html parts that mailparser would decode as utf-8 no matter what
 * (no charset, or a utf-8/ascii one): mailparser only consults `Iconv` for other labels, so a
 * single-byte cyrillic body there is destroyed before any sniffing can happen. The bogus label
 * routes those parts through SniffingIconv, which sniffs the bytes. Only single-line
 * Content-Type headers are touched, and only after a first parse came out dirty.
 */
export function retagTextCharsets(source: Buffer): Buffer | null {
  // A box, not a `let`: TS narrows a local assigned only in a callback to its initial `false`.
  const state = { changed: false };
  const out = source
    .toString('latin1')
    .replace(/^(content-type[ \t]*:[ \t]*text\/(?:plain|html)\b[^\r\n]*)/gim, (line: string) => {
      if (/charset[ \t]*=/i.test(line)) {
        const retagged = line.replace(/(charset[ \t]*=[ \t]*"?)((?:utf-?8)|(?:us-?ascii)|(?:ansi_x3\.4-?1968)|(?:ascii))("?)(?=[ \t]*(?:;|$))/gi, (_m, q1: string, _label: string, q2: string) => `${q1}x-calaba-sniff${q2}`);
        state.changed ||= retagged !== line;
        return retagged;
      }
      state.changed = true;
      const trimmed = line.replace(/[ \t;]+$/, '');
      return `${trimmed}; charset=x-calaba-sniff`;
    });
  return state.changed ? Buffer.from(out, 'latin1') : null;
}

/** Full parse of an RFC 822 source (mailparser): raw HTML (cid: links kept), text, attachments. */
export async function parseBody(source: Buffer): Promise<ParsedBody> {
  const p: ParsedMail = await simpleParser(source, PARSER_OPTIONS);
  const dirty = dirtyCount(p.text) + dirtyCount(typeof p.html === 'string' ? p.html : null);
  if (dirty > 0) {
    // Mojibake survivors: parts mailparser decoded as utf-8 without asking. Re-parse with the
    // sniffing label injected and keep whichever reading has fewer replacement characters.
    const retagged = retagTextCharsets(source);
    if (retagged) {
      const p2: ParsedMail = await simpleParser(retagged, PARSER_OPTIONS);
      if (dirtyCount(p2.text) + dirtyCount(typeof p2.html === 'string' ? p2.html : null) < dirty) return toParsed(p2);
    }
  }
  return toParsed(p);
}

function toParsed(p: ParsedMail): ParsedBody {
  const html = typeof p.html === 'string' ? p.html : null;
  const text = p.text ?? (html ? htmlToText(html).replace(/[ \t]+/g, ' ').trim() : null);
  const attachments = p.attachments.map((a, i) => {
    const att: MailAttachment & { data: Uint8Array } = {
      id: String(i),
      name: a.filename ?? (isCalendarPart(a.contentType) ? INVITE_FILE_NAME : a.contentType.startsWith('image/') ? `image-${String(i + 1)}` : `attachment-${String(i + 1)}`),
      mime: a.contentType.toLowerCase(),
      size: a.size,
      inline: a.contentDisposition === 'inline' || (!!a.cid && !!html?.includes(`cid:${a.cid}`)),
      data: new Uint8Array(a.content.buffer, a.content.byteOffset, a.content.byteLength),
    };
    if (a.cid) att.cid = a.cid.replace(/^<|>$/g, '');
    return att;
  });
  const refs = Array.isArray(p.references) ? p.references : p.references ? parseMessageIds(p.references) : [];
  return {
    body: { html, text, inReplyTo: p.inReplyTo ?? '', references: refs, remoteImages: hasRemoteImages(html) },
    attachments,
    bcc: addresses(p.bcc),
  };
}
