/**
 * Folders dropped on / chosen in the Disk (CBF-328). Pure and DOM-free apart from the structural
 * types of the File System Entry API: the drop's entries are captured synchronously (they die
 * after the drop event), then walked asynchronously; the picker's `webkitRelativePath`s are
 * folded into the same flat shape. Files stay lazy (`read()`) so a tree of thousands does not
 * hold thousands of File handles before the first request.
 */

/** The slice of FileSystemEntry the walk uses (lib.dom has it, but tests need to fake it). */
export interface FsEntry {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
  file?(ok: (f: File) => void, fail: (e: unknown) => void): void;
  createReader?(): {
    readEntries(ok: (entries: FsEntry[]) => void, fail: (e: unknown) => void): void;
  };
}

export interface TreeFile {
  /** Folder names from the dropped folder down to the file's folder (the dropped folder first). */
  dir: readonly string[];
  name: string;
  read: () => Promise<File>;
}

/** One dropped / chosen folder, flattened: every folder path (parents before children, empty ones too) and every file. */
export interface FolderTree {
  name: string;
  /** Folder paths below the root, each starting with the root's name (the root itself is created first, apart). */
  dirs: ReadonlyArray<readonly string[]>;
  files: readonly TreeFile[];
}

/** What a drop held: loose files and the folders (entries, captured while the drop event lives). */
export interface DroppedItems {
  files: File[];
  folders: FsEntry[];
}

/** A directory that cannot be read: no File System Entry API, or the entry refused. */
export class FolderReadError extends Error {
  constructor(
    readonly reason: 'unsupported' | 'unreadable',
    cause?: unknown,
  ) {
    super(reason, { cause });
    this.name = 'FolderReadError';
  }
}

interface ItemLike {
  readonly kind: string;
  webkitGetAsEntry?: () => FsEntry | null;
  getAsFile: () => File | null;
}

/**
 * Splits a drop into files and folders. MUST run synchronously inside the drop handler. Without
 * `webkitGetAsEntry` everything is a loose file (a directory then shows up as an unreadable
 * "file": see `isUnreadableFile`). Returns null when the drop has no folder (the caller keeps
 * its plain-file path).
 */
export function captureDrop(items: ArrayLike<ItemLike> | undefined): DroppedItems | null {
  if (!items) return null;
  const out: DroppedItems = { files: [], folders: [] };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || it.kind !== 'file') continue;
    const entry = it.webkitGetAsEntry?.() ?? null;
    if (entry?.isDirectory) out.folders.push(entry);
    else {
      const f = it.getAsFile();
      if (f) out.files.push(f);
    }
  }
  return out.folders.length ? out : null;
}

/**
 * Files the OS writes into every folder on its own (Finder view settings, AppleDouble resource
 * forks, folder icons, Explorer thumbnails): never what the person meant to upload, and on a
 * shared Disk they would clutter every folder of the copied tree. Left out of folder uploads.
 */
const JUNK = new Set(['.ds_store', '.localized', 'icon\r', 'thumbs.db', 'ehthumbs.db', 'desktop.ini']);
export const isSystemJunk = (name: string): boolean => JUNK.has(name.toLowerCase()) || name.startsWith('._');

const readBatch = (reader: NonNullable<ReturnType<NonNullable<FsEntry['createReader']>>>): Promise<FsEntry[]> =>
  new Promise((resolve, reject) => reader.readEntries(resolve, reject));

/** All entries of a directory: `readEntries` answers in batches (≈100 in Chromium) until an empty one. */
export async function readAllEntries(dir: FsEntry): Promise<FsEntry[]> {
  const reader = dir.createReader?.();
  if (!reader) throw new FolderReadError('unsupported');
  const out: FsEntry[] = [];
  for (;;) {
    let batch: FsEntry[];
    try {
      batch = await readBatch(reader);
    } catch (e) {
      throw new FolderReadError('unreadable', e);
    }
    if (!batch.length) return out;
    out.push(...batch);
  }
}

const fileOf =
  (entry: FsEntry): (() => Promise<File>) =>
  () =>
    new Promise<File>((resolve, reject) => {
      if (!entry.file) reject(new FolderReadError('unsupported'));
      else entry.file(resolve, (e) => reject(new FolderReadError('unreadable', e)));
    });

/**
 * Walks a dropped directory iteratively (breadth first: parents come before their children, which
 * is the order the folders are created in). A subfolder that cannot be read is reported through
 * `onSkip` and left out; the rest goes on. The root failing throws.
 */
export async function walkEntry(root: FsEntry, onSkip: (path: readonly string[], e: unknown) => void = () => undefined): Promise<FolderTree> {
  const tree: {
    name: string;
    dirs: Array<readonly string[]>;
    files: TreeFile[];
  } = { name: root.name, dirs: [], files: [] };
  let level: Array<{ entry: FsEntry; path: readonly string[] }> = [{ entry: root, path: [root.name] }];
  let first = true;
  while (level.length) {
    const next: typeof level = [];
    for (const { entry, path } of level) {
      let children: FsEntry[];
      try {
        children = await readAllEntries(entry);
      } catch (e) {
        if (first) throw e;
        onSkip(path, e);
        continue;
      }
      first = false;
      for (const c of children) {
        if (c.isDirectory) {
          const p = [...path, c.name];
          tree.dirs.push(p);
          next.push({ entry: c, path: p });
        } else if (c.isFile && !isSystemJunk(c.name)) tree.files.push({ dir: path, name: c.name, read: fileOf(c) });
      }
    }
    level = next;
  }
  return tree;
}

/**
 * «Загрузить файлы → Папка»: the picker's File list (`webkitRelativePath` = «root/sub/a.txt»),
 * grouped by the first path segment (one chosen folder gives one tree). Empty subfolders do not
 * exist in this API (the browser lists files only). Files without a path are returned apart.
 */
export function treesFromRelativePaths(files: readonly File[]): {
  trees: FolderTree[];
  loose: File[];
} {
  const byRoot = new Map<string, { dirs: Map<string, readonly string[]>; files: TreeFile[] }>();
  const loose: File[] = [];
  for (const f of files) {
    const parts = f.webkitRelativePath ? f.webkitRelativePath.split('/').filter(Boolean) : [];
    if (parts.length < 2) {
      loose.push(f);
      continue;
    }
    if (isSystemJunk(f.name)) continue;
    const root = parts[0] ?? '';
    let t = byRoot.get(root);
    if (!t) {
      t = { dirs: new Map(), files: [] };
      byRoot.set(root, t);
    }
    const dir = parts.slice(0, -1);
    for (let i = 2; i <= dir.length; i++) {
      const p = dir.slice(0, i);
      const key = p.join('/');
      if (!t.dirs.has(key)) t.dirs.set(key, p);
    }
    t.files.push({ dir, name: f.name, read: () => Promise.resolve(f) });
  }
  const trees = [...byRoot].map(([name, t]) => ({
    name,
    // Shorter paths first: a parent is always created before its children.
    dirs: [...t.dirs.values()].sort((a, b) => a.length - b.length),
    files: t.files,
  }));
  return { trees, loose };
}

/**
 * A directory handed over as a "file" (no entry API, an old client): the browser gives it an
 * empty type and a tiny size, and reading it fails. Only such suspects are probed; a real empty
 * file reads fine.
 */
export async function isUnreadableFile(f: File): Promise<boolean> {
  if (f.type || f.size > 4096) return false;
  const probe = f.slice(0, 1);
  if (typeof probe.arrayBuffer !== 'function') return false;
  try {
    await probe.arrayBuffer();
    return false;
  } catch {
    return true;
  }
}
