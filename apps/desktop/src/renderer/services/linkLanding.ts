import { create } from 'zustand';
import type { LinkKind } from '../lib/appLaunch';
import { nativeShell } from '../platform/nativeShell';
import { handleDeepLink, parseBoardLink, parseDiskLink, parseInviteCode, parseMessageLink, parseRoomInviteCode, parseWikiLink } from './links';

/**
 * Web link page (docs/09 #53): `https://<server>/join/<code>` and `/r/<code>` first show a card —
 * «Открыть в Calab» / «Продолжить в браузере» / «Скачать приложение» — instead of jumping straight
 * into the web flow. `/t/<KEY-N>` (a task link copied by hand and sent through a messenger, CBF-40)
 * and the other content links of CBF-233 (`/b/`, `/m/`, `/wiki/`, `/disk/`) get the same card, but
 * only for a visitor without a web session (see `skipsLanding`): someone signed in gets the compact
 * handoff bar over the opened item instead. Web only: the desktop app handles `calab://` and pasted
 * https links directly.
 *
 * Two cases skip the card and hand the link straight to `handleDeepLink` (DEV-4947): inside a
 * native phone shell (`nativeShell()`, ADR-0142) the shell already is the app — «Открыть в Calab»
 * offering to open the app it is running in is wrong; and a visitor who last pressed «Продолжить в
 * браузере» with «Запомнить выбор» checked (`rememberedChoice() === 'browser'`, expires after 30
 * days) gets the browser flow again without being asked.
 */
export interface LinkLanding {
  kind: LinkKind;
  code: string;
  /** The link as the app flow takes it (`handleDeepLink`). */
  url: string;
}

interface LinkLandingState {
  link: LinkLanding | null;
}

export const useLinkLanding = create<LinkLandingState>()(() => ({ link: null }));

/** The link's path starts with `prefix` on any host (`https://<server>/t/KEY…`, CBF-233). */
function isPath(url: string, prefix: string): boolean {
  return new RegExp(`^https?://[^/\\s]+${prefix}`).test(url);
}

export function landingFor(url: string): LinkLanding | null {
  const room = parseRoomInviteCode(url);
  if (room) return { kind: 'r', code: room, url };
  if (isPath(url, '/t/')) {
    const board = parseBoardLink(url);
    if (board?.kind === 'task') return { kind: 't', code: board.id, url };
  }
  if (isPath(url, '/b/')) {
    const board = parseBoardLink(url);
    if (board?.kind === 'board') return { kind: 'b', code: board.id, url };
  }
  if (isPath(url, '/m/')) {
    const msg = parseMessageLink(url);
    // A thread reply keeps `?thread=` on the way into the app (ADR-0192 §3: calab://m/<room>/<root>?thread=<reply>).
    if (msg) return { kind: 'm', code: `${msg.roomId}/${msg.messageId}${msg.thread ? `?thread=${msg.thread}` : ''}`, url };
  }
  if (isPath(url, '/wiki/')) {
    const wiki = parseWikiLink(url);
    if (wiki) return { kind: 'wiki', code: wiki, url };
  }
  if (isPath(url, '/disk/')) {
    const disk = parseDiskLink(url);
    if (disk) return { kind: 'disk', code: disk, url };
  }
  // Bare codes are not links: the landing is for /join/<code> URLs only.
  const code = /\/join\//.test(url) ? parseInviteCode(url) : null;
  return code ? { kind: 'join', code, url } : null;
}

/**
 * A content link (task, board, message, wiki page, Disk item, CBF-233): the full-screen card is
 * for outside visitors; someone already signed in on the web gets the compact handoff bar over the
 * opened item instead. Join / room links always show the card (docs/09 #53) — the web flow
 * (login / guest screen / join dialog) starts from it.
 */
export function contentLink(link: LinkLanding): boolean {
  return link.kind !== 'join' && link.kind !== 'r';
}

/**
 * A content link for someone already signed in on the web skips the card (CBF-40): the item opens
 * in the web app right away and `showAppHandoff` (called by the same boot path, session.ts) offers
 * the desktop app as a compact bar instead of a full-screen card (CBF-233).
 *
 * A `/disk/` link for a visitor without a session skips the card too (CBF-201): the login screen's
 * «Это внутренняя ссылка Calab» hint explains the address better than a card that cannot preview
 * anything — the id never resolves without a session.
 */
export function skipsLanding(link: LinkLanding, signedIn: boolean): boolean {
  return signedIn ? contentLink(link) : link.kind === 'disk';
}

/**
 * The address bar keeps /join/<code>, /r/<code> or /t/<KEY> while a link is being handed to
 * `handleDeepLink` without the card — a reload must not re-run the same thing again (review
 * follow-up, DEV-4947).
 */
function clearLinkAddressBar(): void {
  try {
    history.replaceState(null, '', '/');
  } catch {
    // not fatal
  }
}

