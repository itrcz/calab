import { describe, expect, it } from 'vitest';
import { parseMarkdown } from '../../lib/markdown/parse';
import { FORMAT_KINDS, FORMAT_SHORTCUTS, applyEdit, editorKey, formatKey, formatSelection, isExpandHotkey, type FormatKind, type KeyLike } from './editorLogic';

const key = (o: Partial<KeyLike>): KeyLike => ({ key: '', code: '', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...o });
const fmt = (text: string, s: number, e: number, k: FormatKind) => applyEdit(text, formatSelection(text, s, e, k));
/** Select `word` (first occurrence) in `text` and format it. */
const on = (text: string, word: string, k: FormatKind) => {
  const at = text.indexOf(word);
  return fmt(text, at, at + word.length, k);
};

describe('keys', () => {
  it('opens on Cmd/Ctrl+Shift+E by the physical key', () => {
    expect(isExpandHotkey(key({ metaKey: true, shiftKey: true, code: 'KeyE', key: 'У' }))).toBe(true);
    expect(isExpandHotkey(key({ ctrlKey: true, shiftKey: true, code: 'KeyE', key: 'E' }))).toBe(true);
    expect(isExpandHotkey(key({ metaKey: true, code: 'KeyE' }))).toBe(false);
    expect(isExpandHotkey(key({ shiftKey: true, code: 'KeyE' }))).toBe(false);
  });
  it('Enter is a newline; only Cmd/Ctrl+Enter sends', () => {
    expect(editorKey(key({ key: 'Enter' }))).toBeNull();
    expect(editorKey(key({ key: 'Enter', shiftKey: true }))).toBeNull();
    expect(editorKey(key({ key: 'Enter', metaKey: true }))).toEqual({ type: 'send' });
    expect(editorKey(key({ key: 'Enter', ctrlKey: true }))).toEqual({ type: 'send' });
    expect(editorKey(key({ key: 'Enter', metaKey: true, isComposing: true }))).toBeNull();
  });
  it('maps the Telegram formatting chords, by the physical key', () => {
    const chord = (code: string, shiftKey = false) => formatKey(key({ metaKey: true, code, shiftKey, key: 'ф' }));
    expect(chord('KeyB')).toBe('bold');
    expect(formatKey(key({ ctrlKey: true, code: 'KeyI' }))).toBe('italic');
    expect(chord('KeyU')).toBe('underline');
    expect(chord('KeyX', true)).toBe('strike');
    expect(chord('Period', true)).toBe('quote');
    expect(chord('KeyM', true)).toBe('code');
    expect(chord('KeyE')).toBe('code');
    expect(chord('KeyP', true)).toBe('spoiler');
    expect(chord('KeyN', true)).toBe('clear');
    expect(editorKey(key({ metaKey: true, code: 'KeyB' }))).toEqual({ type: 'format', kind: 'bold' });
  });
  it('leaves ⌘K (search), ⌘⇧E (editor), plain and Alt keys alone', () => {
    expect(formatKey(key({ metaKey: true, code: 'KeyK' }))).toBeNull();
    expect(formatKey(key({ metaKey: true, shiftKey: true, code: 'KeyE' }))).toBeNull();
    expect(formatKey(key({ code: 'KeyB' }))).toBeNull();
    expect(formatKey(key({ metaKey: true, altKey: true, code: 'KeyB' }))).toBeNull();
    expect(formatKey(key({ metaKey: true, code: 'KeyB', isComposing: true }))).toBeNull();
  });
  it('every kind but the link has a shortcut label', () => {
    expect(FORMAT_KINDS.filter((k) => !FORMAT_SHORTCUTS[k])).toEqual(['link']);
  });
});

