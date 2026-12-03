import { classifyLink } from '../../shared/ownLink';

/**
 * Whether `url` is this server's task / board link (`/t/<KEY-N>`, `/b/<id>` on the server's or the
 * web client's origin): 'task' / 'board', else null. Pure (tests).
 */
export function ownBoardLink(url: string, serverUrl: string, webOrigin = typeof location !== 'undefined' ? location.origin : ''): 'task' | 'board' | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const origins = [serverUrl, webOrigin].map((s) => {
    try {
      return s ? new URL(s).origin : '';
    } catch {
      return '';
    }
  });
  if (!origins.includes(u.origin)) return null;
  const m = /^\/(t|b)\/[^/]+\/?$/.exec(u.pathname);
  return m ? (m[1] === 't' ? 'task' : 'board') : null;
}

/**
 * Whether a message's first link still gets a card where web previews are off (task comments,
 * CBF-238): the in-app wiki / canvas / Disk cards, and a /t/KEY or /b/ID link on one of our origins
 * (`origins`: services/links linkOrigins — the server, the web origin and the deployment's aliases,
 * the same rule the chat uses to open a link in the app). A look-alike path on another host is a
 * plain link. Any other link is a plain clickable link: no OpenGraph card, no unfurl request.
 */
export function keepsCardWithoutPreview(inApp: boolean, url: string, origins: readonly string[]): boolean {
  if (inApp) return true;
  const c = classifyLink(url, origins);
  return c.kind === 'app' && /^\/(t|b)\/[^/]+\/?$/.test(c.path);
}
