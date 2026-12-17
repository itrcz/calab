// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { markdownToHtml, markdownToPlain, MD_ATTR, pastedMarkdown } from './clipboard';

const mention = (v: string): string => (v === 'everyone' ? '@everyone' : `@user-${v.slice(0, 4)}`);
const body = (html: string): string => html.replace(/^<div [^>]+>/, '').replace(/<\/div>$/, '');

describe('copying a message (CBF-324)', () => {
  const news = '**AI News | 16 декабря**\n\n- **Gemini** (модель) [Google](https://blog.google/x)';

  it('plain text has no markup characters, links keep their address', () => {
    expect(markdownToPlain(news, mention)).toBe('AI News | 16 декабря\n\n- Gemini (модель) Google (https://blog.google/x)');
  });

  it('html carries the formatting and the markdown source', () => {
    const html = markdownToHtml(news, mention);
    expect(body(html)).toBe('<b>AI News | 16 декабря</b><br><br>- <b>Gemini</b> (модель) <a href="https://blog.google/x">Google</a>');
    expect(html.startsWith(`<div ${MD_ATTR}="**AI News`)).toBe(true);
  });

  it('a bare link is its address once', () => {
    expect(markdownToPlain('см. https://a.io/x', mention)).toBe('см. https://a.io/x');
  });

  it('styles, code, spoiler and mentions', () => {
    const md = '*i* ~~s~~ ++u++ `a<b>` ||тайна|| @everyone';
    expect(markdownToPlain(md, mention)).toBe('i s u a<b> тайна @everyone');
    expect(body(markdownToHtml(md, mention))).toBe('<i>i</i> <s>s</s> <u>u</u> <code>a&lt;b&gt;</code> тайна @everyone');
  });

  it('code blocks and quotes sit on lines of their own, without empty lines around', () => {
    expect(markdownToPlain('a\n```\nx = 1\n```\nb', mention)).toBe('a\nx = 1\nb');
    expect(markdownToPlain('до\n> q1\n> q2\nпосле', mention)).toBe('до\nq1\nq2\nпосле');
    expect(body(markdownToHtml('a\n```\nx = 1\n```\nb', mention))).toBe('a<br><pre><code>x = 1</code></pre>b');
    expect(body(markdownToHtml('> q\nпосле', mention))).toBe('<blockquote>q</blockquote>после');
  });

  it('tables become a table / tab-separated rows', () => {
    const md = 'Итог\n| a | b |\n| --- | --- |\n| **1** | x\\|y |';
    expect(markdownToPlain(md, mention)).toBe('Итог\na\tb\n1\tx|y');
    expect(body(markdownToHtml(md, mention))).toBe('Итог<table><tr><th>a</th><th>b</th></tr><tr><td><b>1</b></td><td>x|y</td></tr></table>');
  });

  it('html escapes text and attributes', () => {
    const html = markdownToHtml('"<script>" & [x](https://a.io/?q="1")', mention);
    expect(html).not.toContain('<script>');
    expect(html).toContain('href="https://a.io/?q=&quot;1&quot;"');
  });
});

describe('pasting a copied message back', () => {
  const data = (types: Record<string, string>): Pick<DataTransfer, 'getData'> => ({ getData: (k: string) => types[k] ?? '' });

  it('reads the markdown source from the html', () => {
    const md = '**жирный** [ссылка](https://a.io)\n> "цитата"';
    expect(pastedMarkdown(data({ 'text/html': markdownToHtml(md, mention), 'text/plain': 'x' }))).toBe(md);
  });

  it('other clipboard content is not ours', () => {
    expect(pastedMarkdown(data({ 'text/html': '<b>x</b>', 'text/plain': 'x' }))).toBeNull();
    expect(pastedMarkdown(data({ 'text/plain': 'просто текст' }))).toBeNull();
  });
});
