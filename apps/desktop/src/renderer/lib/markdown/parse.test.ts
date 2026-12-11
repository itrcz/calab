import { describe, expect, it } from 'vitest';
import { SPOILER_MASK, firstLink, isEmojiOnly, mentionTargets, parseMarkdown, toPlainText, type MdNode } from './parse';

describe('markdown-lite', () => {
  it('plain text stays text', () => {
    expect(parseMarkdown('привет мир')).toEqual([{ t: 'text', v: 'привет мир' }]);
  });

  it('bold, italic, strike, inline code', () => {
    expect(parseMarkdown('**a** *b* _c_ ~~d~~ `e*f*`')).toEqual([
      { t: 'b', c: [{ t: 'text', v: 'a' }] },
      { t: 'text', v: ' ' },
      { t: 'i', c: [{ t: 'text', v: 'b' }] },
      { t: 'text', v: ' ' },
      { t: 'i', c: [{ t: 'text', v: 'c' }] },
      { t: 'text', v: ' ' },
      { t: 's', c: [{ t: 'text', v: 'd' }] },
      { t: 'text', v: ' ' },
      { t: 'code', v: 'e*f*' },
    ]);
  });

  it('nested emphasis', () => {
    expect(parseMarkdown('**жирный *и курсив***')[0]).toEqual({
      t: 'b',
      c: [{ t: 'text', v: 'жирный ' }, { t: 'i', c: [{ t: 'text', v: 'и курсив' }] }],
    });
  });

  it('snake_case and lone stars are not emphasis', () => {
    expect(parseMarkdown('some_var_name and 2 * 3 * 4')).toEqual([{ t: 'text', v: 'some_var_name and 2 * 3 * 4' }]);
    expect(parseMarkdown('**unclosed')).toEqual([{ t: 'text', v: '**unclosed' }]);
  });

  it('code blocks keep content verbatim', () => {
    expect(parseMarkdown('до\n```ts\nconst a = **b**;\n```после')).toEqual([
      { t: 'text', v: 'до' },
      { t: 'br' },
      { t: 'codeblock', lang: 'ts', v: 'const a = **b**;' },
      { t: 'text', v: 'после' },
    ]);
  });

  it('links: markdown and bare, only http(s)', () => {
    expect(parseMarkdown('[сайт](https://ex.com/a) и https://ex.com/b.')).toEqual([
      { t: 'link', href: 'https://ex.com/a', c: [{ t: 'text', v: 'сайт' }] },
      { t: 'text', v: ' и ' },
      { t: 'link', href: 'https://ex.com/b', c: [{ t: 'text', v: 'https://ex.com/b' }] },
      { t: 'text', v: '.' },
    ]);
    expect(parseMarkdown('[x](javascript:alert(1))')).toEqual([{ t: 'text', v: '[x](javascript:alert(1))' }]);
  });

  it('HTML is just text', () => {
    expect(parseMarkdown('<b>hi</b><script>x</script>')).toEqual([{ t: 'text', v: '<b>hi</b><script>x</script>' }]);
  });

  const A = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

  it('mentions: @<user_id>, @everyone, @here only', () => {
    expect(parseMarkdown(`привет @${A.toUpperCase()}, @everyone и @Here! @Аня`)).toEqual([
      { t: 'text', v: 'привет ' },
      { t: 'mention', v: A },
      { t: 'text', v: ', ' },
      { t: 'mention', v: 'everyone' },
      { t: 'text', v: ' и ' },
      { t: 'mention', v: 'here' },
      { t: 'text', v: '! @Аня' },
    ]);
  });

  it('mentions: boundary rule mirrors the server', () => {
    for (const s of [`mail@${A}`, `a.@here`, `x-@everyone`, `_@here`, `@@here`, `@everyones`, `@here_x`, `@${A}0`]) {
      expect(parseMarkdown(s).some((n) => n.t === 'mention'), s).toBe(false);
    }
    expect(parseMarkdown('(@here)')[1]).toEqual({ t: 'mention', v: 'here' });
    expect(parseMarkdown('**@here**')).toEqual([{ t: 'b', c: [{ t: 'mention', v: 'here' }] }]);
    expect(parseMarkdown('@hereЖ')[0]).toEqual({ t: 'mention', v: 'here' });
  });

  it('mentions: not inside code', () => {
    expect(parseMarkdown('`@here`')).toEqual([{ t: 'code', v: '@here' }]);
    expect(parseMarkdown('```\n@everyone\n```')).toEqual([{ t: 'codeblock', lang: '', v: '@everyone' }]);
  });

  it('mentionTargets', () => {
    expect(mentionTargets(parseMarkdown(`*@${A}* @${A} [@here](https://x.test) \`@everyone\``))).toEqual({ users: [A], roles: [], everyone: true });
    expect(mentionTargets(parseMarkdown('нет упоминаний'))).toEqual({ users: [], roles: [], everyone: false });
    // A role mention (ADR-0188): `@&<role_id>`, its id without the `&`; not a user, not in code.
    expect(mentionTargets(parseMarkdown(`@&${A.toUpperCase()} @&${A} mail@&${A} \`@&${A}\``))).toEqual({ users: [], roles: [A], everyone: false });
    expect(parseMarkdown(`hi @&${A}!`)).toEqual([{ t: 'text', v: 'hi ' }, { t: 'mention', v: `&${A}` }, { t: 'text', v: '!' }]);
  });

  it('escapes', () => {
    expect(parseMarkdown('\\*не курсив\\*')).toEqual([{ t: 'text', v: '*не курсив*' }]);
  });

  it('plain-text preview', () => {
    expect(toPlainText(parseMarkdown('**a**\n`b` @here'))).toBe('a b @here');
    expect(toPlainText(parseMarkdown(`@${A} ок`), (v) => (v === A ? '@Аня' : `@${v}`))).toBe('@Аня ок');
  });

  it('firstLink finds bare, markdown and nested links', () => {
    expect(firstLink(parseMarkdown('см. https://a.test/x и https://b.test'))).toBe('https://a.test/x');
    expect(firstLink(parseMarkdown('**[док](https://c.test/d)**'))).toBe('https://c.test/d');
    expect(firstLink(parseMarkdown('`https://code.test` нет'))).toBeUndefined();
  });

  it('isEmojiOnly: 1–3 emoji only', () => {
    expect(isEmojiOnly('👍')).toBe(true);
    expect(isEmojiOnly('🔥 🔥')).toBe(true);
    expect(isEmojiOnly('❤️')).toBe(true);
    expect(isEmojiOnly('👍🏽')).toBe(true);
    expect(isEmojiOnly('👍 ок')).toBe(false);
    expect(isEmojiOnly('1')).toBe(false);
    expect(isEmojiOnly('😀😀😀😀')).toBe(false);
  });
});

