// @vitest-environment jsdom
import * as Tooltip from '@radix-ui/react-tooltip';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Tip } from './ui';

/**
 * A lazy Tip remounts its child on the first focus. A tap focuses the button between pointerup and
 * click (Chromium): a remount there loses the click — «Отправить» on the phone did nothing.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
};

afterEach(() => {
  document.body.innerHTML = '';
});

const pointer = (type: string, pointerType: string): Event => Object.assign(new Event(type, { bubbles: true }), { pointerType });

it('a tap keeps the element it started on; a key focus still wakes the tooltip', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const onClick = vi.fn();
  const root = createRoot(host);
  act(() =>
    root.render(
      <Tooltip.Provider>
        <Tip label="hint">
          <button type="button" onClick={onClick}>
            go
          </button>
        </Tip>
      </Tooltip.Provider>,
    ),
  );
  const button = (): HTMLButtonElement => host.querySelector('button') as HTMLButtonElement;
  const tapped = button();
  act(() => {
    tapped.dispatchEvent(pointer('pointerdown', 'touch'));
    tapped.dispatchEvent(pointer('pointerup', 'touch'));
    tapped.focus();
  });
  expect(button()).toBe(tapped);
  act(() => tapped.click());
  expect(onClick).toHaveBeenCalledTimes(1);

  act(() => {
    tapped.blur();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    tapped.focus();
  });
  expect(document.querySelector('[role=tooltip]')?.textContent).toBe('hint');
  act(() => root.unmount());
});
