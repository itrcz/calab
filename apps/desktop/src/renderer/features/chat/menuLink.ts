/*
 * «Копировать адрес ссылки» in a message menu (CBF-319): the link under the right click / long
 * press. The press handlers of a bubble note it (a module variable — no state, no render of the
 * feed row); the menu's item takes it once when the menu opens (it mounts only while open).
 */

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * The address of the link `target` is in: the `href` as written (query and fragment untouched, no
 * trimming), or — for a scheme-less / relative one — the absolute URL the anchor navigates to.
 * null when the target is not inside a link.
 */
export function linkAddress(target: EventTarget | null, base: string = window.location.href): string | null {
  if (!(target instanceof Element)) return null;
  const a = target.closest('a[href]');
  const raw = a?.getAttribute('href');
  if (!a || !raw) return null;
  if (SCHEME.test(raw)) return raw;
  try {
    return new URL(raw, base).href;
  } catch {
    return null;
  }
}

let noted: string | null = null;

/** A press / context-menu event on a bubble: remember the link under it (or none). O(1). */
export function noteLink(e: { target: EventTarget | null }): void {
  noted = linkAddress(e.target);
}

/** The link of the menu opening now (read once). */
export function takeLink(): string | null {
  const v = noted;
  noted = null;
  return v;
}
