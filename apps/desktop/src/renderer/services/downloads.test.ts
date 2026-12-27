import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadArgs } from '../../shared/ipc';

const download = vi.fn<(a: DownloadArgs) => Promise<string>>();
const reveal = vi.fn((_id: string) => Promise.resolve(true));
const cancel = vi.fn((_id: string) => Promise.resolve());
vi.mock('../platform', () => ({ platform: { kind: 'electron', files: { download, reveal, cancel, onProgress: () => () => undefined }, app: { log: () => undefined } } }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });

const { cancelDownload, onDownloadProgress, saveArchive, saveFile, trackMailDownload } = await import('./downloads');
const { useDownloads } = await import('../stores/downloads');
const { useToasts } = await import('../stores/toasts');

const rows = (): string[] => useDownloads.getState().order.map((id) => useDownloads.getState().byId[id]?.name ?? '');
const toasts = (): string[] => useToasts.getState().items.map((x) => x.text);
const pending = (): Promise<string> => new Promise<string>(() => undefined);

beforeEach(() => {
  useDownloads.setState({ byId: {}, order: [] });
  useToasts.setState({ items: [] });
  download.mockReset().mockImplementation(pending);
  reveal.mockClear();
  cancel.mockClear();
});

describe('downloads', () => {
  it('a row from the press; a second press starts nothing', () => {
    saveFile('f', 'a.pdf');
    saveFile('f', 'a.pdf');
    expect(download).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['a.pdf']);
  });

  it('completion: one toast, its button reveals by the download id (no path, nothing opens by itself)', () => {
    saveFile('f', 'a.pdf');
    const id = download.mock.calls[0]?.[0].downloadId ?? '';
    onDownloadProgress({ id, received: 10, total: 10, state: 'completed' });
    onDownloadProgress({ id, received: 10, total: 10, state: 'completed' });
    expect(rows()).toEqual([]);
    expect(toasts()).toHaveLength(1);
    expect(reveal).not.toHaveBeenCalled();
    useToasts.getState().items[0]?.action?.run();
    expect(reveal).toHaveBeenCalledWith(id);
  });

  it('a failure and a cancel are said', async () => {
    download.mockImplementation(() => Promise.reject(new Error('download did not start')));
    saveFile('f', 'a.pdf');
    await vi.waitFor(() => expect(toasts()).toEqual([expect.stringContaining('a.pdf')]));
    expect(useToasts.getState().items[0]?.kind).toBe('error');
    download.mockImplementation(pending);
    saveFile('g', 'b.pdf');
    const id = useDownloads.getState().order[0] ?? '';
    cancelDownload(id);
    expect(cancel).toHaveBeenCalledWith(id);
    expect(rows()).toEqual([]);
    expect(useToasts.getState().items.at(-1)?.kind).toBe('info');
  });

  it('an archive: the row is up while the server prepares it; cancelled then, nothing is downloaded', async () => {
    let answer: (tk: { name: string; url: string }) => void = () => undefined;
    const run = saveArchive('ws:1', 'Дизайн', () => new Promise((r) => (answer = r)));
    expect(rows()).toEqual(['Дизайн']);
    cancelDownload(useDownloads.getState().order[0] ?? '');
    answer({ name: 'Дизайн.zip', url: '/api/disk/archive/x' });
    await run;
    expect(download).not.toHaveBeenCalled();
  });

  it('a refused archive leaves no row', async () => {
    await expect(saveArchive('ws:1', 'Дизайн', () => Promise.reject(new Error('too big')))).rejects.toThrow('too big');
    expect(rows()).toEqual([]);
  });

  it('a mail attachment: the row under its URL, a second press dropped', () => {
    const url = 'calaba-mail://attachment/m/a';
    expect(trackMailDownload(url, 'x.zip')).toBe(true);
    expect(trackMailDownload(url, 'x.zip')).toBe(false);
    onDownloadProgress({ id: url, received: 1, total: 1, state: 'completed' });
    expect(rows()).toEqual([]);
    expect(trackMailDownload('data:text/plain,1', 'y')).toBe(true);
    expect(rows()).toEqual([]);
  });
});
