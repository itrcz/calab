import type { VoiceMeta } from '../../../lib/voiceNote';
import type { BlockId } from './blocks';
import type { CommentMarkSource } from './commentsMarks';
import type { MentionSource, PageSource, UploadedAudio, UploadedImage } from './types';
import { MenuStore } from './menuStore';

/**
 * Per-editor environment read by the extensions at event time (not baked into them): the
 * WikiEditor updates the fields on every render, so changing a callback never rebuilds the editor.
 */
export interface EditorEnv {
  upload: ((file: File) => Promise<UploadedImage>) | null;
  /** Audio uploads (CBF-301): a file or the recorder's note with its voice meta. */
  uploadAudio: ((file: File, voice: VoiceMeta | null) => Promise<UploadedAudio>) | null;
  mentions: MentionSource | null;
  pages: PageSource | null;
  /** The `@` popover also offers wiki pages («Документы», below people — task descriptions). */
  mentionDocs: boolean;
  imagePath: (fileId: string) => string;
  /** The playable URL of an audio file (null: the app's authenticated file URL). */
  audioSrc: ((fileId: string) => Promise<string>) | null;
  onError: (message: string) => void;
  menu: MenuStore;
  /** Blocks the `/` menu and «Превратить в» offer (null = all; task descriptions offer fewer). */
  blocks: ReadonlySet<BlockId> | null;
  /** The bubble bar's highlight colours (off where the saved text cannot keep them). */
  highlight: boolean;
  /** A key the page handles first (⌘↩ save, Esc cancel); not called while a suggestion popover is open. */
  onKey: ((event: KeyboardEvent) => boolean) | null;
  /** The comments of this page (CBF-302): marks in the text, ⌘⌥M / the bubble bar start a thread; null — no comments here (task descriptions, plain embeds). */
  comments: CommentMarkSource | null;
  /** ⌘K: asks the bubble bar to open its link field. */
  openLink: () => void;
  /** The bubble bar listens for openLink(); returns the unsubscribe. */
  onOpenLink: (cb: () => void) => () => void;
}

export function createEnv(): EditorEnv {
  const linkSubs = new Set<() => void>();
  return {
    upload: null,
    uploadAudio: null,
    mentions: null,
    pages: null,
    mentionDocs: false,
    imagePath: (id) => `/api/files/${id}`,
    audioSrc: null,
    onError: (m) => console.warn(m),
    menu: new MenuStore(),
    blocks: null,
    highlight: true,
    onKey: null,
    comments: null,
    openLink: () => {
      for (const cb of linkSubs) cb();
    },
    onOpenLink: (cb) => {
      linkSubs.add(cb);
      return () => {
        linkSubs.delete(cb);
      };
    },
  };
}
