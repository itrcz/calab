import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { app, BrowserWindow, session, shell, type DownloadItem, type Session } from 'electron';
import log from 'electron-log/main';
import { safeFileName, numberedName } from '../shared/fileName';
import { ARCHIVE_TICKET_PATH, IPC, type DownloadArgs, type DownloadProgress } from '../shared/ipc';
import { currentServerUrl, getAccessToken } from './auth';

/**
 * Attachment downloads (security review 2026-09-26, M2): through Chromium's download manager
 * (session.downloadURL + `will-download`, with progress), and every saved file is marked as
 * downloaded from the Internet — `com.apple.quarantine` on macOS (Gatekeeper checks a
 * downloaded .app / .terminal / .fileloc on open) and the Mark-of-the-Web (`Zone.Identifier`,
 * zone 3) on Windows (SmartScreen / Office protected view). Electron's download manager does
 * not set these itself (verified on macOS: no xattr), so we do it right after completion.
 */

/** A free path in `dir` for a user-supplied name (shared/fileName.ts: `..`, CON, trailing dots…). */
export function uniquePath(dir: string, name: string): string {
  const safe = safeFileName(name);
  let p = join(dir, safe);
  for (let i = 1; existsSync(p); i++) p = join(dir, numberedName(safe, i));
  return p;
}

const run = promisify(execFile);

/** Marks a file as downloaded from `origin` (quarantine / Mark-of-the-Web). Never throws. */
export async function markFromInternet(path: string, origin: string): Promise<void> {
  try {
    if (process.platform === 'darwin') {
      // flags 0x0083 = quarantined + downloaded by a user agent; time in hex seconds.
      const value = `0083;${Math.floor(Date.now() / 1000).toString(16)};Calab;`;
      await run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, path], { timeout: 5000 });
    } else if (process.platform === 'win32') {
      writeFileSync(`${path}:Zone.Identifier`, `[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=${origin}\r\n`);
    }
  } catch (e) {
    log.warn('[download] could not mark the file as downloaded from the Internet', e);
  }
}

interface Pending {
  id: string;
  name: string;
  resolve: (path: string) => void;
  reject: (e: Error) => void;
}

/** Our downloads by URL; other downloads keep Chromium's default handling (marked on completion). */
const pending = new Map<string, Pending>();
let installedOn: Session | null = null;

function broadcast(p: DownloadProgress): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(IPC.filesProgress, p);
}

/** At most one progress message per download in this interval (the final state always goes). */
export const PROGRESS_INTERVAL_MS = 250;
/** How many finished downloads stay revealable. */
const REVEALABLE_MAX = 200;

/** Running downloads by id (cancel). */
const active = new Map<string, () => void>();
/** Cancelled before Chromium created the item: refused when it arrives. */
const cancelledEarly = new Set<string>();
/** Files this app saved, by download id: the only paths the renderer can have revealed. */
const revealable = new Map<string, string>();

/** True once, when the download `id` was cancelled before it started. */
export function takeCancelled(id: string): boolean {
  return cancelledEarly.delete(id);
}

export function cancelDownload(id: string): void {
  const cancel = active.get(id);
  if (cancel) cancel();
  else cancelledEarly.add(id);
}

/** Shows the file saved under `id` in Finder / Explorer; false when unknown, moved or deleted. */
export function revealDownload(id: string): boolean {
  const path = revealable.get(id);
  if (!path || !existsSync(path)) return false;
  shell.showItemInFolder(path);
  return true;
}

/** A download that failed before there was an item (the source refused it). */
export function reportDownloadFailed(id: string): void {
  cancelledEarly.delete(id);
  broadcast({ id, received: 0, total: 0, state: 'interrupted' });
}

/**
 * The one path of every download this app saves (files, Disk archives, mail attachments,
 * CBF-352): no save dialog, throttled progress to the windows, the Internet mark on the file.
 * Nothing is opened: the renderer offers «Показать в Finder» (revealDownload).
 */
