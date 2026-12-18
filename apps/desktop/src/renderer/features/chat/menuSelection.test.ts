// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMenuText, MD_ROOT, MENU_TEXT, menuFragment, notePress } from './menuSelection';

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

/** A right click (it opens the menu itself) or a left press (a drag, a click, the «…» button). */
const press = (secondary = false): void => notePress({ button: secondary ? 2 : 0, ctrlKey: false });

describe('menuFragment', () => {
  let a: HTMLElement;
  let b: HTMLElement;
  beforeEach(() => {
    ({ a, b } = feed());
    window.getSelection()?.removeAllRanges();
    press(); // no selection: clears what an earlier test left
  });
  afterEach(() => vi.restoreAllMocks());
  const md = (): Element => a.querySelector(`[${MD_ROOT}]`) as Element;

  it('a right click on a selection inside the text: its markdown', () => {
    const strong = md().querySelector('strong') as Element;
    selectText(textOf(md()), 6, textOf(strong), 7);
    press(true);
    expect(menuFragment(a, SRC)).toBe('отчёт до **пятницы**');
  });
  it('no selection: the whole message', () => {
    press(true);
    expect(menuFragment(a, SRC)).toBe('');
  });
  it('a word the right click selected itself (macOS): the whole message, and the word is dropped', () => {
    press(true);
    selectText(textOf(md()), 6, textOf(md()), 11);
    expect(menuFragment(a, SRC)).toBe('');
    expect(window.getSelection()?.isCollapsed ?? true).toBe(true);
  });
  it('a selection the right click changed: the whole message', () => {
    selectText(textOf(md()), 0, textOf(md()), 5);
    press(true);
    selectText(textOf(md()), 6, textOf(md()), 11);
    expect(menuFragment(a, SRC)).toBe('');
  });
  it('a menu from the «…» button or the keyboard after a drag: the selection counts', () => {
    press();
    selectText(textOf(md()), 6, textOf(md()), 11);
    expect(menuFragment(a, SRC)).toBe('отчёт');
  });
  it('a stale right click (no menu then) does not drop a later selection', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    press(true);
    now.mockReturnValue(5000);
    selectText(textOf(md()), 6, textOf(md()), 11);
    expect(menuFragment(a, SRC)).toBe('отчёт');
  });
  it('a selection across two messages: the whole message of the menu', () => {
    selectText(textOf(md()), 6, textOf(b.firstElementChild as Element), 6);
    press(true);
    expect(menuFragment(a, SRC)).toBe('');
  });
  it('the whole text selected: the whole message', () => {
    selectText(md(), 0, md(), md().childNodes.length);
    press(true);
    expect(menuFragment(a, SRC)).toBe('');
  });
  it('a triple click (ends at the next message, offset 0): the text to its end, no time, no card', () => {
    selectText(textOf(md()), 6, textOf(b.firstElementChild as Element), 0);
    press(true);
    expect(menuFragment(a, SRC)).toBe('отчёт до **пятницы** вечером');
  });
  it('partly outside the text (the author line): clipped to the text', () => {
    const author = a.querySelector('.author') as Element;
    const strong = md().querySelector('strong') as Element;
    selectText(textOf(author), 2, textOf(strong), 3);
    press(true);
    expect(menuFragment(a, SRC)).toBe('Сдать отчёт до **пят**');
  });
  it('only outside the text (a link card): its plain text', () => {
    const card = a.querySelector('.card') as Element;
    selectText(textOf(card), 0, textOf(card), 6);
    press(true);
    expect(menuFragment(a, SRC)).toBe('Превью');
  });
});

describe('clearMenuText', () => {
  it('drops a selection inside the menu card and leaves any other one', () => {
    document.body.innerHTML = `<p id="page">Текст страницы</p><div ${MENU_TEXT}=""><b id="menu">Текст карточки</b></div>`;
    const menu = textOf(document.getElementById('menu') as Element);
    selectText(menu, 0, menu, 5);
    clearMenuText();
    expect(String(window.getSelection())).toBe('');
    const page = textOf(document.getElementById('page') as Element);
    selectText(page, 0, page, 5);
    clearMenuText();
    expect(String(window.getSelection())).toBe('Текст');
  });
});
