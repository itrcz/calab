// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { FileMetaSchema, MessageSchema } from '@calaba/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../stores/messages';

// CBF-342: a file row that opens in a viewer draws «Скачать» at rest (no hover), and the
// message's context menu offers the same action for the file under the right click.
const downloadFile = vi.fn<(f: { id: string; name: string }) => void>();
const openAttachment = vi.fn();
vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined } }, isWeb: false }));
vi.mock('../../services/files', async (orig) => {
  const real = await orig<typeof import('../../services/files')>();
  return { ...real, downloadFile: (f: { id: string; name: string }) => downloadFile(f), openAttachment: (...a: unknown[]): void => void openAttachment(...a) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;
const g = globalThis as { ResizeObserver?: unknown; IntersectionObserver?: unknown };
g.ResizeObserver ??= class { observe(): void {} unobserve(): void {} disconnect(): void {} };
g.IntersectionObserver ??= class { observe(): void {} unobserve(): void {} disconnect(): void {} takeRecords(): [] { return []; } };

const file = (id: string, name: string, mime: string) => create(FileMetaSchema, { id, workspaceId: 'w1', name, mime, size: 2048n });
const msg = (attachments: ReturnType<typeof file>[]): ChatMessage => ({
  key: 'm1',
  status: 'sent',
  msg: create(MessageSchema, { id: 'm1', roomId: 'r1', authorId: 'u2', content: '', attachments, createdAt: timestampFromMs(Date.parse('2026-01-14T09:00:00')) }),
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  downloadFile.mockReset();
  openAttachment.mockReset();
});

async function render(attachments: ReturnType<typeof file>[]): Promise<HTMLElement> {
  const { MessageRow } = await import('./MessageBubble');
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(<MessageRow c={msg(attachments)} meta={{ day: false, isNew: false, first: true, last: true }} own={false} workspaceId="w1" roomId="r1" perms={0n} highlighted={false} noPreview />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

const pdf = file('f1', 'Отчёт.pdf', 'application/pdf');

describe('file row «Скачать» (CBF-342)', () => {
  it('is in the row without hover, not hidden by opacity, and downloads the original', async () => {
    const host = await render([pdf]);
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="file-download"]');
    expect(btn).not.toBeNull();
    expect(btn?.className).not.toMatch(/opacity-0/);
    act(() => btn?.click());
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(downloadFile.mock.calls[0]?.[0].id).toBe('f1');
    expect(openAttachment).not.toHaveBeenCalled();
  });

  it('a file that is only saved has no second button (its round button downloads)', async () => {
    const host = await render([file('f2', 'архив.zip', 'application/zip')]);
    expect(host.querySelector('[data-testid="file-download"]')).toBeNull();
  });

  it('with several files the menu downloads the one that was right-clicked', async () => {
    const host = await render([pdf, file('f3', 'Смета.pdf', 'application/pdf')]);
    const row = host.querySelector('[data-menu-file="f3"]');
    await act(async () => {
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      await Promise.resolve();
    });
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="message-download-file"]')?.click();
      await Promise.resolve();
    });
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(downloadFile.mock.calls[0]?.[0].id).toBe('f3');
  });

  it('the message menu on the file row has «Скачать» calling the same download', async () => {
    const host = await render([pdf]);
    const row = host.querySelector('[data-menu-file="f1"]');
    expect(row).not.toBeNull();
    await act(async () => {
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      await Promise.resolve();
    });
    const item = document.querySelector<HTMLElement>('[data-testid="message-download-file"]');
    expect(item).not.toBeNull();
    await act(async () => {
      item?.click();
      await Promise.resolve();
    });
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(downloadFile.mock.calls[0]?.[0].id).toBe('f1');
  });
});
