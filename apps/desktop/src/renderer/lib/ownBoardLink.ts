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
 * CBF-238): the in-app wiki / canvas / Disk cards, and a /t/KEY or /b/ID link (the server answers
 * the task / board card; the origin may be an alias of the server, so only the path is checked).
 * Any other link is a plain clickable link: no OpenGraph card, no unfurl request.
 */
export function keepsCardWithoutPreview(inApp: boolean, url: string): boolean {
  if (inApp) return true;
  try {
    return /^\/(t|b)\/[^/]+\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}
