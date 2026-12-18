import { create } from '@bufbuild/protobuf';
import { DiskItemResponseSchema, DiskItemSchema } from '@calaba/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api/client';
import { uploadInto } from '../lib/api/endpoints';
import { FolderReadError, type FolderTree } from '../lib/diskTree';
import { useDisk, useDiskUploads } from '../stores/disk';
import { diskApi, uploadFiles, uploadFolder, uploadPicked } from './disk';

vi.mock('../platform', () => ({
  platform: {
    kind: 'web',
    app: { log: () => undefined, attention: () => undefined },
  },
}));
vi.mock('../components/Confirm', () => ({ confirmAction: vi.fn() }));
vi.mock('../lib/api/endpoints', async (orig) => ({
  ...(await orig<typeof import('../lib/api/endpoints')>()),
  uploadInto: vi.fn(),
}));

const item = (id: string, parentId = '') => create(DiskItemSchema, { id, workspaceId: 'w', parentId, name: id });
const folder = (id: string, name: string, parentId: string) =>
  create(DiskItemResponseSchema, {
    item: create(DiskItemSchema, { id, workspaceId: 'w', parentId, name }),
  });

const tree = (names: string[], dirs: string[][] = []): FolderTree => ({
  name: 'R',
  dirs,
  files: names.map((n) => {
    const parts = n.split('/');
    const base = parts[parts.length - 1] ?? n;
    return {
      dir: ['R', ...parts.slice(0, -1)],
      name: base,
      read: () => Promise.resolve(new File(['x'], base)),
    };
  }),
});

const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};
const uploaded = (): ReturnType<typeof vi.fn> => uploadInto as unknown as ReturnType<typeof vi.fn>;

