import type { Editor, FocusPosition } from '@tiptap/core';
import type { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';
import { t } from '../../../i18n';
import type { MentionCandidate } from '../../../lib/mentions';
import type { VoiceMeta } from '../../../lib/voiceNote';
import type { BlockId } from './blocks';
import type { CommentMarkSource } from './commentsMarks';

/** People the `@` popover offers and how a mention reads (the page's workspace members). */
export interface MentionSource {
  /** Best candidates for the typed query (lib/mentions `filterCandidates`). */
  search(query: string): MentionCandidate[];
  /** The current, nickname-aware name of a user (without «@»); undefined = unknown here. */
  label(id: string): string | undefined;
}

/** A page offered by the `[[` picker. */
export interface PageCandidate {
  id: string;
  title: string;
  icon: string;
}

/**
 * What a page link shows now: the page, a placeholder while it resolves, or a degraded state —
 * «unavailable» (the single-page GET could not tell why), `closed` (exists, no WIKI_VIEW: the
 * batch resolve of a task description's chip) and `trashed` (in the trash / deleted). No title
 * in any degraded state.
 */
export interface PageLinkView {
  state: 'page' | 'loading' | 'unavailable' | 'closed' | 'trashed';
  title: string;
  icon: string;
}

/** The label a page link shows in this state — the one mapping of the editor's view and the task description's read chip. */
export function pageLinkLabel(v: PageLinkView): string {
  return v.state === 'page'
    ? v.title || t('wiki.untitled')
    : v.state === 'loading'
      ? t('wiki.pageLink.loading')
      : v.state === 'closed'
        ? t('wiki.pageLink.closed')
        : v.state === 'trashed'
          ? t('wiki.pageLink.trashed')
          : t('wiki.pageLink.unavailable');
}

/**
 * Links to other wiki pages (owner 14.10): the `[[` picker's pages, a link's live title, opening a
 * page in the app. Absent (the public page) → links render as unavailable and do not open.
 */
export interface PageSource {
  /** Loaded pages of the workspace matching the query (instant). */
  search(query: string): PageCandidate[];
  /** The server search (`type=wiki`) for pages not loaded yet. */
  remote(query: string, signal: AbortSignal): Promise<PageCandidate[]>;
  view(id: string): PageLinkView;
  /** Called on any change that may alter a view; returns the unsubscribe. */
  subscribe(cb: () => void): () => void;
  /** Starts resolving a page not known yet (once per id). */
  ensure(id: string): void;
  open(id: string): void;
  /** The page id of an address of this server (a paste, a link click); null for any other URL. */
  idOf(href: string): string | null;
  url(id: string): string;
}

export interface UploadedImage {
  fileId: string;
  /** Unused by the doc (images render through the file URL helper); kept for the caller's cache. */
  url?: string;
  width: number;
  height: number;
}

/** An audio file uploaded into the page (CBF-301): the doc keeps the file id (and its own attrs). */
export interface UploadedAudio {
  fileId: string;
}

export interface WikiEditorUser {
  id: string;
  name: string;
  /** Identity colour; cursors are drawn from the user id (Avatar palette) so peers agree. */
  color?: string;
}

export interface WikiEditorProps {
  /** The page's shared document; null — a standalone editor over `content` (no Yjs, local undo). */
  doc: Y.Doc | null;
  /** Initial ProseMirror JSON of a standalone editor (read once, when the editor is created). */
  content?: unknown;
  /** Collaboration cursors; omit for a standalone doc (tests, public page). */
  awareness?: Awareness | null;
  editable: boolean;
  me: WikiEditorUser;
  /** Uploads a pasted / dropped / picked image into the page (`POST /api/wiki/pages/{id}/files`). */
  onUploadImage?: (file: File) => Promise<UploadedImage>;
  /**
   * Uploads an audio file into the page (CBF-301): a picked / dropped file (`voice` null) or the
   * recorder's Ogg/Opus note with its duration and waveform (also sent as the upload's voice meta).
   */
  onUploadAudio?: (file: File, voice: VoiceMeta | null) => Promise<UploadedAudio>;
  mentionSource?: MentionSource | null;
  /** Wiki page links: the `[[` picker and the links' titles (omit: the public page). */
  pageSource?: PageSource | null;
  /** The `@` popover offers wiki pages below people too (task descriptions: the «Документы» section). */
  mentionDocs?: boolean;
  /** API path of an image file (default `/api/files/{id}`; the public page passes its own route). */
  imagePath?: (fileId: string) => string;
  /**
   * Resolves the playable URL of an audio file (default: the app's authenticated file URL; the
   * public page passes its own unauthenticated route — CBF-301).
   */
  audioSrc?: (fileId: string) => Promise<string>;
  /** Upload failed (toast); default: console. */
  onError?: (message: string) => void;
  /** Receives the editor API once it exists (export, focus); null on unmount. */
  onReady?: (api: WikiEditorApi | null) => void;
  /**
   * The phone layout (ADR-0096 §7): the `/` block menu is a card in the middle of the screen, no
   * selection bubble (the page has its own toolbar above the keyboard), collaborators' carets are
   * not drawn (the page shows a counter instead).
   */
  phone?: boolean;
  /** Blocks offered by the `/` menu and «Превратить в» (default: all). */
  blocks?: readonly BlockId[];
  /** The bubble bar's highlight colours (default true). */
  highlight?: boolean;
  /** Placeholder of the empty document (default: the wiki's). */
  placeholder?: string;
  /** The text box's accessible name (default: the wiki page's). */
  label?: string;
  /** Handles a key before the editor (true = handled); skipped while a suggestion popover is open. */
  onKey?: (event: KeyboardEvent) => boolean;
  /** Smaller type for an editor inside a panel (task description: body text, tighter blocks). */
  compact?: boolean;
  /** The page's inline comments (CBF-302): the marks and their clicks; omit — none (task descriptions). */
  comments?: CommentMarkSource | null;
  className?: string;
}

/** What the page around the editor may call (export, focus). */
export interface WikiEditorApi {
  /** ProseMirror JSON of the document (for `lib/wiki/markdown` export). */
  getJSON(): unknown;
  /** Plain text (one line per block). */
  getText(): string;
  /** Focuses the editor, the caret at `at` ('end', 'start', a position; none: where it was). Safe on iOS (board #109). */
  focus(at?: FocusPosition): void;
  /** The Tiptap editor (the phone toolbar runs its commands; types only outside the chunk). */
  editor: Editor;
  /** Opens the block menu (the toolbar's «+»). */
  openBlocks(): void;
}