describe('markdown-lite: underline, spoiler, quote (ADR-0172)', () => {
  const tx = (v: string): MdNode => ({ t: 'text', v });

  it('underline and spoiler', () => {
    expect(parseMarkdown('++a++ ||b||')).toEqual([{ t: 'u', c: [tx('a')] }, tx(' '), { t: 'spoiler', c: [tx('b')] }]);
  });

  it('nesting both ways', () => {
    expect(parseMarkdown('**||x||**')).toEqual([{ t: 'b', c: [{ t: 'spoiler', c: [tx('x')] }] }]);
    expect(parseMarkdown('||**x** ++y++||')).toEqual([{ t: 'spoiler', c: [{ t: 'b', c: [tx('x')] }, tx(' '), { t: 'u', c: [tx('y')] }] }]);
    expect(parseMarkdown('++[d](https://a.test)++')).toEqual([{ t: 'u', c: [{ t: 'link', href: 'https://a.test', c: [tx('d')] }] }]);
  });

  it('unclosed, spaced and intraword markers stay text', () => {
    for (const s of ['++open', '||open', '|| a ||', '++ a ++', 'C++11 and C++14', 'a||b||c', 'i++ + j++', 'x || y || z', '|||', '++++']) {
      expect(parseMarkdown(s), s).toEqual([tx(s)]);
    }
  });

  it('inside code spans and blocks it is text', () => {
    expect(parseMarkdown('`||x|| ++y++`')).toEqual([{ t: 'code', v: '||x|| ++y++' }]);
    expect(parseMarkdown('```\n> q\n||s||\n```')).toEqual([{ t: 'codeblock', lang: '', v: '> q\n||s||' }]);
  });

  it('escapes: \\| \\+ \\>', () => {
    expect(parseMarkdown('\\|\\|x\\|\\| \\+\\+y\\+\\+')).toEqual([tx('||x|| ++y++')]);
    expect(parseMarkdown('\\> не цитата')).toEqual([tx('> не цитата')]);
  });

  it('quote: consecutive `> ` lines are one block; the line breaks around it belong to it', () => {
    expect(parseMarkdown('> a\n> **b**')).toEqual([{ t: 'quote', c: [tx('a'), { t: 'br' }, { t: 'b', c: [tx('b')] }] }]);
    expect(parseMarkdown('до\n> q\nпосле')).toEqual([tx('до'), { t: 'quote', c: [tx('q')] }, tx('после')]);
    expect(parseMarkdown('до\n\n> q\n\nпосле')).toEqual([tx('до'), { t: 'quote', c: [tx('q')] }, tx('после')]);
    expect(parseMarkdown('> a\n>\n> b')).toEqual([{ t: 'quote', c: [tx('a'), { t: 'br' }, { t: 'br' }, tx('b')] }]);
    expect(parseMarkdown('> q\n```\nx\n```')).toEqual([{ t: 'quote', c: [tx('q')] }, { t: 'codeblock', lang: '', v: 'x' }]);
  });

  it('quote: only `>` + space at a line start', () => {
    for (const s of ['>_<', 'a > b', '>>', ' > x']) expect(parseMarkdown(s), s).toEqual([tx(s)]);
    // Text right after a closing fence on its line does not start a line.
    expect(parseMarkdown('```a```> x')).toEqual([{ t: 'codeblock', lang: '', v: 'a' }, tx('> x')]);
  });

  it('old markup reads as before', () => {
    expect(parseMarkdown('**a** __b__ *c* _d_ ~~e~~')).toEqual([
      { t: 'b', c: [tx('a')] },
      tx(' '),
      { t: 'b', c: [tx('b')] },
      tx(' '),
      { t: 'i', c: [tx('c')] },
      tx(' '),
      { t: 'i', c: [tx('d')] },
      tx(' '),
      { t: 's', c: [tx('e')] },
    ]);
  });

  it('previews hide spoilers and keep quotes apart', () => {
    expect(toPlainText(parseMarkdown('ответ ||секрет|| ок'))).toBe(`ответ ${SPOILER_MASK} ок`);
    expect(toPlainText(parseMarkdown('> цитата\nответ'))).toBe('цитата ответ');
    expect(toPlainText(parseMarkdown('до\n> цитата'))).toBe('до цитата');
    expect(toPlainText(parseMarkdown('++под++'))).toBe('под');
  });

  it('mentions count inside quotes and spoilers; link cards skip spoilers', () => {
    const A = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
    expect(mentionTargets(parseMarkdown(`> @${A}\n||@here||`))).toEqual({ users: [A], roles: [], everyone: true });
    expect(firstLink(parseMarkdown('||https://secret.test|| https://open.test'))).toBe('https://open.test');
    expect(firstLink(parseMarkdown('> см. https://q.test'))).toBe('https://q.test');
  });

  it('a run of unclosed markers is parsed in linear time', () => {
    for (const m of ['||', '++', '*', '~~']) {
      const s = `${m}a `.repeat(10_000);
      const t0 = performance.now();
      expect(parseMarkdown(s)).toEqual([tx(s)]);
      // Quadratic it took seconds; linear it is a few ms (a generous bound for a loaded CI).
      expect(performance.now() - t0, m).toBeLessThan(300);
    }
  });
});
