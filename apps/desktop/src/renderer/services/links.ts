import { openRoomLink } from '../features/people/roomLink';
import { HOME } from '../stores/dms';
import { setPendingInvite } from '../stores/invite';
import { useSession } from '../stores/session';
import { useUi } from '../stores/ui';
import { parseMailLink } from '../features/mail/mailLink';
import { parsePlansLink } from '../lib/billing/planLink';
import { wikiPageIdOf } from '@calaba/wiki-doc/links';
import { classifyLink, ownOrigins } from '../../shared/ownLink';

/**
 * Invite links: `https://<server>/join/<code>` (shareable: opens the web client, and the
 * desktop app accepts it pasted or via the join dialog), the `calab://join/<code>` deep
 * link (legacy `calaba://` too), or the bare code. → join dialog (after login if needed).
 *
 * Shared links are ALWAYS https (docs/09 #53): the web page `/join/<code>` / `/r/<code>` offers
 * «Открыть в Calab» itself; `calab://` stays an internal mechanism, never copied or shown.
 */
const CODE = '([A-Za-z0-9_-]{4,64})';
/** Deep-link schemes: `calab://`, and `calaba://` from before the rename (docs/10). */
const SCHEME = 'calaba?';

export function parseInviteCode(input: string): string | null {
  const s = input.trim();
  const m =
    new RegExp(`^${SCHEME}://join/${CODE}/?$`).exec(s) ??
    new RegExp(`^https?://[^/\\s]+/join/${CODE}/?(?:[?#].*)?$`).exec(s) ??
    new RegExp(`^${CODE}$`).exec(s);
  return m?.[1] ?? null;
}

const HTTP_ORIGIN = /^https?:\/\/[^/\s]+/i;

/**
 * The base for shared links: the session's server, else the configured server (settings), else
 * — on the web — the page's own origin (same origin as the API, ADR-0015). null = nothing to
 * build an https link from (never falls back to a deep link).
 */
export function shareOrigin(serverUrl: string): string | null {
  const web = import.meta.env.VITE_PLATFORM === 'web' && typeof location !== 'undefined' ? location.origin : '';
  for (const c of [serverUrl, useSession.getState().settings?.serverUrl ?? '', web]) {
    const o = c.trim().replace(/\/+$/, '');
    if (HTTP_ORIGIN.test(o)) {
      // Content URLs use URL.href; compare them against the same canonical origin.
      try { return new URL(o).origin; } catch { /* Try the next configured origin. */ }
    }
  }
  return null;
}

/** The shareable https link for an invite code on this server (null: no server known). */
export function inviteUrl(serverUrl: string, code: string): string | null {
  const origin = shareOrigin(serverUrl);
  return origin ? `${origin}/join/${code}` : null;
}

/** The made-up code in the join field's placeholder (a valid code shape, never a real invite). */
export const INVITE_EXAMPLE_CODE = 'AbC123xYz';

/**
 * Placeholder for the «join a workspace» field: a real-looking link on this server
 * (`https://<server>/join/AbC123xYz`; on the web the page's origin), else the bare example code.
 */
export function joinPlaceholder(serverUrl: string): string {
  return inviteUrl(serverUrl, INVITE_EXAMPLE_CODE) ?? INVITE_EXAMPLE_CODE;
}

/**
 * Room links (ADR-0016): `https://<server>/r/<code>` or the `calab://r/<code>` deep link. No bare
 * codes: a bare code is a workspace invite.
 */
export function parseRoomInviteCode(input: string): string | null {
  const s = input.trim();
  const m = new RegExp(`^${SCHEME}://r/${CODE}/?$`).exec(s) ?? new RegExp(`^https?://[^/\\s]+/r/${CODE}/?(?:[?#].*)?$`).exec(s);
  return m?.[1] ?? null;
}

/** The shareable https link for a room invite code on this server (null: no server known). */
export function roomInviteUrl(serverUrl: string, code: string): string | null {
  const origin = shareOrigin(serverUrl);
  return origin ? `${origin}/r/${code}` : null;
}

/**
 * DM links (ADR-0020): `calab://dm/<room id>` and `https://<server>/dm/<room id>` (web). Only
 * the participants can open one; for anyone else it is just an unknown room.
 */
