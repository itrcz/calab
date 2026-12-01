import { create } from 'zustand';
import { t } from '../../i18n';
import { useMessages } from '../../stores/messages';
import { toast } from '../../stores/toasts';
import { MAX_SELECTED, addRange, chronological, toggleId } from './selectModel';

/**
 * Selection mode of one room's feed (CBF-199): «Выбрать» in a message's menu (or ⌘/Ctrl-click),
 * then taps / clicks toggle messages and the bottom bar forwards them. Not persisted; leaving
 * the room or «Отмена» clears it. Rows subscribe to a primitive (`selState`), so a pick
 * re-renders only that row; the mode starting / ending re-renders the mounted rows once.
 */
interface ChatSelectState {
  roomId: string | null;
  ids: ReadonlySet<string>;
  /** The last toggled message — the start of a Shift-click range. */
  anchor: string | null;
  start: (roomId: string, id: string) => void;
  toggle: (roomId: string, id: string, range?: boolean) => void;
  clear: () => void;
}

const NONE: ReadonlySet<string> = new Set();

export const useChatSelect = create<ChatSelectState>()((set, get) => ({
  roomId: null,
  ids: NONE,
  anchor: null,
  start: (roomId, id) => {
    const s = get();
    const base = s.roomId === roomId ? s.ids : NONE;
    set({ roomId, ids: base.has(id) ? base : toggleId(base, id).next, anchor: id });
  },
  toggle: (roomId, id, range = false) => {
    const s = get();
    if (s.roomId !== roomId) return;
    const feed = (): string[] => (useMessages.getState().rooms[roomId]?.items ?? []).filter((c) => c.status === 'sent').map((c) => c.msg.id);
    const r = range && s.anchor ? addRange(s.ids, feed(), s.anchor, id) : toggleId(s.ids, id);
    if (r.full) toast.error(t('chat.select.limit', { n: MAX_SELECTED }));
    set({ ids: r.next, anchor: id });
  },
  clear: () => {
    if (get().roomId !== null) set({ roomId: null, ids: NONE, anchor: null });
  },
}));

/** 0 — no selection mode in this room, 1 — the mode, not picked, 2 — picked. */
export const selState =
  (roomId: string, id: string) =>
  (s: ChatSelectState): 0 | 1 | 2 =>
    s.roomId !== roomId ? 0 : s.ids.has(id) ? 2 : 1;

/** The picked messages of the open selection, oldest first (what «Переслать N» sends). */
export function selectedInOrder(roomId: string): string[] {
  const s = useChatSelect.getState();
  if (s.roomId !== roomId) return [];
  const { rooms, gone } = useMessages.getState();
  const feed = (rooms[roomId]?.items ?? []).map((c) => c.msg.id);
  // A message deleted while picked is not sent (it would only fail).
  return chronological(s.ids, feed).filter((id) => !gone[id]);
}
