import { platform } from '../platform';
import { setTitleUnread } from './pageTitle';
import { useSession } from '../stores/session';
import { badgeCount, useRooms } from '../stores/rooms';
import { unreadThreadsTotal, useThreads } from '../stores/threads';

let started = false;
let shown = -1;

/**
 * The app badge (docs/09 item 22): Dock / taskbar / tray and the window title show mentions of
 * me + unread DM messages (stores/rooms.ts badgeCount), not every unread message, plus unread
 * followed threads (ADR-0192 §5, as the server's push badge). Recomputed on every rooms-store change
 * and on a change of the threads' counts; reading a room / a thread clears its share.
 */
export function startAppBadge(): void {
  if (started) return;
  started = true;
  const apply = (force = false): void => {
    // Do not overwrite an APNs count with an empty store while READY is loading.
    if (platform.notifications?.setBadge && !useSession.getState().ready) return;
    const n = badgeCount(useRooms.getState()) + unreadThreadsTotal(useThreads.getState());
    if (n === shown && !force) return;
    shown = n;
    platform.app.setBadge(n);
    setTitleUnread(n);
  };
  apply();
  useRooms.subscribe(() => apply());
  useThreads.subscribe((s, prev) => {
    if (s.unreadByScope !== prev.unreadByScope) apply();
  });
  useSession.subscribe((s, previous) => { if (s.ready && !previous.ready) apply(true); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') apply(true);
  });
}