describe('formatSelection', () => {
  it('wraps and unwraps', () => {
    expect(fmt('say hello now', 4, 9, 'bold')).toEqual({ text: 'say **hello** now', selStart: 6, selEnd: 11 });
    expect(fmt('say **hello** now', 6, 11, 'bold').text).toBe('say hello now');
    expect(fmt('say **hello** now', 4, 13, 'bold').text).toBe('say hello now');
  });
  it('underline, strike and spoiler wrap and toggle off the same way', () => {
    for (const [k, m] of [['underline', '++'], ['strike', '~~'], ['spoiler', '||']] as const) {
      const once = on('three small words', 'small', k);
      expect(once.text).toBe(`three ${m}small${m} words`);
      expect(fmt(once.text, once.selStart, once.selEnd, k).text).toBe('three small words');
    }
  });
  it('the markup it writes is the markup the feed renders', () => {
    const t = on('three small words', 'small', 'spoiler').text;
    expect(parseMarkdown(t)[1]).toEqual({ t: 'spoiler', c: [{ t: 'text', v: 'small' }] });
    expect(parseMarkdown(on('three small words', 'small', 'underline').text)[1]).toEqual({ t: 'u', c: [{ t: 'text', v: 'small' }] });
    expect(parseMarkdown(on('three small words', 'small', 'quote').text)[1]).toEqual({ t: 'quote', c: [{ t: 'text', v: 'small' }] });
  });
  it('keeps spaces outside the markers', () => {
    expect(fmt('a hello b', 1, 8, 'italic').text).toBe('a *hello* b');
  });
  it('does not take italic off a bold span', () => {
    expect(fmt('**x**', 2, 3, 'italic').text).toBe('***x***');
  });
  it('puts a pair with the caret between when nothing is selected', () => {
    expect(fmt('ab', 1, 1, 'strike')).toEqual({ text: 'a~~~~b', selStart: 3, selEnd: 3 });
    expect(fmt('ab', 1, 1, 'spoiler')).toEqual({ text: 'a||||b', selStart: 3, selEnd: 3 });
  });
  it('code: inline for one line, fenced block for several', () => {
    expect(fmt('x y', 0, 1, 'code').text).toBe('`x` y');
    expect(fmt('a\nb', 0, 3, 'code').text).toBe('```\na\nb\n```');
    expect(fmt('```\na\nb\n```', 0, 11, 'code').text).toBe('a\nb');
  });
  it('link: brackets around the text and a selected placeholder address', () => {
    const r = fmt('see docs', 4, 8, 'link');
    expect(r.text).toBe('see [docs](https://)');
    expect(r.text.slice(r.selStart, r.selEnd)).toBe('https://');
    expect(fmt('https://a.io/x', 0, 14, 'link').text).toBe('[](https://a.io/x)');
  });
});

describe('quote', () => {
  it('whole lines get `> `, a second press takes it off', () => {
    const r = fmt('one\ntwo\nthree', 0, 7, 'quote');
    expect(r.text).toBe('> one\n> two\nthree');
    expect(r.text.slice(r.selStart, r.selEnd)).toBe('> one\n> two');
    expect(fmt(r.text, r.selStart, r.selEnd, 'quote').text).toBe('one\ntwo\nthree');
  });
  it('a caret quotes its line; an empty line gets the prefix', () => {
    expect(fmt('ab\ncd', 4, 4, 'quote')).toEqual({ text: 'ab\n> cd', selStart: 6, selEnd: 6 });
    expect(fmt('', 0, 0, 'quote')).toEqual({ text: '> ', selStart: 2, selEnd: 2 });
  });
  it('inside a line: the quote gets lines of its own', () => {
    const r = on('three small words', 'small', 'quote');
    expect(r.text).toBe('three\n> small\nwords');
    expect(r.text.slice(r.selStart, r.selEnd)).toBe('> small');
    expect(on('three small', 'small', 'quote').text).toBe('three\n> small');
  });
  it('blank lines inside a quote keep it one block', () => {
    expect(fmt('a\n\nb', 0, 4, 'quote').text).toBe('> a\n>\n> b');
  });
});

describe('clear formatting', () => {
  it('takes markers around the selection off', () => {
    expect(on('say **hello** now', 'hello', 'clear').text).toBe('say hello now');
    expect(on('say ***hi*** now', 'hi', 'clear').text).toBe('say hi now');
    expect(on('a ||++x++|| b', 'x', 'clear').text).toBe('a x b');
  });
  it('strips markup inside the selection', () => {
    const t = 'a **b** ~~c~~ ++d++ ||e|| `f` [g](https://g.test) z';
    expect(fmt(t, 0, t.length, 'clear').text).toBe('a b c d e f g z');
  });
  it('takes quote prefixes off the selected lines', () => {
    expect(fmt('> one\n> two', 2, 11, 'clear').text).toBe('one\ntwo');
  });
  it('leaves plain text as it is', () => {
    expect(fmt('plain text', 0, 10, 'clear')).toEqual({ text: 'plain text', selStart: 0, selEnd: 10 });
  });
  it('keeps escapes, so escaped markers do not turn into markup', () => {
    const t = '**b** \\*not italic\\* \\||x\\|| `\\*`';
    expect(fmt(t, 0, t.length, 'clear').text).toBe('b \\*not italic\\* \\||x\\|| \\*');
  });
});
