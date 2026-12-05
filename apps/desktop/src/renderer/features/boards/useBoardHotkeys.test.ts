// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

// The module's import chain reaches the platform layer.
vi.mock('../../platform', () => ({ platform: { kind: 'web', apiBase: '', apiFetch: vi.fn() }, isWeb: true }));

import { domLayerOpen, hoverTaskId } from './useBoardHotkeys';

function el(html: string): HTMLElement {
  const d = document.createElement('div');
  d.innerHTML = html;
  return d;
}

describe('the board keys under an open layer (CBF-252)', () => {
  it('an open tooltip is not a layer: a .tip under its popper wrapper leaves the keys to the board', () => {
    // The «время в статусе» tip: its content (ui.tsx) is the wrapper's direct child.
    expect(domLayerOpen(el('<div><div data-radix-popper-content-wrapper=""><div class="tip mat-popover anim-in">В статусе · 19 ч</div></div></div>'))).toBe(false);
  });

  it('a menu / popover blocks as before: its popper wrapper has no .tip', () => {
    expect(domLayerOpen(el('<div><div data-radix-popper-content-wrapper=""><div class="mat-popover">Сменить статус</div></div></div>'))).toBe(true);
    // A .tip deeper than a direct child does not exempt the wrapper.
    expect(domLayerOpen(el('<div><div data-radix-popper-content-wrapper=""><div><div class="tip">x</div></div></div></div>'))).toBe(true);
  });

  it('a dialog or role=menu blocks, alone or alongside a tooltip', () => {
    expect(domLayerOpen(el('<div role="dialog"></div>'))).toBe(true);
    expect(domLayerOpen(el('<div role="menu"></div>'))).toBe(true);
    expect(domLayerOpen(el('<div><div data-radix-popper-content-wrapper=""><div class="tip">x</div></div><div role="menu"></div></div>'))).toBe(true);
    expect(domLayerOpen(el('<div></div>'))).toBe(false);
  });
});

describe('the task under the pointer (CBF-252)', () => {
  it('resolves the hovered list row (data-task)', () => {
    const row = el('<div data-task="t1"><span class="cell"><svg /></span></div>');
    expect(hoverTaskId(row.querySelector('svg'))).toBe('t1');
  });

  it('resolves a kanban card by the nearest data-task, or by the data-card wrapper alone', () => {
    const board = el('<div data-card="t2"><article data-task="t2"><button class="chip" /></article></div>');
    expect(hoverTaskId(board.querySelector('button'))).toBe('t2');
    expect(hoverTaskId(el('<div data-card="t3"><span class="ghost" /></div>').querySelector('span'))).toBe('t3');
  });

  it('is null over the rest of the page', () => {
    expect(hoverTaskId(el('<div><p>text</p></div>').querySelector('p'))).toBeNull();
    expect(hoverTaskId(null)).toBeNull();
    expect(hoverTaskId(undefined)).toBeNull();
  });
});
