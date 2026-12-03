// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { MessageSchema, UnfurlResponseSchema } from '@calaba/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../stores/messages';

// CBF-238: a chat row draws the web link's OpenGraph card; a task comment (noPreview) does not —
// and does not even ask the server for it.
const unfurl = vi.fn<(url: string) => Promise<unknown>>();
vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined } }, isWeb: false }));
vi.mock('../../services/chat', async (orig) => {
  const real = await orig<typeof import('../../services/chat')>();
  return { ...real, unfurl: (url: string) => unfurl(url), peekUnfurl: () => undefined };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has neither: a desktop-sized window, nothing observed.
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;
const g = globalThis as { ResizeObserver?: unknown; IntersectionObserver?: unknown };
g.ResizeObserver ??= class { observe(): void {} unobserve(): void {} disconnect(): void {} };
g.IntersectionObserver ??= class { observe(): void {} unobserve(): void {} disconnect(): void {} takeRecords(): [] { return []; } };

const URL_ = 'https://example.com/post';
const msg = (content: string): ChatMessage => ({
  key: 'm1',
  status: 'sent',
  msg: create(MessageSchema, { id: 'm1', roomId: 'r1', authorId: 'u2', content, createdAt: timestampFromMs(Date.parse('2026-01-14T09:00:00')) }),
});

let root: Root | null = null;
beforeEach(() => {
  unfurl.mockReset();
  unfurl.mockResolvedValue(create(UnfurlResponseSchema, { url: URL_, title: 'A post', siteName: 'Example' }));
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function render(noPreview: boolean, content = `See ${URL_}`): Promise<HTMLElement> {
  const { MessageRow } = await import('./MessageBubble');
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(<MessageRow c={msg(content)} meta={{ day: false, isNew: false, first: true, last: true }} own={false} workspaceId="w1" roomId="r1" perms={0n} highlighted={false} noPreview={noPreview} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

describe('MessageRow link previews (CBF-238)', () => {
  it('a chat row unfurls the web link and shows its card', async () => {
    const host = await render(false);
    expect(unfurl).toHaveBeenCalledWith(URL_);
    expect(host.querySelector('[data-testid="link-preview"]')).not.toBeNull();
  });

  it('a task comment keeps the link plain: no card, no unfurl request', async () => {
    const host = await render(true);
    expect(unfurl).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="link-preview"]')).toBeNull();
    expect(host.querySelector(`a[href="${URL_}"]`)).not.toBeNull();
  });

  it('a task comment does not unfurl a look-alike /t/ path on another host', async () => {
    await render(true, 'https://evil.example/t/FNG-12');
    expect(unfurl).not.toHaveBeenCalled();
  });
});
