// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../services/links', () => ({ shareOrigin: () => 'https://app.calab.io' }));
import { linkAddress, noteLink, takeLink } from './menuLink';

function target(html: string, sel: string): Element {
  const root = document.createElement('div');
  root.innerHTML = html;
  const el = root.querySelector(sel);
  if (!el) throw new Error(`no ${sel}`);
  return el;
}

describe('linkAddress', () => {
  it('copies an absolute href exactly: query, fragment, no normalization', () => {
    const el = target('<a href="https://example.com/a?x=1&y=2#frag">t</a>', 'a');
    expect(linkAddress(el, 'https://app.calab.io/')).toBe('https://example.com/a?x=1&y=2#frag');
    expect(linkAddress(target('<a href="https://example.com">t</a>', 'a'))).toBe('https://example.com');
  });
  it('resolves an inner node of the link and a relative internal link to an absolute URL', () => {
    const el = target('<a href="/t/CBF-1"><b id="x">t</b></a>', '#x');
    expect(linkAddress(el, 'https://app.calab.io/room')).toBe('https://app.calab.io/t/CBF-1');
  });
  it('resolves a scheme-less href like the anchor navigates', () => {
    expect(linkAddress(target('<a href="example.com/p">t</a>', 'a'), 'https://app.calab.io/room/')).toBe('https://app.calab.io/room/example.com/p');
  });
  it('drops a relative link without a public origin (the desktop page is file://)', () => {
    expect(linkAddress(target('<a href="/t/CBF-1">t</a>', 'a'), null)).toBeNull();
    expect(linkAddress(target('<a href="/t/CBF-1">t</a>', 'a'))).toBe('https://app.calab.io/t/CBF-1');
  });
  it('picks the clicked link of several', () => {
    const root = document.createElement('div');
    root.innerHTML = '<a href="https://a.test/1">a</a> <a id="b" href="https://b.test/2?q">b</a>';
    expect(linkAddress(root.querySelector('#b'))).toBe('https://b.test/2?q');
  });
  it('is null outside a link', () => {
    expect(linkAddress(target('<p id="p">text</p>', '#p'))).toBeNull();
    expect(linkAddress(null)).toBeNull();
  });
  it('notes at the press and hands over once', () => {
    noteLink({ target: target('<a href="https://a.test/">t</a>', 'a') });
    expect(takeLink()).toBe('https://a.test/');
    expect(takeLink()).toBeNull();
    noteLink({ target: target('<a href="https://a.test/">t</a>', 'a') });
    noteLink({ target: target('<p>x</p>', 'p') });
    expect(takeLink()).toBeNull();
  });
});
