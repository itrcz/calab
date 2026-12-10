import { ArrowDown, ArrowUp } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Avatar } from '../../components/Avatar';
import { t } from '../../i18n';
import { useRooms } from '../../stores/rooms';
import { useSession } from '../../stores/session';
import { useUi } from '../../stores/ui';
import { useVoice } from '../../stores/voice';
import { useWorkspaces } from '../../stores/workspaces';
import { jumpDirection, revealScrollTop, type JumpDirection } from './voiceRoomJumpModel';

/** The row of a room in the list: VoiceRoomRow / TextRoomRow carry `data-room-row`. */
export function roomRowIn(list: HTMLElement, roomId: string): HTMLElement | null {
  return list.querySelector<HTMLElement>(`[data-room-row="${CSS.escape(roomId)}"]`);
}

/** The bottom island floats over the list's foot (BottomIsland publishes `--island-height`). */
function islandHeight(list: HTMLElement): number {
  return parseFloat(getComputedStyle(list).getPropertyValue('--island-height')) || 0;
}

function reducedMotion(): boolean {
  return matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.lowEnd === 'true';
}

/**
 * Scroll the room list so the row sits in the middle of its visible part (above the island) and
 * flash it once (`row-reveal`: an accent ring that fades).
 */
export function revealRow(list: HTMLElement, row: HTMLElement): void {
  const lr = list.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  const top = revealScrollTop({
    scrollTop: list.scrollTop,
    rowTop: rr.top - lr.top,
    rowHeight: rr.height,
    viewHeight: list.clientHeight - islandHeight(list),
  });
  list.scrollTo({ top, behavior: reducedMotion() ? 'auto' : 'smooth' });
  row.classList.remove('row-reveal');
  // Restart the animation when the same row is asked twice in a row (a forced reflow).
  row.getBoundingClientRect();
  row.classList.add('row-reveal');
  // Removed when its own animation ends: a second click restarts it without being cut short.
  // (Children's animationend bubbles here too: only our own ends it.)
  const done = (e: AnimationEvent): void => {
    if (e.target !== row || e.animationName !== 'calaba-reveal') return;
    row.classList.remove('row-reveal');
    row.removeEventListener('animationend', done);
  };
  row.addEventListener('animationend', done);
}

/**
 * Serves `useUi.roomReveal` («Показать комнату», the voice panel's room link): two frames after the
 * request (the column has switched to the room list and expanded the category), scroll to the row.
 * A row hidden by «Скрыть заглушённые» is not in the list: the room is opened (an open room always
 * stays in the list) and found on the next frames.
 */
export function useRoomReveal(listRef: RefObject<HTMLElement | null>, workspaceId: string, listShown: boolean): void {
  const reveal = useUi((s) => s.roomReveal);
  // The request is cleared when served, which re-runs the effect: the pending frames must survive
  // that, so they are cancelled on unmount only.
  const frame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  useEffect(() => {
    if (!reveal || !listShown) return;
    if (useUi.getState().activeWorkspaceId !== workspaceId) return;
    useUi.getState().clearRoomReveal();
    cancelAnimationFrame(frame.current);
    let tries = 0;
    let opened = false;
    const tick = (): void => {
      const list = listRef.current;
      const row = list ? roomRowIn(list, reveal.roomId) : null;
      if (list && row) {
        revealRow(list, row);
        return;
      }
      if (!opened && tries >= 2 && useRooms.getState().byId[reveal.roomId]) {
        opened = true;
        useUi.getState().openRoom(workspaceId, reveal.roomId);
      }
      if (++tries < 8) frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }, [reveal, listShown, workspaceId, listRef]);
}

/**
 * «К моей комнате» (the chat's «вниз» button, for the voice room): while my voice room's row is
 * scrolled out of the list, a pill with my avatar and the room name sits at that edge — top when
 * the row is above, bottom (over the island) when below; a click scrolls to the row and flashes
 * it. No timers: an IntersectionObserver on the row, a MutationObserver only to find it again
 * when the list re-mounts it.
 */
export function VoiceRoomJump({ listRef, workspaceId, listShown }: { listRef: RefObject<HTMLElement | null>; workspaceId: string; listShown: boolean }): ReactNode {
  // My voice room here: this client's call, else the server's voice state of me (in voice from
  // another device or window).
  const meId = useSession((s) => s.me?.user?.id ?? '');
  const localRoom = useVoice((s) => (s.workspaceId === workspaceId ? s.roomId : null));
  const serverRoom = useWorkspaces((s) => s.byId[workspaceId]?.voice[meId]?.roomId || null);
  const roomId = localRoom ?? serverRoom;
  const roomName = useRooms((s) => (roomId ? s.byId[roomId]?.name : undefined));
  const me = useSession((s) => s.me?.user);
  // Tagged with the room it was measured for: a new room starts hidden until its row reports.
  const [seen, setSeen] = useState<{ roomId: string; dir: JumpDirection; top: number } | null>(null);

  useEffect(() => {
    const list = listRef.current;
    if (!roomId || !listShown || !list) return;
    let row: HTMLElement | null = null;
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries[entries.length - 1];
        if (!e?.rootBounds) return;
        setSeen({ roomId, dir: jumpDirection(e.isIntersecting, e.boundingClientRect.top, e.rootBounds.top), top: list.offsetTop });
      },
      { root: list, rootMargin: `0px 0px -${Math.round(islandHeight(list))}px 0px` },
    );
    const attach = (): void => {
      if (row?.isConnected) return;
      if (row) io.unobserve(row);
      row = roomRowIn(list, roomId);
      if (row) io.observe(row);
      else setSeen(null);
    };
    attach();
    const mo = new MutationObserver(attach);
    mo.observe(list, { childList: true, subtree: true });
    return () => {
      mo.disconnect();
      io.disconnect();
    };
  }, [roomId, listShown, listRef]);

  const dir = seen && seen.roomId === roomId && listShown ? seen.dir : null;
  const top = seen?.top ?? 0;
  if (!roomId || !dir || !me) return null;
  const go = (): void => {
    const list = listRef.current;
    const row = list ? roomRowIn(list, roomId) : null;
    if (list && row) revealRow(list, row);
  };
  const Arrow = dir === 'above' ? ArrowUp : ArrowDown;
  const name = roomName ?? '';
  return (
    <div
      className="pointer-events-none absolute inset-x-0 z-[var(--z-sticky)] flex justify-center px-3"
      style={dir === 'above' ? { top: top + 6 } : { bottom: 'calc(var(--island-height, 0px) + 20px)' }}
    >
      <button
        type="button"
        onClick={go}
        data-testid="voice-room-jump"
        aria-label={t('shell.jumpToVoiceRoom', { room: name })}
        title={t('shell.jumpToVoiceRoom', { room: name })}
        className="anim-in pointer-events-auto flex cursor-pointer h-9 min-w-0 max-w-full items-center gap-2 rounded-full bg-accent-strong pl-1 pr-3 text-body font-semibold text-accent-fg shadow-[var(--shadow-popover)] transition-[filter] duration-[var(--motion-fast)] hover:brightness-110"
      >
        <Avatar userId={me.id} name={me.displayName} fileId={me.avatarFileId || undefined} size={28} />
        <span className="min-w-0 truncate">{name}</span>
        <Arrow className="ml-0.5 size-4 shrink-0" strokeWidth={2.5} aria-hidden />
      </button>
    </div>
  );
}
