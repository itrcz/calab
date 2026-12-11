import type { BlockId } from './blocks';
import type { MentionSource, PageSource, UploadedImage } from './types';
import { MenuStore } from './menuStore';

/**
 * Per-editor environment read by the extensions at event time (not baked into them): the
 * WikiEditor updates the fields on every render, so changing a callback never rebuilds the editor.
 */
export interface EditorEnv {
  upload: ((file: File) => Promise<UploadedImage>) | null;
  mentions: MentionSource | null;
  pages: PageSource | null;
  /** The `@` popover also offers wiki pages («Документы», below people — task descriptions). */
  mentionDocs: boolean;
  imagePath: (fileId: string) => string;
  onError: (message: string) => void;
  menu: MenuStore;
  /** Blocks the `/` menu and «Превратить в» offer (null = all; task descriptions offer fewer). */
  blocks: ReadonlySet<BlockId> | null;
  /** The bubble bar's highlight colours (off where the saved text cannot keep them). */
  highlight: boolean;
  /** A key the page handles first (⌘↩ save, Esc cancel); not called while a suggestion popover is open. */
  onKey: ((event: KeyboardEvent) => boolean) | null;
  /** ⌘K: asks the bubble bar to open its link field. */
  openLink: () => void;
  /** The bubble bar listens for openLink(); returns the unsubscribe. */
  onOpenLink: (cb: () => void) => () => void;
}

export function createEnv(): EditorEnv {
  const linkSubs = new Set<() => void>();
  return {
    upload: null,
    mentions: null,
    pages: null,
    mentionDocs: false,
    imagePath: (id) => `/api/files/${id}`,
    onError: (m) => console.warn(m),
    menu: new MenuStore(),
    blocks: null,
    highlight: true,
    onKey: null,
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