export function trackDownload(item: DownloadItem, job: { id: string; path: string; origin: string }): Promise<string> {
  const { id, path } = job;
  item.setSavePath(path); // no save dialog
  let sent = 0;
  let broken = false;
  const report = (state: DownloadProgress['state']): void => broadcast({ id, received: item.getReceivedBytes(), total: item.getTotalBytes(), state });
  active.set(id, () => item.cancel());
  report('progressing');
  sent = Date.now();
  item.on('updated', (_ev, state) => {
    if (state === 'interrupted') {
      // Nothing resumes it: without this `done` never comes and the download looks alive forever.
      broken = true;
      item.cancel();
    } else if (Date.now() - sent >= PROGRESS_INTERVAL_MS) {
      sent = Date.now();
      report('progressing');
    }
  });
  return new Promise<string>((resolve, reject) => {
    item.once('done', (_ev, state) => {
      active.delete(id);
      const end = broken ? 'interrupted' : state;
      if (end !== 'completed') {
        log.warn('[download] not completed', end);
        report(end);
        reject(new Error(end === 'cancelled' ? 'cancelled' : 'download failed'));
        return;
      }
      void markFromInternet(path, job.origin).then(() => {
        revealable.delete(id);
        revealable.set(id, path);
        if (revealable.size > REVEALABLE_MAX) revealable.delete(revealable.keys().next().value ?? id);
        report('completed');
        resolve(path);
      });
    });
  });
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function onWillDownload(_e: Electron.Event, item: DownloadItem): void {
  const url = item.getURLChain()[0] ?? item.getURL();
  const job = pending.get(url);
  if (!job) {
    // Another download keeps Chromium's handling (a save dialog) — today the PDF viewer's own
    // «Скачать» / «Сохранить» (ADR-0103, a blob: of our page): the saved file is marked all the same.
    item.once('done', (_ev, state) => {
      const path = item.getSavePath();
      if (state === 'completed' && path) void markFromInternet(path, originOf(currentServerUrl()));
    });
    return;
  }
  pending.delete(url);
  if (takeCancelled(job.id)) {
    _e.preventDefault();
    job.reject(new Error('cancelled'));
    return;
  }
  trackDownload(item, { id: job.id, path: uniquePath(app.getPath('downloads'), job.name), origin: new URL(url).origin }).then(job.resolve, job.reject);
}

/** The `will-download` handler on `ses` (once; also installed lazily by downloadFile). */
export function installDownloadHandler(ses: Session): void {
  if (installedOn === ses) return;
  ses.on('will-download', onWillDownload);
  installedOn = ses;
}

/**
 * Saves an attachment into ~/Downloads (quarantined). Returns the saved path.
 * With `url` (CBF-343) a Disk archive ticket of the server instead: the ticket is the
 * credential, so no access token goes with it; anything but that path is refused.
 */
export async function downloadFile(args: DownloadArgs): Promise<string> {
  if (!/^[0-9a-f-]{36}$/i.test(args.fileId)) throw new Error('invalid file id');
  if (args.url !== undefined && !ARCHIVE_TICKET_PATH.test(args.url)) throw new Error('invalid download url');
  const ses = session.defaultSession;
  installDownloadHandler(ses);
  const token = args.url === undefined ? await getAccessToken() : null;
  // A per-request marker keeps concurrent downloads of the same file apart (a ticket is unique).
  const url = args.url !== undefined ? `${currentServerUrl()}${args.url}` : `${currentServerUrl()}/api/files/${args.fileId}?dl=${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return new Promise<string>((resolve, reject) => {
    pending.set(url, { id: args.downloadId ?? args.fileId, name: args.name, resolve, reject });
    ses.downloadURL(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    // Never leave a promise hanging if Chromium refuses to start the download.
    setTimeout(() => {
      if (!pending.delete(url)) return;
      takeCancelled(args.downloadId ?? args.fileId);
      reject(new Error('download did not start'));
    }, 30_000);
  });
}
