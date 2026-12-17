/**
 * «Цитировать» (CBF-323, ADR-0195 stage 3): a fragment of a message goes into a composer as `> `
 * lines on top of its draft. The composer of the target key may not be mounted yet (the thread is
 * being opened right now), so the request is also kept until that composer mounts and takes it,
 * like a room-targeted mention (mentionRequest.ts). A stale one expires.
 */
export const QUOTE_EVENT = 'calaba:quote';

export interface QuoteRequest {
  /** The composer key (composerKey(): a room, or `room:root` of a thread). */
  key: string;
  /** The quote as the field holds it: `> ` lines (mentions still `@<id>`). */
  text: string;
}

const PENDING_MS = 10_000;
let pending: { req: QuoteRequest; at: number } | null = null;

/**
 * A fragment's markdown as quote lines: every line gets `> ` (an empty line too, so the block stays
 * one). A code block cannot live inside a quote in markdown-lite (its fences would be read anyway),
 * so it stays a block of its own between the quoted parts.
 */
export function quoteLines(md: string): string {
  const quote = (part: string): string =>
    part
      .split('\n')
      .map((l) => (l ? `> ${l}` : '>'))
      .join('\n');
  return md
    .replace(/\n+$/, '')
    .split(/(```[\s\S]*?```)/)
    .map((part) => (part.startsWith('```') ? part : quote(part.replace(/^\n|\n$/g, ''))))
    .filter((part) => part && part !== '>')
    .join('\n');
}

export function requestQuote(key: string, md: string): void {
  const req: QuoteRequest = { key, text: quoteLines(md) };
  pending = { req, at: Date.now() };
  window.dispatchEvent(new CustomEvent<QuoteRequest>(QUOTE_EVENT, { detail: req }));
}

/** The pending request for composer `key`, taken (applied once), if any. */
export function takeQuote(key: string): QuoteRequest | null {
  if (!pending) return null;
  if (Date.now() - pending.at > PENDING_MS) {
    pending = null;
    return null;
  }
  if (pending.req.key !== key) return null;
  const { req } = pending;
  pending = null;
  return req;
}

/** The draft with the quote on top: the quote, then the reader's own text on the next line. */
export function withQuote(draft: string, quote: string): { text: string; caret: number } {
  const rest = draft.replace(/^\n+/, '');
  const text = `${quote}\n${rest}`;
  return { text, caret: quote.length + 1 };
}