/**
 * Shows the card for a web link; false = not a link, or one of the two skip cases above (the
 * caller hands the url to `handleDeepLink` as before — the address bar is cleared first so a
 * reload does not re-trigger the same skip).
 */
export function showLinkLanding(url: string): boolean {
  const link = landingFor(url);
  if (!link) return false;
  if (nativeShell() || rememberedChoice() === 'browser') {
    clearLinkAddressBar();
    return false;
  }
  useLinkLanding.setState({ link });
  return true;
}

/** «Продолжить в браузере»: the regular web flow (login / guest screen / join dialog). */
export function continueInBrowser(): void {
  const link = useLinkLanding.getState().link;
  if (!link) return;
  useLinkLanding.setState({ link: null });
  clearLinkAddressBar();
  handleDeepLink(link.url);
}

/**
 * The compact «Открыть в Calab» bar over the opened item (CBF-233): a signed-in web visitor came
 * through an outside content link; the item opens in the web app as before, and the bar offers the
 * desktop app — or, with the remembered «app» choice in effect, fires the deep link right away
 * (`auto`). A page reload (or a back/forward return) does not repeat the handoff — the loop rule
 * DEV-4947 set for the card; a fresh navigation (a link from a chat, the address bar) raises the
 * bar again, every time (the boards address sync keeps /t/<KEY> in the bar while the task is open,
 * so the navigation type, not the URL, tells the two apart).
 */
interface AppHandoffState {
  link: LinkLanding | null;
  /** The remembered «app» choice was in effect on arrival: fire without waiting for a click. */
  auto: boolean;
  /**
   * How the bar looks: `offer` — the full card proposing the app (no remembered choice, or «app»);
   * `fallback` — the small pill for someone who remembered «browser» (DEV-4947): out of the way,
   * but the way back to the app stays visible (Telegram's pattern: a big offer first, a small
   * «open in app» chip after the refusal).
   */
  mode: 'offer' | 'fallback';
}

export const useAppHandoff = create<AppHandoffState>()(() => ({ link: null, auto: false, mode: 'offer' }));

/**
 * Whether this page load is a fresh navigation (a link, the address bar), not a reload or a
 * back/forward return: only a fresh one may raise the bar (a reload would re-fire the deep link
 * right after the user left for the app — the DEV-4947 loop).
 */
function freshNavigation(): boolean {
  try {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    return !nav || nav.type === 'navigate';
  } catch {
    return true; // no Navigation API: rather offer than never
  }
}

/** Raises the bar for a content link (session.ts, after `skipsLanding` dropped the card). */
export function showAppHandoff(link: LinkLanding): boolean {
  if (nativeShell() || !freshNavigation()) return false; // the shell already is the app / a reload
  useAppHandoff.setState({ link, auto: rememberedChoice() === 'app', mode: rememberedChoice() === 'browser' ? 'fallback' : 'offer' });
  return true;
}

/** Closes the bar («Остаться в браузере», ×): the item stays open in the web app. */
export function dismissAppHandoff(): void {
  useAppHandoff.setState({ link: null, auto: false, mode: 'offer' });
}

/**
 * «Запомнить выбор» (DEV-4947) — a per-browser convenience, so localStorage. It sticks to
 * whichever primary action the visitor pressed with the box checked: «Открыть в Calab» → auto-try
 * the app again on the next link (as before); «Продолжить в браузере» → skip the card outright
 * (`showLinkLanding` above) until the choice expires. The two keys are mutually exclusive.
 */
const REMEMBER_APP_KEY = 'calab-open-links-in-app';
const REMEMBER_BROWSER_KEY = 'calab-open-links-in-browser';
const REMEMBER_BROWSER_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type RememberedChoice = 'app' | 'browser' | null;

/** What a previous visit remembered, if anything still in effect (the browser choice expires). */
export function rememberedChoice(): RememberedChoice {
  try {
    if (localStorage.getItem(REMEMBER_APP_KEY) === '1') return 'app';
    const at = localStorage.getItem(REMEMBER_BROWSER_KEY);
    if (at === null) return null;
    if (Date.now() - Number(at) < REMEMBER_BROWSER_TTL_MS) return 'browser';
    localStorage.removeItem(REMEMBER_BROWSER_KEY); // expired: stop carrying it around
    return null;
  } catch {
    return null;
  }
}

/** Sets (or, with `null`, clears) the remembered choice. Setting one key clears the other. */
export function setRememberedChoice(choice: RememberedChoice): void {
  try {
    if (choice === 'app') {
      localStorage.setItem(REMEMBER_APP_KEY, '1');
      localStorage.removeItem(REMEMBER_BROWSER_KEY);
    } else if (choice === 'browser') {
      localStorage.setItem(REMEMBER_BROWSER_KEY, String(Date.now()));
      localStorage.removeItem(REMEMBER_APP_KEY);
    } else {
      localStorage.removeItem(REMEMBER_APP_KEY);
      localStorage.removeItem(REMEMBER_BROWSER_KEY);
    }
  } catch {
    // storage blocked: the option just does not stick
  }
}