export function parseDmLink(input: string): string | null {
  const s = input.trim();
  const ID = '([0-9a-fA-F-]{36})';
  const m = new RegExp(`^${SCHEME}://dm/${ID}/?$`).exec(s) ?? new RegExp(`^https?://[^/\\s]+/dm/${ID}/?(?:[?#].*)?$`).exec(s);
  return m?.[1]?.toLowerCase() ?? null;
}

/** Opens «Личные» on that DM (it shows once READY has the DM; before sign-in it waits for it). */
function openDmLink(roomId: string): void {
  useUi.getState().openRoom(HOME, roomId);
  // Not a DM of this user (someone else's link): a clear error once READY is in (services/dms.ts).
  // Loaded lazily: links.ts stays free of the API / platform graph (link landing, tests).
  void import('./dms').then((m) => m.checkDmLink(roomId)).catch(() => undefined);
  // Web: the address bar had /dm/<id>; the app does not route by URL (a reload would come back here).
  if (import.meta.env.VITE_PLATFORM === 'web' && typeof location !== 'undefined' && location.pathname.startsWith('/dm/')) {
    try {
      history.replaceState(null, '', '/');
    } catch {
      // not fatal
    }
  }
}

/**
 * Meeting links (ADR-0038): `https://<server>/e/<id>` (the invitation mail) and `calab://e/<id>`.
 * The answer page of external attendees (`/e/<id>/rsvp?t=…`) is not this link.
 */
export function parseEventLink(input: string): string | null {
  const s = input.trim();
  const ID = '([0-9a-fA-F-]{36})';
  const m = new RegExp(`^${SCHEME}://e/${ID}/?$`).exec(s) ?? new RegExp(`^https?://[^/\\s]+/e/${ID}/?(?:[?#].*)?$`).exec(s);
  return m?.[1]?.toLowerCase() ?? null;
}

/** lib/newTab.ts PROJECT_PARAM, kept literal: links.ts stays free of the boards store graph. */
const PROJECT_PARAM = 'project';

/**
 * Board and task links (ADR-0042 §5): `https://<server>/b/<board id>`, `/t/<KEY-N>` and the
 * `calab://` forms. A board's web address may name a project of it (`?project=<id>`,
 * lib/newTab.ts projectPath): its screen opens instead of the board.
 */
export function parseBoardLink(input: string): { kind: 'board' | 'task'; id: string; project?: string } | null {
  const s = input.trim();
  const ID = '([0-9a-fA-F-]{36})';
  const KEY = '([A-Za-z][A-Za-z0-9]{1,5}-[0-9]{1,9})';
  const b = new RegExp(`^${SCHEME}://b/${ID}/?$`).exec(s) ?? new RegExp(`^https?://[^/\\s]+/b/${ID}/?(?:[?#].*)?$`).exec(s);
  if (b?.[1]) {
    const project = new RegExp(`[?&]${PROJECT_PARAM}=${ID}(?:[&#]|$)`).exec(s)?.[1];
    return project ? { kind: 'board', id: b[1].toLowerCase(), project: project.toLowerCase() } : { kind: 'board', id: b[1].toLowerCase() };
  }
  const k = new RegExp(`^${SCHEME}://t/${KEY}/?$`).exec(s) ?? new RegExp(`^https?://[^/\\s]+/t/${KEY}/?(?:[?#].*)?$`).exec(s);
  if (k?.[1]) return { kind: 'task', id: k[1].toUpperCase() };
  return null;
}

/**
 * Message links (the «задача из сообщения» description, ADR-0042): `https://<server>/m/<room id>/
 * <message id>` and `calab://m/…` — the room opens scrolled to the message. A thread reply
 * (ADR-0192 §3) is `/m/<room>/<root>?thread=<reply>` (`thread=<root>`: the whole thread): the path
 * names the root, so a reader of the path alone lands on the root; `thread` is that reply.
 */
