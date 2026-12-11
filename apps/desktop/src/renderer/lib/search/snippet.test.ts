import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HL_END as E, HL_START as S, plainSnippet, snippetHasHit, snippetParts, snippetText } from './snippet';
import { snippetNodes } from './snippetNodes';

const html = (s: string): string => renderToStaticMarkup(createElement('span', null, snippetNodes(s, 'm')));

describe('snippetParts', () => {
  it('cuts plain and marked parts', () => {
    expect(snippetParts(`готовим ${S}релиз${E} к пятнице`)).toEqual([
      { text: 'готовим ', hit: false },
      { text: 'релиз', hit: true },
      { text: ' к пятнице', hit: false },
    ]);
  });

  it('handles markers at both edges and adjacent hits', () => {
    expect(snippetParts(`${S}релиз${E}`)).toEqual([{ text: 'релиз', hit: true }]);
    expect(snippetParts(`${S}a${E}${S}b${E} c`)).toEqual([
      { text: 'ab', hit: true },
      { text: ' c', hit: false },
    ]);
    expect(snippetParts(`x ${S}end${E}`)).toEqual([
      { text: 'x ', hit: false },
      { text: 'end', hit: true },
    ]);
  });

  it('is tolerant of broken markers', () => {
    expect(snippetParts(`a ${S}open`)).toEqual([
      { text: 'a ', hit: false },
      { text: 'open', hit: true },
    ]);
    expect(snippetParts(`stray${E} end`)).toEqual([{ text: 'stray end', hit: false }]);
    expect(snippetParts(`${S}${S}x${E}${E}`)).toEqual([{ text: 'x', hit: true }]);
    expect(snippetParts('')).toEqual([]);
    expect(snippetParts(`${S}${E}`)).toEqual([]);
  });

  it('keeps unicode intact (surrogate pairs, combining marks, CJK)', () => {
    const parts = snippetParts(`🚀 ${S}релиз 🎉${E} 发布 é`);
    expect(parts.map((p) => p.text).join('')).toBe('🚀 релиз 🎉 发布 é');
    expect(parts[1]).toEqual({ text: 'релиз 🎉', hit: true });
    expect(snippetText(`${S}发布${E}`)).toBe('发布');
  });

  it('snippetHasHit / snippetText', () => {
    expect(snippetHasHit('plain')).toBe(false);
    expect(snippetHasHit(`a ${S}b${E}`)).toBe(true);
    expect(snippetText(`a ${S}b${E} c`)).toBe('a b c');
  });
});

describe('snippetNodes', () => {
  it('renders hits as <mark>, never as HTML', () => {
    expect(html(`a ${S}b${E} c`)).toBe('<span>a <mark class="m">b</mark> c</span>');
    expect(html(`<script>alert(1)</script> ${S}<b>x</b>${E}`)).toBe('<span>&lt;script&gt;alert(1)&lt;/script&gt; <mark class="m">&lt;b&gt;x&lt;/b&gt;</mark></span>');
    expect(html('plain & "quoted"')).toBe('<span>plain &amp; &quot;quoted&quot;</span>');
    expect(html('')).toBe('<span></span>');
  });
});

describe('plainSnippet (CBF-300: no raw markdown in a one-line context)', () => {
  it('strips block markers of every kind, keeps the words', () => {
    expect(plainSnippet('## Заголовок раздела')).toBe('Заголовок раздела');
    expect(plainSnippet('### Подзаголовок')).toBe('Подзаголовок');
    expect(plainSnippet('- пункт списка')).toBe('пункт списка');
    expect(plainSnippet('- [ ] незакрытая задача')).toBe('незакрытая задача');
    expect(plainSnippet('- [x] закрытая задача')).toBe('закрытая задача');
    expect(plainSnippet('3. нумерованный')).toBe('нумерованный');
    expect(plainSnippet('> Цитата целиком')).toBe('Цитата целиком');
  });

  it('strips inline emphasis pairs and backticks, keeps literal escapes', () => {
    expect(plainSnippet('связь **проект ↔ вики**:')).toBe('связь проект ↔ вики:');
    expect(plainSnippet('вот `inline code` в тексте')).toBe('вот inline code в тексте');
    expect(plainSnippet('*курсив* и ~~зачёркнутый~~')).toBe('курсив и зачёркнутый');
    expect(plainSnippet('экранированный \\*звёздочки\\*')).toBe('экранированный *звёздочки*');
    expect(plainSnippet('snake_case_слово и file_name.txt')).toBe('snake_case_слово и file_name.txt');
    expect(plainSnippet('язык C++ остаётся')).toBe('язык C++ остаётся');
  });

  it('reads a table row as cells, drops the delimiter row', () => {
    expect(plainSnippet('| Колонка А | Колонка Б |')).toBe('Колонка А · Колонка Б');
    expect(plainSnippet('| --- | --- |')).toBe('');
    expect(plainSnippet('|:-:|:-:|')).toBe('');
    // A pipe mid-text is not a row.
    expect(plainSnippet('цена | количество')).toBe('цена | количество');
  });

  it('keeps the hit markers so a pair straddling a marked word loses both halves', () => {
    expect(plainSnippet(`**${S}миграцию${E}** дописать`)).toBe(`${S}миграцию${E} дописать`);
  });
});
