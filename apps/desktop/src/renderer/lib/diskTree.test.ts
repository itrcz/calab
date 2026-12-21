import { describe, expect, it } from 'vitest';
import { captureDrop, FolderReadError, isSystemJunk, isUnreadableFile, readAllEntries, treesFromRelativePaths, walkEntry, type FsEntry } from './diskTree';

const file = (name: string, content = 'x'): FsEntry => ({
  isFile: true,
  isDirectory: false,
  name,
  file: (ok) => ok(new File([content], name)),
});

/** A directory whose `readEntries` answers in batches of `batch` (Chromium answers ≈100) and then an empty one. */
const dir = (name: string, children: FsEntry[], batch = 2, reads = { n: 0 }): FsEntry => ({
  isFile: false,
  isDirectory: true,
  name,
  createReader: () => {
    let at = 0;
    return {
      readEntries: (ok) => {
        reads.n++;
        const out = children.slice(at, at + batch);
        at += batch;
        ok(out);
      },
    };
  },
});

describe('folder walk (CBF-328)', () => {
  it('reads readEntries batches until an empty one', async () => {
    const reads = { n: 0 };
    const all = await readAllEntries(
      dir(
        'd',
        ['a', 'b', 'c', 'd', 'e'].map((n) => file(n)),
        2,
        reads,
      ),
    );
    expect(all.map((e) => e.name)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(reads.n).toBe(4); // 2 + 2 + 1 + the empty batch
  });

  it('flattens nesting, parents before children, with empty folders', async () => {
    const root = dir('Аташов+', [file('a.txt'), dir('sub', [file('b.txt'), dir('deep', [file('c.txt')])]), dir('empty', [])]);
    const tree = await walkEntry(root);
    expect(tree.name).toBe('Аташов+');
    expect(tree.dirs).toEqual([
      ['Аташов+', 'sub'],
      ['Аташов+', 'empty'],
      ['Аташов+', 'sub', 'deep'],
    ]);
    expect(tree.files.map((f) => [...f.dir, f.name].join('/'))).toEqual(['Аташов+/a.txt', 'Аташов+/sub/b.txt', 'Аташов+/sub/deep/c.txt']);
    expect((await tree.files[0]?.read())?.name).toBe('a.txt');
  });

  it('a subfolder that cannot be read is reported and skipped, the rest goes on', async () => {
    const bad: FsEntry = {
      isFile: false,
      isDirectory: true,
      name: 'locked',
      createReader: () => ({
        readEntries: (_ok, fail) => fail(new Error('denied')),
      }),
    };
    const skipped: string[] = [];
    const tree = await walkEntry(dir('r', [file('a'), bad]), (p) => skipped.push(p.join('/')));
    expect(skipped).toEqual(['r/locked']);
    expect(tree.files).toHaveLength(1);
  });

  it('the root that cannot be read throws a specific error', async () => {
    const bad: FsEntry = {
      isFile: false,
      isDirectory: true,
      name: 'r',
      createReader: () => ({
        readEntries: (_ok, fail) => fail(new Error('denied')),
      }),
    };
    await expect(walkEntry(bad)).rejects.toMatchObject({
      reason: 'unreadable',
    });
    await expect(walkEntry({ isFile: false, isDirectory: true, name: 'r' })).rejects.toBeInstanceOf(FolderReadError);
  });

  it('a mixed drop: files stay files, directories are captured; none gives null', () => {
    const f = new File(['x'], 'a.txt');
    const item = (entry: FsEntry | null, as: File | null) => ({
      kind: 'file',
      webkitGetAsEntry: () => entry,
      getAsFile: () => as,
    });
    const d = dir('d', []);
    const got = captureDrop([item(file('a.txt'), f), item(d, null), { kind: 'string', getAsFile: () => null }]);
    expect(got?.folders).toEqual([d]);
    expect(got?.files).toEqual([f]);
    expect(captureDrop([item(file('a.txt'), f)])).toBeNull();
    // No entry API at all: everything is a plain file (the caller's old path).
    expect(captureDrop([{ kind: 'file', getAsFile: () => f }])).toBeNull();
  });
});

describe('OS junk files (CBF-328 review)', () => {
  it('Finder / Explorer files are left out of the walk and of the picker, real dotfiles stay', async () => {
    expect(['.DS_Store', '._a.pdf', 'Icon\r', 'Thumbs.db', 'desktop.ini', '.localized'].every(isSystemJunk)).toBe(true);
    expect(['.env', 'a.pdf', 'Icon', 'DS_Store'].some(isSystemJunk)).toBe(false);
    const tree = await walkEntry(dir('R', [file('.DS_Store'), file('a.pdf'), file('._a.pdf'), dir('s', [file('Thumbs.db'), file('.gitignore')])]));
    expect(tree.files.map((f) => [...f.dir, f.name].join('/'))).toEqual(['R/a.pdf', 'R/s/.gitignore']);
    expect(tree.dirs).toEqual([['R', 's']]);
  });
});

describe('folder picker paths', () => {
  const f = (path: string): File => {
    const x = new File(['x'], path.split('/').pop() ?? path);
    Object.defineProperty(x, 'webkitRelativePath', { value: path });
    return x;
  };

  it('groups by the chosen folder, parents before children', () => {
    const { trees, loose } = treesFromRelativePaths([f('R/a/b/c.txt'), f('R/x.txt'), f('R/a/y.txt'), new File(['z'], 'z.txt')]);
    expect(loose.map((l) => l.name)).toEqual(['z.txt']);
    expect(trees).toHaveLength(1);
    expect(trees[0]?.name).toBe('R');
    expect(trees[0]?.dirs).toEqual([
      ['R', 'a'],
      ['R', 'a', 'b'],
    ]);
    expect(trees[0]?.files.map((x) => x.dir.join('/'))).toEqual(['R/a/b', 'R', 'R/a']);
  });

  it('skips .DS_Store from the picker too', () => {
    const { trees } = treesFromRelativePaths([f('R/.DS_Store'), f('R/a/.DS_Store'), f('R/a/x.pdf')]);
    expect(trees[0]?.files.map((x) => x.name)).toEqual(['x.pdf']);
  });
});

describe('a folder handed over as a file', () => {
  it('a readable empty file is fine, a big or typed one is not probed', async () => {
    expect(await isUnreadableFile(new File([], 'empty'))).toBe(false);
    expect(await isUnreadableFile(new File(['x'.repeat(5000)], 'big'))).toBe(false);
    expect(await isUnreadableFile(new File(['x'], 'a.png', { type: 'image/png' }))).toBe(false);
  });

  it('a file whose read fails is unreadable', async () => {
    const f = new File(['x'], 'Папка');
    Object.defineProperty(f, 'slice', {
      value: () => ({
        arrayBuffer: () => Promise.reject(new DOMException('', 'NotFoundError')),
      }),
    });
    expect(await isUnreadableFile(f)).toBe(true);
  });
});
