// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { DiskItemKind, DiskItemSchema } from '@calaba/protocol';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { folderKey } from '../../lib/disk';
import { useDisk } from '../../stores/disk';
import { useDiskUi } from '../../stores/diskUi';
import { usePrefs } from '../../stores/prefs';
import { DiskListing } from './DiskItems';

vi.mock('../../platform', () => ({ platform: { kind: 'web', apiBase: '', app: { log: () => undefined, attention: () => undefined } }, isWeb: true }));

const item = (id: string, name: string, folder: boolean) =>
  create(DiskItemSchema, { id, workspaceId: 'w', name, kind: folder ? DiskItemKind.FOLDER : DiskItemKind.FILE, myBits: 3n });

let host: HTMLDivElement;
let root: Root;

/**
 * CBF-343 ARIA of the multi-selection: grid → row → gridcell (a gridcell may hold the «⋯»
 * button, an option may not), aria-selected on every item, and no aria-label on a gridcell — its
 * name comes from its content, so it always contains the visible text (axe
 * label-content-name-mismatch).
 */
describe('disk listing roles (CBF-343)', () => {
  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // jsdom has no layout: the primary item's scrollIntoView is a no-op here.
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
  });
  beforeEach(() => {
    const a = item('a', 'Дизайн', true);
    const b = item('b', 'Бюджет.xlsx', false);
    useDisk.setState({ items: { a, b }, lists: { [folderKey('w', '')]: ['a', 'b'] }, load: {} });
    useDiskUi.setState({ selected: 'b', picked: { a: true, b: true }, anchor: 'a', query: '' });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  const render = (): void => act(() => root.render(createElement(DiskListing, { workspaceId: 'w', folderId: '', trash: false })));

  it('tiles: one row of gridcells in a multiselectable grid', () => {
    usePrefs.getState().setPrefs({ diskView: 'tiles' });
    render();
    const grid = host.querySelector('[role="grid"]');
    expect(grid?.getAttribute('aria-multiselectable')).toBe('true');
    const row = grid?.firstElementChild;
    expect(row?.getAttribute('role')).toBe('row');
    const cells = [...(row?.children ?? [])];
    expect(cells.map((c) => c.getAttribute('role'))).toEqual(['gridcell', 'gridcell']);
    for (const c of cells) {
      expect(c.getAttribute('aria-selected')).toBe('true');
      expect(c.hasAttribute('aria-label')).toBe(false);
    }
    expect(cells[0]?.textContent).toContain('Дизайн');
  });

  it('list: rows with aria-selected and gridcells in a multiselectable grid', () => {
    usePrefs.getState().setPrefs({ diskView: 'list' });
    useDiskUi.setState({ selected: 'b', picked: { b: true }, anchor: 'b' });
    render();
    const grid = host.querySelector('[role="grid"]');
    expect(grid?.getAttribute('aria-multiselectable')).toBe('true');
    expect(host.querySelector('[role="cell"]')).toBeNull();
    const rows = [...host.querySelectorAll('[data-testid="disk-row"]')];
    expect(rows.map((r) => r.getAttribute('aria-selected'))).toEqual(['false', 'true']);
    expect(rows.every((r) => [...r.children].every((c) => c.getAttribute('role') === 'gridcell'))).toBe(true);
  });
});