export function parseMessageLink(input: string): { roomId: string; messageId: string; thread?: string } | null {
  const s = input.trim();
  const ID = '([0-9a-fA-F-]{36})';
  const m =
    new RegExp(`^${SCHEME}://m/${ID}/${ID}/?(?:\\?thread=${ID})?$`).exec(s) ?? new RegExp(`^https?://[^/\\s]+/m/${ID}/${ID}/?(?:[?#].*)?$`).exec(s);
  if (!m?.[1] || !m[2]) return null;
  const out = { roomId: m[1].toLowerCase(), messageId: m[2].toLowerCase() };
  const thread = m[3] ?? new RegExp(`^[^?#]*\\?(?:[^#]*&)?thread=${ID}(?:[&#]|$)`).exec(s)?.[1];
  return thread ? { ...out, thread: thread.toLowerCase() } : out;
}

/**
 * The shareable link of a message on this server (null: no server known) — the one place the
 * client builds it, the form of the server's `msglink` (ADR-0192 §3): a reply outside the feed
 * (`threadRootId` set) goes through its thread, `/m/<room>/<root>?thread=<reply>`.
 */
export function messageUrl(roomId: string, messageId: string, threadRootId = ''): string | null {
  const origin = shareOrigin('');
  if (!origin) return null;
  return threadRootId ? `${origin}/m/${roomId}/${threadRootId}?thread=${messageId}` : `${origin}/m/${roomId}/${messageId}`;
}

/**
 * Wiki page links (owner 14.10): `https://<server>/wiki/<page id>` and `calab://wiki/<page id>` —
 * the wiki section opens on the page (its workspace switched to); no access → «Страница недоступна».
 */
export function parseWikiLink(input: string): string | null {
  const s = input.trim();
  const m = new RegExp(`^${SCHEME}://wiki/([0-9a-fA-F-]{36})/?$`).exec(s);
  if (m?.[1]) return wikiPageIdOf(`/wiki/${m[1]}`);
  return /^https?:\/\//i.test(s) ? wikiPageIdOf(s) : null;
}

/** The shareable address of a wiki page on this server (null: no server known). */
export function wikiPageUrl(pageId: string): string | null {
  const origin = shareOrigin('');
  return origin ? `${origin}/wiki/${pageId}` : null;
}

/** A wiki page link of this server (the chat's card, a paste into a page); null for any other URL. */
export function ownWikiPageId(href: string): string | null {
  return isOwnOrigin(href) ? parseWikiLink(href) : null;
}

/**
 * Canvas links (owner 23.10): `https://<server>/canvas/<item id>` and `calab://canvas/<item id>` —
 * the Canvas section opens on the board; no access → «Холст удалён или недоступен». (`/c/<code>` is
 * the public view-only page, not this.)
 */
export function parseCanvasLink(input: string): string | null {
  const s = input.trim();
  const ID = '([0-9a-fA-F-]{36})';
  const m = new RegExp(`^${SCHEME}://canvas/${ID}/?$`).exec(s) ?? new RegExp(`^https?://[^/\\s]+/canvas/${ID}/?(?:[?#].*)?$`).exec(s);
  return m?.[1]?.toLowerCase() ?? null;
}

/** The shareable address of a canvas on this server (null: no server known). */
export function canvasUrl(itemId: string): string | null {
  const origin = shareOrigin('');
  return origin ? `${origin}/canvas/${itemId}` : null;
}

/** A canvas link of this server (the chat's card); null for any other URL. */
export function ownCanvasId(href: string): string | null {
  return isOwnOrigin(href) ? parseCanvasLink(href) : null;
}

/**
 * Disk item links (CBF-20): `https://<server>/disk/<item id>` and `calab://disk/<item id>` — the
 * Disk opens at the item's folder with its card; no access → «Файл больше недоступен».
 */
export function parseDiskLink(input: string): string | null {
  const s = input.trim();
  const ID = '([0-9a-fA-F-]{36})';
  const m = new RegExp(`^${SCHEME}://disk/${ID}/?$`).exec(s) ?? new RegExp(`^https?://[^/\\s]+/disk/${ID}/?(?:[?#].*)?$`).exec(s);
  return m?.[1]?.toLowerCase() ?? null;
}

/** The shareable address of a Disk item on this server (null: no server known). */
export function diskItemUrl(itemId: string): string | null {
  const origin = shareOrigin('');
  return origin ? `${origin}/disk/${itemId}` : null;
}

