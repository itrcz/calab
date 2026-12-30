/**
 * A bot's «insert text» button (ADR-0201): its text goes to the end of a composer's draft. The one
 * way in for rooms, DMs, threads and task comments — they all are the chat's Composer, told apart by
 * its key. A mounted composer takes the text itself (focus, caret, the expanded editor); when it is
 * gone by the time the server answered (the reader left the room), the text waits in its draft.
 */
import { loadDraft, saveDraft } from './drafts';

export const INSERT_EVENT = 'calaba:insert-text';

export interface InsertRequest {
  /** The composer key (composerKey(): a room, or `room:root` of a thread). */
  key: string;
  text: string;
}

/**
 * What a person cannot see in the field but would send under their name: zero-width and
 * direction-changing characters, Unicode tags and supplementary variation selectors. Joiners, the
 * LRM / RLM marks and the tags of a flag (🏴…) stay: ordinary text needs them.
 */
const INVISIBLE = /(\u{1F3F4}[\u{E0030}-\u{E007A}]{3,6}\u{E007F})|[\u{AD}\u{200B}\u{202A}-\u{202E}\u{2060}-\u{206F}\u{FEFF}\u{E0000}-\u{E01EF}]/gu;

/** A bot's text as it goes into a composer: only what the person sees there. */
export function visibleText(text: string): string {
  return text.replace(INVISIBLE, '$1');
}

/** The draft with `text` after a blank line (an empty draft: just the text), the caret at the end. */
export function withInserted(draft: string, text: string): { text: string; caret: number } {
  // A textarea holds `\n` only: other line ends would shift the caret.
  const added = text.replace(/\r\n?/g, '\n');
  const own = draft.trimEnd();
  const next = own ? `${own}\n\n${added}` : added;
  return { text: next, caret: next.length };
}

/** Lines the field shows without scrolling (MAX_FIELD_H). */
const FIELD_LINES = 6;
/** About what those lines hold at the usual width of the room. */
const FIELD_CHARS = 600;

/** An inserted text the field cannot show whole opens in the expanded editor. */
export function needsEditor(text: string): boolean {
  return text.length > FIELD_CHARS || text.split('\n').length > FIELD_LINES;
}

/** The person is typing in another field than `own` (the search, a thread): it keeps the focus. */
export function typingElsewhere(own: HTMLElement | null): boolean {
  const el = document.activeElement;
  return el !== own && el instanceof HTMLElement && (el.isContentEditable || el.matches('textarea, input:not([type=checkbox], [type=radio], [type=button], [type=file])'));
}

/** Puts `text` into the composer `key` of `userId`; sends nothing. */
export function insertIntoComposer(userId: string, key: string, raw: string): void {
  const text = visibleText(raw);
  if (!text.trim()) return;
  const e = new CustomEvent<InsertRequest>(INSERT_EVENT, { detail: { key, text }, cancelable: true });
  if (!window.dispatchEvent(e)) return; // taken by the mounted composer
  const d = loadDraft(userId, key);
  saveDraft(userId, key, withInserted(d.text, text).text, d.mentions ?? new Map());
}
