// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { MD_ROOT, menuFragment, notePress } from './menuSelection';

/** Two bubbles: an author line, the rendered text (`**пятницы**` → <strong>) and a link card. */
function feed(): { a: HTMLElement; b: HTMLElement } {
  document.body.innerHTML = `
    <div data-testid="message-bubble" id="a">
      <div class="author">Анна</div>
      <div ${MD_ROOT}="">Сдать отчёт до <strong>пятницы</strong> вечером<span aria-hidden="true">14:30</span></div>
      <div class="card">Превью ссылки</div>
    </div>
    <div data-testid="message-bubble" id="b"><div ${MD_ROOT}="">Второе сообщение</div></div>`;
  return { a: document.getElementById('a') as HTMLElement, b: document.getElementById('b') as HTMLElement };
}

const SRC = 'Сдать отчёт до **пятницы** вечером';

function selectText(startNode: Node, start: number, endNode: Node, end: number): void {
  const r = document.createRange();
  r.setStart(startNode, start);
  r.setEnd(endNode, end);
  const sel = window.getSelection() as Selection;
  sel.removeAllRanges();
  sel.addRange(r);
}

const textOf = (el: Element, i = 0): Text => el.childNodes[i] as Text;

describe('menuFragment', () => {
  let a: HTMLElement;
  let b: HTMLElement;
  beforeEach(() => {
    ({ a, b } = feed());
    window.getSelection()?.removeAllRanges();
    notePress(); // no selection: clears what an earlier test left
  });
  const md = (): Element => a.querySelector(`[${MD_ROOT}]`) as Element;

  it('a selection inside the text, kept since the press: its markdown', () => {
    const strong = md().querySelector('strong') as Element;
    selectText(textOf(md()), 6, textOf(strong), 7);
    notePress();
    expect(menuFragment(a, SRC)).toBe('отчёт до **пятницы**');
  });
  it('no selection: the whole message', () => {
    notePress();
    expect(menuFragment(a, SRC)).toBe('');
  });
  it('a selection the browser made at the click (none at the press): the whole message', () => {
    notePress();
    selectText(textOf(md()), 6, textOf(md()), 11);
    expect(menuFragment(a, SRC)).toBe('');
  });
  it('a selection changed since the press: the whole message', () => {
    selectText(textOf(md()), 0, textOf(md()), 5);
    notePress();
    selectText(textOf(md()), 6, textOf(md()), 11);
    expect(menuFragment(a, SRC)).toBe('');
  });
  it('a selection across two messages: the whole message of the menu', () => {
    selectText(textOf(md()), 6, textOf(b.firstElementChild as Element), 6);
    notePress();
    expect(menuFragment(a, SRC)).toBe('');
  });
  it('the whole text selected: the whole message', () => {
    selectText(md(), 0, md(), md().childNodes.length);
    notePress();
    expect(menuFragment(a, SRC)).toBe('');
  });
  it('partly outside the text (the author line, a link card): the selected plain text', () => {
    const author = a.querySelector('.author') as Element;
    const strong = md().querySelector('strong') as Element;
    selectText(textOf(author), 2, textOf(strong), 3);
    notePress();
    expect(menuFragment(a, SRC).replace(/\s+/g, ' ')).toBe('на Сдать отчёт до пят');
  });
  it('the press is used once', () => {
    selectText(textOf(md()), 6, textOf(md()), 11);
    notePress();
    expect(menuFragment(a, SRC)).toBe('отчёт');
    expect(menuFragment(a, SRC)).toBe('');
  });
});