describe('folder upload (CBF-328)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    uploaded().mockReset();
    useDisk.setState({ items: {}, lists: {}, load: {}, usage: {}, paths: {} });
    useDiskUploads.setState({ byId: {}, order: [] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('creates folders parents first and uploads each file into its own folder, in one row', async () => {
    const calls: string[] = [];
    vi.spyOn(diskApi, 'createFolder').mockImplementation((_ws, parent, name) => {
      calls.push(`mk ${parent || '/'}:${name}`);
      return Promise.resolve(folder(`id-${name}`, name, parent) as never);
    });
    uploaded().mockImplementation((path: string, _s: unknown, _p: unknown, _f: Blob, name: string) => {
      calls.push(`up ${path.split('parent=')[1] ?? ''}:${name}`);
      return { promise: Promise.resolve(item(name)), abort: () => undefined };
    });
    uploadFolder('w', 'cur', 'R', () =>
      Promise.resolve(
        tree(
          ['a.txt', 'sub/b.txt', 'sub/deep/c.txt'],
          [
            ['R', 'sub'],
            ['R', 'sub', 'deep'],
          ],
        ),
      ),
    );
    expect(useDiskUploads.getState().order).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(calls.filter((c) => c.startsWith('mk'))).toEqual(['mk cur:R', 'mk id-R:sub', 'mk id-sub:deep']);
    // Every folder exists before the first file goes up.
    expect(calls.findIndex((c) => c.startsWith('up'))).toBe(3);
    expect(calls.filter((c) => c.startsWith('up')).sort()).toEqual(['up id-R:a.txt', 'up id-deep:c.txt', 'up id-sub:b.txt']);
    expect(useDiskUploads.getState().order).toEqual([]);
  });

  it('a taken folder name is not merged: the server «(2)» folder receives the files', async () => {
    vi.spyOn(diskApi, 'createFolder').mockResolvedValue(folder('new-id', 'R (2)', 'cur'));
    const seen: string[] = [];
    uploaded().mockImplementation((path: string) => {
      seen.push(path);
      return { promise: Promise.resolve(item('f')), abort: () => undefined };
    });
    uploadFolder('w', 'cur', 'R', () => Promise.resolve(tree(['a.txt'])));
    await vi.advanceTimersByTimeAsync(50);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('parent=new-id');
    expect(useDisk.getState().items['new-id']?.name).toBe('R (2)');
  });

  it('a 429 on folder creation waits Retry-After and does not fail', async () => {
    const mk = vi
      .spyOn(diskApi, 'createFolder')
      .mockRejectedValueOnce(
        new ApiError('ERROR_CODE_RATE_LIMITED', 'slow', 429, undefined, {
          retryAfter: 5,
        }),
      )
      .mockResolvedValue(folder('id', 'R', ''));
    uploaded().mockReturnValue({
      promise: Promise.resolve(item('f')),
      abort: () => undefined,
    });
    uploadFolder('w', '', 'R', () => Promise.resolve(tree(['a.txt'])));
    await settle();
    const id = useDiskUploads.getState().order[0] ?? '';
    expect(useDiskUploads.getState().byId[id]?.waiting).toBe(true);
    expect(mk).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_600);
    expect(mk).toHaveBeenCalledTimes(2);
    expect(useDiskUploads.getState().order).toEqual([]);
  });

  it('keeps at most 3 uploads in flight for hundreds of files', async () => {
    vi.spyOn(diskApi, 'createFolder').mockResolvedValue(folder('id', 'R', ''));
    let live = 0;
    let peak = 0;
    uploaded().mockImplementation(() => {
      live++;
      peak = Math.max(peak, live);
      return {
        promise: new Promise((resolve) =>
          setTimeout(() => {
            live--;
            resolve(item('f'));
          }, 10),
        ),
        abort: () => undefined,
      };
    });
    uploadFolder('w', '', 'R', () => Promise.resolve(tree(Array.from({ length: 200 }, (_, i) => `f${i}.txt`))));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(uploaded()).toHaveBeenCalledTimes(200);
    expect(peak).toBeLessThanOrEqual(3);
    expect(useDiskUploads.getState().order).toEqual([]);
  });

  it('a refused file leaves one row with «n из total» and the first reason; the others still go up', async () => {
    vi.spyOn(diskApi, 'createFolder').mockResolvedValue(folder('id', 'R', ''));
    uploaded().mockImplementation((_p: string, _s: unknown, _k: unknown, _f: Blob, name: string) => ({
      promise:
        name === 'big.bin'
          ? Promise.reject(
              new ApiError('ERROR_CODE_FILE_TOO_LARGE', 'x', 413, undefined, {
                limit: 1 << 20,
              }),
            )
          : Promise.resolve(item(name)),
      abort: () => undefined,
    }));
    uploadFolder('w', '', 'R', () => Promise.resolve(tree(['a.txt', 'big.bin', 'c.txt'])));
    await vi.advanceTimersByTimeAsync(100);
    const row = Object.values(useDiskUploads.getState().byId)[0];
    expect(row?.error).toMatch(/^Не загружено 1 из 3: Больше лимита/);
    expect(row?.count).toEqual({ done: 2, total: 3 });
  });

  it('a file of the tree that cannot be read says so, not «internal error»', async () => {
    vi.spyOn(diskApi, 'createFolder').mockResolvedValue(folder('id', 'R', ''));
    uploaded().mockImplementation(() => ({ promise: Promise.resolve(item('a')), abort: () => undefined }));
    const t = tree(['a.txt']);
    const bad = { dir: ['R'], name: 'locked.pdf', read: () => Promise.reject(new FolderReadError('unreadable')) };
    uploadFolder('w', '', 'R', () => Promise.resolve({ ...t, files: [...t.files, bad] }));
    await vi.advanceTimersByTimeAsync(100);
    const row = Object.values(useDiskUploads.getState().byId)[0];
    expect(row?.error).toBe('Не загружено 1 из 2: Не удалось прочитать папку: нет доступа к её содержимому');
  });

  it('a folder that cannot be created is the row error, not «server unavailable»', async () => {
    vi.spyOn(diskApi, 'createFolder').mockRejectedValue(new ApiError('ERROR_CODE_PERMISSION_DENIED', 'no', 403));
    uploadFolder('w', '', 'R', () => Promise.resolve(tree(['a.txt'])));
    await vi.advanceTimersByTimeAsync(50);
    const row = Object.values(useDiskUploads.getState().byId)[0];
    expect(row?.error).toBeTruthy();
    expect(row?.error).not.toContain('временно недоступен');
    expect(uploaded()).not.toHaveBeenCalled();
  });

  it('an unreadable or unsupported directory gets its own text', async () => {
    uploadFolder('w', '', 'R', () => Promise.reject(new FolderReadError('unsupported')));
    uploadFolder('w', '', 'S', () => Promise.reject(new FolderReadError('unreadable')));
    await settle();
    const rows = Object.values(useDiskUploads.getState().byId);
    expect(rows[0]?.error).toContain('не умеет загружать папки');
    expect(rows[1]?.error).toContain('Не удалось прочитать папку');
    expect(rows.every((r) => !r.error?.includes('временно недоступен'))).toBe(true);
  });

  it('a directory sent as a "file" is refused before any request', async () => {
    const dirFile = new File([''], 'Аташов+');
    Object.defineProperty(dirFile, 'slice', {
      value: () => ({
        arrayBuffer: () => Promise.reject(new DOMException('', 'NotFoundError')),
      }),
    });
    uploadFiles('w', '', [dirFile]);
    await settle();
    const row = Object.values(useDiskUploads.getState().byId)[0];
    expect(row?.error).toContain('Это папка');
    expect(uploaded()).not.toHaveBeenCalled();
  });

  it('the picker paths make one folder row per chosen folder', async () => {
    vi.spyOn(diskApi, 'createFolder').mockResolvedValue(folder('id', 'R', ''));
    uploaded().mockReturnValue({
      promise: Promise.resolve(item('f')),
      abort: () => undefined,
    });
    const f = new File(['x'], 'a.txt');
    Object.defineProperty(f, 'webkitRelativePath', { value: 'R/a.txt' });
    uploadPicked('w', '', [f]);
    expect(useDiskUploads.getState().order).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(uploaded()).toHaveBeenCalledTimes(1);
  });
});
