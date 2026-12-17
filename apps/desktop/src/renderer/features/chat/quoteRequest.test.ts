// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseMarkdown } from '../../lib/markdown/parse';
import { QUOTE_EVENT, quoteLines, requestQuote, takeQuote, withQuote } from './quoteRequest';

describe('quoteRequest (CBF-323)', () => {
  afterEach(() => {
    vi.useRealTimers();
    takeQuote('r1:root');
  });

  it('turns every line of a fragment into a quote line', () => {
    expect(quoteLines('one')).toBe('> one');
    expect(quoteLines('one\n\ntwo\n')).toBe('> one\n>\n> two');
  });

  it('keeps a code block a block of its own, between quoted parts', () => {
    expect(quoteLines('a\n```\ncode\n```\nb')).toBe('> a\n```\ncode\n```\n> b');
    expect(parseMarkdown(quoteLines('a\n```\ncode\n```\nb')).map((n) => n.t)).toEqual(['quote', 'codeblock', 'quote']);
    expect(quoteLines('```\nx = 1\n```')).toBe('```\nx = 1\n```');
  });

  it('puts the quote on top of the draft, the caret after it', () => {
    expect(withQuote('', '> a')).toEqual({ text: '> a\n', caret: 4 });
    expect(withQuote('\nmy text', '> a')).toEqual({ text: '> a\nmy text', caret: 4 });
  });

  it('is taken once, by its own composer only', () => {
    const seen: string[] = [];
    const on = (e: Event): void => {
      seen.push((e as CustomEvent<{ key: string }>).detail.key);
    };
    window.addEventListener(QUOTE_EVENT, on);
    requestQuote('r1:root', 'hello');
    window.removeEventListener(QUOTE_EVENT, on);
    expect(seen).toEqual(['r1:root']);
    expect(takeQuote('r1')).toBeNull();
    expect(takeQuote('r1:root')).toEqual({ key: 'r1:root', text: '> hello' });
    expect(takeQuote('r1:root')).toBeNull();
  });

  it('expires when no composer takes it', () => {
    vi.useFakeTimers();
    requestQuote('r1:root', 'late');
    vi.advanceTimersByTime(10_001);
    expect(takeQuote('r1:root')).toBeNull();
  });
});
