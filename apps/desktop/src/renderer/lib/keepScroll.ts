import { useCallback, useRef, type RefCallback, type RefObject } from 'react';

/**
 * CBF-237: the room column swaps its list by mode (rooms / boards / calendar) and the whole
 * sidebar unmounts in the Disk / wiki / canvas / telephony sections, so a scroll container
 * would come back at the top. The last offset per key lives here, outside React. A callback
 * ref restores it the moment the container is attached (before paint, no visible jump) — it
 * also covers a list that mounts later inside an already mounted column. The passive scroll
 * listener only writes a number: no re-render, no timers.
 */
const offsets = new Map<string, number>();

/** `ref` stays usable for the caller's own needs (measuring, drag); attach the returned callback to the element. */
export function useKeepScroll<T extends HTMLElement>(key: string): { ref: RefObject<T | null>; attach: RefCallback<T> } {
  const ref = useRef<T | null>(null);
  const off = useRef<(() => void) | null>(null);
  const attach = useCallback<RefCallback<T>>(
    (el) => {
      off.current?.();
      off.current = null;
      ref.current = el;
      if (!el) return;
      // `?? 0`: the same node can come back under another key (the column stays mounted when the
      // workspace changes) and must not keep the previous workspace's offset.
      el.scrollTop = offsets.get(key) ?? 0;
      const onScroll = (): void => {
        offsets.set(key, el.scrollTop);
      };
      el.addEventListener('scroll', onScroll, { passive: true });
      off.current = () => el.removeEventListener('scroll', onScroll);
    },
    [key],
  );
  return { ref, attach };
}
