// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Markdown } from './Markdown';
import type { TaskKeyRenderer } from '../boards/taskKeys';

vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined } }, isWeb: false }));

// CBF-311: a task comment draws its keys through `taskKeys` — never in code, never inside a link.
const keys: TaskKeyRenderer = (raw, key, k) => createElement('kbd', { key: k, 'data-k': key }, raw);
const html = (text: string, withKeys = true): string =>
  renderToStaticMarkup(createElement(Markdown, { text, mention: () => null, ...(withKeys ? { taskKeys: keys } : {}) }));

describe('Markdown task keys', () => {
  it('draws keys in text and styles, as written', () => {
    expect(html('see dev-1 and **OPS-2**')).toBe('see <kbd data-k="DEV-1">dev-1</kbd> and <strong><kbd data-k="OPS-2">OPS-2</kbd></strong>');
  });
  it('leaves code, links and look-alikes alone', () => {
    const out = html('`DEV-1` [DEV-2](https://x.io/a) ABC-1-X https://x.io/DEV-3');
    expect(out).not.toContain('<kbd');
  });
  it('without taskKeys nothing changes', () => {
    expect(html('see DEV-1', false)).toBe('see DEV-1');
  });
});