/** A Disk item link of this server (the chat's chip); null for any other URL. */
export function ownDiskItemId(href: string): string | null {
  return isOwnOrigin(href) ? parseDiskLink(href) : null;
}

/**
 * Our origins (shared/ownLink.ts ownOrigins): the session's server, the configured one, on the web the
 * page's origin — and, for them, the deployment's app origins (app.calab.io and its aliases).
 */
export function linkOrigins(): string[] {
  const st = useSession.getState();
  const web = import.meta.env.VITE_PLATFORM === 'web' && typeof location !== 'undefined' ? location.origin : '';
  return ownOrigins([st.serverUrl, st.settings?.serverUrl ?? '', web], st.appInfo?.appOrigins ?? []);
}

/** `href` is an http(s) link to one of our origins (any path). */
function isOwnOrigin(href: string): boolean {
  const kind = classifyLink(href, linkOrigins()).kind;
  return kind === 'app' || kind === 'own-page';
}

/**
 * A clicked link (message text, link cards, wiki, Disk): an in-app route of our server (shared/ownLink.ts
 * classifyLink — /t/, /b/, /m/, /r/, /join/, /dm/, /e/, /wiki/, /canvas/, /disk/, /plans, on any of our
 * origins) opens in the app instead of the browser. False = not ours (the caller opens it outside).
 */
export function openOwnLink(href: string): boolean {
  const c = classifyLink(href, linkOrigins());
  if (c.kind !== 'app') return false;
  handleDeepLink(c.deepLink);
  return true;
}

export function handleDeepLink(url: string): void {
  // Mail links (ADR-0088 §12): `calab://mail/<payload>` carries a password — parsed here, never
  // logged; the section and its form are loaded lazily (desktop only, a no-op elsewhere).
  const mail = parseMailLink(url);
  if (mail) {
    void import('../features/mail/links').then((m) => m.openMailLink(mail)).catch(() => undefined);
    return;
  }
  const plans = parsePlansLink(url);
  if (plans) {
    // The landing's «Купить» (/plans?plan=team|business); lazy, like the other links.
    void import('./plansLink').then((m) => m.openPlansLink(plans.plan)).catch(() => undefined);
    return;
  }
  const msg = parseMessageLink(url);
  if (msg) {
    void import('./messageLink').then((m) => m.openMessageLink(msg.roomId, msg.messageId, msg.thread)).catch(() => undefined);
    return;
  }
  const disk = parseDiskLink(url);
  if (disk) {
    // Loaded lazily, like the wiki: links.ts stays free of the API / platform graph.
    void import('./diskLink').then((m) => m.openDiskLink(disk)).catch(() => undefined);
    return;
  }
  const wiki = parseWikiLink(url);
  if (wiki) {
    // Loaded lazily, like the boards: links.ts stays free of the API / platform graph.
    void import('./wiki').then((m) => m.openWikiLink(wiki)).catch(() => undefined);
    return;
  }
  const canvas = parseCanvasLink(url);
  if (canvas) {
    // Loaded lazily, like the wiki: links.ts stays free of the API / platform graph.
    void import('./canvasLink').then((m) => m.openCanvasLink(canvas)).catch(() => undefined);
    return;
  }
  const board = parseBoardLink(url);
  if (board) {
    // Loaded lazily, like the calendar: links.ts stays free of the API / platform graph.
    void import('./boards').then((m) => m.openBoardLink(board.kind, board.id, board.project)).catch(() => undefined);
    return;
  }
  const ev = parseEventLink(url);
  if (ev) {
    // Loaded lazily, like the DM check: links.ts stays free of the API / platform graph.
    void import('./calendar').then((m) => m.openEventLink(ev)).catch(() => undefined);
    return;
  }
  const dm = parseDmLink(url);
  if (dm) {
    openDmLink(dm);
    return;
  }
  const room = parseRoomInviteCode(url);
  if (room) {
    openRoomLink(room);
    return;
  }
  const code = parseInviteCode(url);
  if (!code) return;
  if (useSession.getState().status === 'authed') useUi.getState().openDialog({ kind: 'join-workspace', code });
  else setPendingInvite(code);
}

export { takePendingInvite } from '../stores/invite';
