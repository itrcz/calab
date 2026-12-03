// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { useKeepScroll } from './keepScroll';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function List({ id }: { id: string }): ReactNode {
  const { attach } = useKeepScroll<HTMLDivElement>(id);
  return <div ref={attach} data-testid={id} />;
}

// The room column: the list changes with the mode, the column itself stays mounted.
function Column({ ws, mode }: { ws: string; mode: 'rooms' | 'boards' }): ReactNode {
  return mode === 'rooms' ? <List key="r" id={`rooms:${ws}`} /> : <List key="b" id={`boards:${ws}`} />;
}

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

function render(ws: string, mode: 'rooms' | 'boards'): void {
  if (!root) {
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  }
  act(() => root?.render(<Column ws={ws} mode={mode} />));
}

function find(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`no ${id}`);
  return el;
}

describe('useKeepScroll (CBF-237)', () => {
  it('restores the offset after the list is unmounted and mounted again', () => {
    render('w1', 'rooms');
    const el = find('rooms:w1');
    el.scrollTop = 420;
    el.dispatchEvent(new Event('scroll'));
    render('w1', 'boards');
    expect(document.querySelector('[data-testid="rooms:w1"]')).toBeNull();
    render('w1', 'rooms');
    const back = find('rooms:w1');
    expect(back).not.toBe(el);
    expect(back.scrollTop).toBe(420);
  });

  it('does not carry an offset to another key on the same node', () => {
    render('w3', 'rooms');
    const el = find('rooms:w3');
    el.scrollTop = 300;
    el.dispatchEvent(new Event('scroll'));
    render('w4', 'rooms');
    expect(find('rooms:w4')).toBe(el);
    expect(el.scrollTop).toBe(0);
    render('w3', 'rooms');
    expect(el.scrollTop).toBe(300);
  });

  it('keeps offsets per key', () => {
    render('w2', 'rooms');
    expect(find('rooms:w2').scrollTop).toBe(0);
  });
});
