// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../platform', () => ({ isWeb: true }));
import { focusField, focusFieldOnTap } from './mobile';

const phone = (on: boolean): void => {
  window.matchMedia = ((query: string) => ({ matches: on, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
};

describe('focusField', () => {
  let field: HTMLTextAreaElement;
  let focus: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    document.body.innerHTML = '<div id="pane"><footer><textarea></textarea></footer></div>';
    field = document.querySelector('textarea') as HTMLTextAreaElement;
    focus = vi.spyOn(field, 'focus');
  });
  afterEach(() => vi.restoreAllMocks());

  it('phone: a field pinned to the screen takes the focus without scrolling', () => {
    phone(true);
    focusField(field);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(field);
  });

  it('phone: the shell around it only clips (overflow: hidden), it does not scroll', () => {
    phone(true);
    (document.getElementById('pane') as HTMLElement).style.overflow = 'hidden';
    focusField(field);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(() => focusField(null)).not.toThrow();
  });

  it('phone: a field inside a scrolling panel is still brought into view', () => {
    phone(true);
    (document.getElementById('pane') as HTMLElement).style.overflowY = 'auto';
    focusField(field);
    expect(focus).toHaveBeenCalledWith();
  });

  it('desktop: a plain focus', () => {
    phone(false);
    focusField(field);
    expect(focus).toHaveBeenCalledWith();
  });
});

describe('focusFieldOnTap', () => {
  const tap = (value: string, pane = ''): { prevented: boolean; focused: boolean } => {
    document.body.innerHTML = `<div style="${pane}"><textarea></textarea></div>`;
    const el = document.querySelector('textarea') as HTMLTextAreaElement;
    el.value = value;
    const preventDefault = vi.fn();
    focusFieldOnTap({ button: 0, currentTarget: el, preventDefault });
    return { prevented: preventDefault.mock.calls.length > 0, focused: document.activeElement === el };
  };

  it('phone: takes over the tap on an empty pinned field only', () => {
    phone(true);
    expect(tap('')).toEqual({ prevented: true, focused: true });
    expect(tap('draft')).toEqual({ prevented: false, focused: false });
    expect(tap('', 'overflow-y: auto')).toEqual({ prevented: false, focused: false });
  });

  it('desktop: leaves the click alone', () => {
    phone(false);
    expect(tap('')).toEqual({ prevented: false, focused: false });
  });
});
