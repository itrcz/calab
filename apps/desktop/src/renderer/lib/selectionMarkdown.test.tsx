// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { Markdown } from './markdown/Markdown';
import { rangeToMarkdown, sameRange } from './selectionMarkdown';

// The renderer's link handlers reach the platform; drawing needs none of them.
vi.mock('../platform', () => ({ platform: { kind: 'web', apiBase: '', app: { log: () => undefined } } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ANNA = '0d6f1c62-1111-4222-8333-944445555666';

/** The message text as the feed draws it: the real renderer, a mention chip like MentionChip's, the time spacer. */
function render(src: string): HTMLElement {
  const root = document.createElement('div');
  document.body.replaceChildren(root);
  act(() =>
    createRoot(root).render(
      <>
        <Markdown text={src} mention={(v, k) => <span key={k} data-mention={v}>{v === ANNA ? '@Анна' : `@${v}`}</span>} />
        <span className="invisible" aria-hidden>
          14:30
        </span>
      </>,
    ),
  );
  return root;
}

/** A range from the `n`-th occurrence of `from` (its start) to the end of the first `to` after it, in the visible text. */
function select(root: HTMLElement, from: string, to: string): Range {
  const nodes: Text[] = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) nodes.push(n as Text);
  const flat = nodes.map((n) => n.data).join('');
  const a = flat.indexOf(from);
  const b = flat.indexOf(to, a) + to.length;
  if (a < 0 || b < to.length) throw new Error(`not found: ${from}…${to} in ${flat}`);
  const at = (pos: number, end: boolean): [Text, number] => {
    let off = 0;
    for (const n of nodes) {
      if (pos < off + n.data.length || (end && pos === off + n.data.length)) return [n, pos - off];
      off += n.data.length;
    }
    const last = nodes[nodes.length - 1] as Text;
    return [last, last.data.length];
  };
  const r = document.createRange();
  r.setStart(...at(a, false));
  r.setEnd(...at(b, true));
  return r;
}

const md = (src: string, from: string, to: string): string | null => {
  const root = render(src);
  return rangeToMarkdown(root, select(root, from, to), src);
};

describe('rangeToMarkdown', () => {
  it('plain text: exactly the selected characters', () => {
    expect(md('Почини экспорт отчёта до пятницы', 'экспорт', 'отчёта')).toBe('экспорт отчёта');
  });
  it('keeps bold, italic, strike, underline and spoiler around the selected part', () => {
    expect(md('сдать до **пятницы** точно', 'до', 'точно')).toBe('до **пятницы** точно');
    expect(md('надо сделать *срочно* и ~~потом~~ ++важно++ ||тайна||!', 'сделать', 'тайна')).toBe('сделать *срочно* и ~~потом~~ ++важно++ ||тайна||');
  });
  it('a style cut by the selection wraps only the selected part', () => {
    expect(md('до **пятницы вечером** точно', 'до', 'пятницы')).toBe('до **пятницы**');
    expect(md('это **очень важно** всем', 'важно', 'всем')).toBe('**важно** всем');
  });
  it('keeps links: the text with its address, a bare address as is', () => {
    expect(md('итак, см. [дизайн](https://figma.test/x) и https://a.test/b дальше', 'см.', 'дальше')).toBe('см. [дизайн](https://figma.test/x) и https://a.test/b дальше');
    expect(md('см. [макет дизайна](https://figma.test/x)', 'дизайна', 'дизайна')).toBe('[дизайна](https://figma.test/x)');
  });
  it('a bare address cut in the middle is only its selected characters', () => {
    expect(md('адрес https://a.test/long/path тут', 'a.test', 'long')).toBe('a.test/long');
  });
  it('keeps inline code and code blocks', () => {
    expect(md('сначала запусти `make gen` и проверь', 'запусти', 'проверь')).toBe('запусти `make gen` и проверь');
    expect(md('шаги:\n```\ngo test ./...\nmake lint\n```\nпосле всего', 'шаги', 'после')).toBe('шаги:\n```\ngo test ./...\nmake lint\n```\nпосле');
    expect(md('шаги:\n```sh\ngo test ./...\nmake lint\n```', 'test', 'make')).toBe('```\ntest ./...\nmake\n```');
    expect(md('код `a.b.c` тут', 'b', 'c')).toBe('`b.c`');
  });
  it('list items keep their markers and line breaks', () => {
    expect(md('План:\n- первое\n- второе\n- третье', '- первое', 'второе')).toBe('- первое\n- второе');
  });
  it('a selection from the start of a list line keeps its marker; from mid-line it adds none', () => {
    expect(md('План:\n- собрать **сборку**\n- обновить', 'собрать', 'обновить')).toBe('- собрать **сборку**\n- обновить');
    expect(md('План:\n- **сборку** собрать\n- обновить', 'сборку', 'собрать')).toBe('- **сборку** собрать');
    expect(md('План:\n1. первое\n2. второе', 'первое', 'второе')).toBe('1. первое\n2. второе');
    expect(md('План:\n- собрать сборку\n- обновить', 'сборку', 'обновить')).toBe('сборку\n- обновить');
    expect(md('План:\n1. первое дело\n2. второе', 'дело', 'второе')).toBe('дело\n2. второе');
    expect(md('- первое', 'первое', 'первое')).toBe('- первое');
  });
  it('a whole mention is @<id>, a cut one only its selected characters', () => {
    expect(md(`@${ANNA} глянь отчёт`, '@Анна', 'глянь')).toBe(`@${ANNA} глянь`);
    expect(md(`@${ANNA} глянь отчёт`, 'нна', 'глянь')).toBe('нна глянь');
  });
  it('multi-line with a quote', () => {
    expect(md('вопрос:\n> как **быть**?\nответ: так', 'вопрос', 'ответ')).toBe('вопрос:\n> как **быть**?\nответ');
  });
  it('the whole text selected gives the source as written', () => {
    const src = 'до **пятницы**\\*';
    expect(md(src, 'до', '*')).toBe(src);
  });
  it('nothing visible selected, or a range leaving the text: null', () => {
    const root = render('текст');
    const r = document.createRange();
    r.setStart(root, 0);
    expect(rangeToMarkdown(root, r)).toBeNull();
    const out = document.createElement('p');
    out.textContent = 'снаружи';
    document.body.appendChild(out);
    r.setEnd(out.firstChild as Text, 3);
    expect(rangeToMarkdown(root, r)).toBeNull();
  });
});

describe('sameRange', () => {
  it('tells a changed selection', () => {
    const root = render('один два три');
    const a = select(root, 'один', 'два');
    expect(sameRange(a, a.cloneRange())).toBe(true);
    expect(sameRange(a, select(root, 'два', 'два'))).toBe(false);
  });
});
