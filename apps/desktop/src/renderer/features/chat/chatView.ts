import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { HistoryHint } from './mentionJump';

/**
 * Chat view state (not server data): recent emoji, the in-room search panel, and "scroll to
 * this message" requests (global search, reply quotes, pins, mentions inbox). Room
 * notification settings live on the server (stores/rooms.ts `notify`).
 */
interface ChatViewState {
  recentEmoji: string[];
  /** Room whose search panel is open. */
  searchRoom: string | null;
  /**
   * Pending scroll request; `seq` makes repeated jumps to the same message fire again. `roomId` is
   * the feed's scope: a room (its feed or a task's comments) or `room:root` (a thread panel).
   * `mention`: it came from «Упоминания» (CBF-322) — once landed, the feed offers «К упоминанию».
   */
  jump: Jump | null;
  /** Message briefly highlighted after a jump. */
  highlight: string | null;
  /**
   * «К упоминанию» (CBF-322): the message the last mentions-list jump landed on, in its feed's
   * scope. Read only by that feed's floating button; any later jump, opening another room or task
   * (the feed unmounts) or the button itself clears it.
   */
  mentionMark: MentionMark | null;
  /** In-room search results to mark in the feed (words of the query, hit ids, the current one). */
  searchHits: SearchHits | null;
  setSearchHits: (v: SearchHits | null) => void;
  pushRecent: (emoji: string) => void;
  setSearch: (roomId: string | null) => void;
  requestJump: (roomId: string, messageId: string, opts?: { mention?: boolean; hint?: HistoryHint }) => void;
  /**
   * Drops the pending jump and the «К упоминанию» mark and makes every jump still in flight stale
   * (isLatestJump): a navigation that resolves later (a task to load first) takes the returned seq.
   */
  cancelJumps: () => number;
  clearJump: () => void;
  setHighlight: (key: string | null) => void;
  setMentionMark: (v: MentionMark | null) => void;
}

export interface Jump {
  roomId: string;
  messageId: string;
  seq: number;
  mention?: boolean;
  /** A jump into «История»: what finds the entry when its id does not (CBF-332). */
  hint?: HistoryHint;
}

export interface MentionMark {
  scope: string;
  messageId: string;
}

export interface SearchHits {
  roomId: string;
  words: string[];
  ids: ReadonlySet<string>;
  current: string | null;
}

let seq = 0;

/**
 * The last jump wins (CBF-322): a feed that finished loading a jump's window checks this before
 * scrolling and highlighting, so two clicks in a row (or a click and a search hit) never end on
 * the older one.
 */
export function isLatestJump(n: number): boolean {
  return n === seq;
}

export const useChatView = create<ChatViewState>()(
  persist(
    (set) => ({
      recentEmoji: [],
      searchRoom: null,
      jump: null,
      highlight: null,
      mentionMark: null,
      searchHits: null,
      setSearchHits: (searchHits) => set({ searchHits }),
      pushRecent: (emoji) => set((s) => ({ recentEmoji: [emoji, ...s.recentEmoji.filter((e) => e !== emoji)].slice(0, 24) })),
      setSearch: (searchRoom) => set(searchRoom ? { searchRoom } : { searchRoom, searchHits: null }),
      requestJump: (roomId, messageId, opts) =>
        set({ jump: { roomId, messageId, seq: ++seq, ...(opts?.mention ? { mention: true } : {}), ...(opts?.hint ? { hint: opts.hint } : {}) }, mentionMark: null }),
      cancelJumps: () => {
        set({ jump: null, mentionMark: null });
        return ++seq;
      },
      clearJump: () => set({ jump: null }),
      setHighlight: (highlight) => set({ highlight }),
      setMentionMark: (mentionMark) => set({ mentionMark }),
    }),
    {
      name: 'calaba-chat',
      version: 2,
      // v1 also kept a client-only room mute (now server-side): drop it.
      migrate: (old) => ({ recentEmoji: (old as { recentEmoji?: string[] } | null)?.recentEmoji ?? [] }),
      partialize: (s) => ({ recentEmoji: s.recentEmoji }),
    },
  ),
);

/** How long a jump's highlight holds before it fades (the row's own transition). */
export const HIGHLIGHT_MS = 1800;
let highlightTimer: ReturnType<typeof setTimeout> | undefined;
let highlightFrame = 0;

/** Screenshot tests (`test-stable`: no transitions) keep the highlight until the next one, so a checkpoint catches it. */
function holdForever(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('test-stable');
}

/**
 * Highlights a row after a jump (`row-highlight`: the accent ring and tint of «К моей комнате»,
 * CBF-284/CBF-322) and clears it after HIGHLIGHT_MS. One timer for every feed: a new highlight —
 * the same row again included — restarts it (cleared for a frame first, so the row shows it anew).
 */
export function flashHighlight(key: string): void {
  clearTimeout(highlightTimer);
  cancelAnimationFrame(highlightFrame);
  const hold = (): void => {
    useChatView.getState().setHighlight(key);
    if (holdForever()) return;
    highlightTimer = setTimeout(() => {
      if (useChatView.getState().highlight === key) useChatView.getState().setHighlight(null);
    }, HIGHLIGHT_MS);
  };
  if (useChatView.getState().highlight !== key) {
    hold();
    return;
  }
  useChatView.getState().setHighlight(null);
  highlightFrame = requestAnimationFrame(hold);
}

/**
 * A jump has put its row on screen: highlight it and, for a mentions-list jump, leave the
 * «К упоминанию» mark — a frame later, so the row is laid out where the jump put it before the
 * button starts watching it.
 */
export function landJump(jump: Pick<Jump, 'roomId' | 'messageId' | 'seq' | 'mention'>): void {
  flashHighlight(jump.messageId);
  if (!jump.mention) return;
  requestAnimationFrame(() => {
    if (isLatestJump(jump.seq)) useChatView.getState().setMentionMark({ scope: jump.roomId, messageId: jump.messageId });
  });
}

/** The feed of `scope` goes away (another room or task opened): its «К упоминанию» goes too. */
export function dropMentionMark(scope: string): void {
  if (useChatView.getState().mentionMark?.scope === scope) useChatView.getState().setMentionMark(null);
}
