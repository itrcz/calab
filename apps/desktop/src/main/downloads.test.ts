import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DownloadItem } from 'electron';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC, type DownloadProgress } from '../shared/ipc';

const sent: DownloadProgress[] = [];
const showItemInFolder = vi.fn();
vi.mock('electron', () => ({
  app: {},
  session: {},
  shell: { showItemInFolder },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (ch: string, p: DownloadProgress) => ch === IPC.filesProgress && sent.push(p) } }] },
}));
vi.mock('electron-log/main', () => ({ default: { warn: vi.fn(), info: vi.fn() } }));
vi.mock('./auth', () => ({ currentServerUrl: () => '', getAccessToken: () => Promise.resolve('') }));
vi.mock('node:child_process', () => ({ execFile: (...a: unknown[]) => (a.at(-1) as (e: null, r: object) => void)(null, {}) }));

const { cancelDownload, PROGRESS_INTERVAL_MS, revealDownload, takeCancelled, trackDownload } = await import('./downloads');

const dir = mkdtempSync(join(tmpdir(), 'calaba-dl-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

class Item extends EventEmitter {
  received = 0;
  setSavePath = vi.fn();
  getReceivedBytes = (): number => this.received;
  getTotalBytes = (): number => 100;
  cancel = vi.fn(() => void this.emit('done', {}, 'cancelled'));
}
const start = (id: string, path = join(dir, id)): { item: Item; done: Promise<string> } => {
  const item = new Item();
  return { item, done: trackDownload(item as unknown as DownloadItem, { id, path, origin: 'https://x' }) };
};

beforeEach(() => {
  sent.length = 0;
  showItemInFolder.mockClear();
});

describe('trackDownload', () => {
  it('throttles progress, opens nothing, reveals only what it saved', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const path = join(dir, 'ok');
    writeFileSync(path, 'x');
    const { item, done } = start('ok', path);
    for (let i = 0; i < 20; i++) item.emit('updated', {}, 'progressing');
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(PROGRESS_INTERVAL_MS);
    item.emit('updated', {}, 'progressing');
    expect(sent).toHaveLength(2);
    expect(revealDownload('ok')).toBe(false);
    item.emit('done', {}, 'completed');
    await expect(done).resolves.toBe(path);
    expect(sent.at(-1)?.state).toBe('completed');
    expect(showItemInFolder).not.toHaveBeenCalled();
    expect(revealDownload('ok')).toBe(true);
    expect(showItemInFolder).toHaveBeenCalledWith(path);
    expect(revealDownload(path)).toBe(false);
    rmSync(path);
    expect(revealDownload('ok')).toBe(false);
    vi.useRealTimers();
  });

  it('an interrupted item is ended and reported as such', async () => {
    const { item, done } = start('broken');
    item.emit('updated', {}, 'interrupted');
    await expect(done).rejects.toThrow('download failed');
    expect(sent.at(-1)?.state).toBe('interrupted');
  });

  it('cancel: a running one, and one cancelled before its item arrived', async () => {
    const { done } = start('run');
    cancelDownload('run');
    await expect(done).rejects.toThrow('cancelled');
    cancelDownload('early');
    expect(takeCancelled('early')).toBe(true);
    expect(takeCancelled('early')).toBe(false);
  });
});
