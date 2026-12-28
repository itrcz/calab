import { MAIL_ATTACHMENT_URL } from '../../shared/mail';
import type { DownloadProgress } from '../../shared/ipc';
import { t } from '../i18n';
import { log } from '../lib/log';
import { platform } from '../platform';
import { useDownloads } from '../stores/downloads';
import { useSession } from '../stores/session';
import { toast, useToasts } from '../stores/toasts';

/**
 * Every «Скачать» goes through here (CBF-352, docs/08 «Скачивание»). Desktop: a row with progress
 * from the press to the end, then a message with «Показать в Finder» — nothing opens by itself.
 * Web: the browser shows its own downloads; only the old «сохранён» message.
 */

/** «Готово» stays longer than a usual toast: it carries the only way to the file from here. */
export const DONE_TOAST_MS = 12_000;

let seq = 0;
let listening = false;

function listen(): void {
  if (listening) return;
  listening = true;
  platform.files.onProgress(onDownloadProgress);
}

export function onDownloadProgress(p: DownloadProgress): void {
  if (p.state === 'progressing') useDownloads.getState().progress(p.id, p.received, p.total);
  else finishDownload(p.id, p.state);
}

/** Ends a row with its message. Only the first call for an id counts (main's event, then the promise). */
export function finishDownload(id: string, state: 'completed' | 'cancelled' | 'interrupted'): void {
  const d = useDownloads.getState().byId[id];
  if (!d) return;
  useDownloads.getState().remove(id);
  if (state === 'cancelled') toast.info(t('downloads.cancelled', { name: d.name }));
  else if (state === 'interrupted') toast.error(t('downloads.failed', { name: d.name }));
  else {
    const mac = useSession.getState().appInfo?.platform === 'darwin';
    const run = (): void =>
      void platform.files.reveal(id).then((ok) => {
        if (!ok) toast.error(t('downloads.gone'));
      });
    useToasts.getState().push('success', t('chat.downloaded', { name: d.name }), { label: t(mac ? 'downloads.showInFinder' : 'downloads.showInFolder'), run }, DONE_TOAST_MS);
  }
}

/** The row's «×». */
export function cancelDownload(id: string): void {
  void platform.files.cancel(id);
  finishDownload(id, 'cancelled');
}

const ended = (e: unknown): 'cancelled' | 'interrupted' => (e instanceof Error && e.message.includes('cancelled') ? 'cancelled' : 'interrupted');

/** A chat / task / Disk file (`GET /api/files/{id}`). */
export function saveFile(fileId: string, name: string): void {
  if (platform.kind !== 'electron') {
    void platform.files.download({ fileId, name }).then(
      () => toast.success(t('chat.downloaded', { name })),
      (e: unknown) => toast.fail(e, t('err.ctx.download')),
    );
    return;
  }
  listen();
  const id = `file:${fileId}#${++seq}`;
  if (!useDownloads.getState().add(id, `file:${fileId}`, name)) return;
  void platform.files.download({ fileId, name, downloadId: id }).then(
    () => finishDownload(id, 'completed'),
    (e: unknown) => {
      log.warn('download failed', e);
      finishDownload(id, ended(e));
    },
  );
}

/**
 * A Disk archive (CBF-343): `ticket` asks the server for a one-time URL; the row is up before it
 * answers. A refused ticket rejects (the caller words it), the download itself is handled here.
 */
export async function saveArchive(key: string, label: string, ticket: () => Promise<{ name: string; url: string }>): Promise<void> {
  const fileId = crypto.randomUUID();
  if (platform.kind !== 'electron') {
    const tk = await ticket();
    await platform.files.download({ fileId, name: tk.name, url: tk.url });
    return;
  }
  listen();
  const id = `archive:${fileId}`;
  if (!useDownloads.getState().add(id, `archive:${key}`, label)) return;
  let tk: { name: string; url: string };
  try {
    tk = await ticket();
  } catch (e) {
    useDownloads.getState().remove(id);
    throw e;
  }
  // Cancelled while the server was checking the folder.
  if (!useDownloads.getState().byId[id]) return;
  useDownloads.getState().rename(id, tk.name);
  try {
    await platform.files.download({ fileId, name: tk.name, url: tk.url, downloadId: id });
    finishDownload(id, 'completed');
  } catch (e) {
    log.warn('download failed', e);
    finishDownload(id, ended(e));
  }
}

/**
 * The press on a mail attachment: main starts the download itself (frameGuard), this only puts up
 * the row under the id main reports with. False: it is already downloading (drop the press).
 */
export function trackMailDownload(url: string, name: string): boolean {
  // The mock's data: URL and the web have no main process behind them.
  if (platform.kind !== 'electron' || !url.startsWith(MAIL_ATTACHMENT_URL)) return true;
  listen();
  const id = url.split(/[?#]/)[0] ?? url;
  return useDownloads.getState().add(id, id, name);
}
