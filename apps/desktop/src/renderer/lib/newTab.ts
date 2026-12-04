import { useMemo, type MouseEvent as ReactMouseEvent } from 'react';
import { boardsPath } from './boards/address';

/**
 * Open-in-a-new-browser-tab gestures (web build only; CBF-249). The address scheme of
 * lib/boards/address.ts gives a task `/t/<KEY-N>` and a board `/b/<id>`; a real `<a href>` gets the
 * browser's middle-click / Ctrl/⌘-click for free, and an element that cannot be an anchor (nested
 * buttons: a card, a list row, a sidebar row) uses `auxOpenProps`. The desktop app keeps its own
 * behaviour (in-app task tabs), so everything here is a no-op there.
 */
export const WEB_BUILD = import.meta.env.VITE_PLATFORM === 'web';

type ClickLike = Pick<MouseEvent, 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>;

/** A plain primary click: the in-app navigation (and `preventDefault` of an anchor) is for this one only. */
export function isPlainClick(e: ClickLike): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

/** On the web a modified click on an anchor is the browser's («open in new tab»): the handler must return without `preventDefault`. */
export function leaveToBrowser(e: ClickLike): boolean {
  return WEB_BUILD && !isPlainClick(e);
}

export const taskPath = (key: string): string => boardsPath({ active: true, boardId: undefined, taskKey: key });
export const boardPath = (id: string): string => boardsPath({ active: true, boardId: id, taskKey: undefined });

/** `window.open` of an app path in a new tab, without `opener`. */
export function openInBrowserTab(path: string): void {
  if (typeof window !== 'undefined') window.open(path, '_blank', 'noopener');
}

type AuxProps = { onAuxClick: (e: ReactMouseEvent) => void; onMouseDown: (e: ReactMouseEvent) => void };

/**
 * Props for a non-anchor element that stands for `path`: middle-click opens it in a new browser tab
 * (`auxclick`, button 1); the mousedown default (autoscroll on Windows) is suppressed. Undefined off
 * the web or without a path, so it spreads to nothing.
 */
export function auxOpenProps(path: string | undefined): AuxProps | undefined {
  if (!WEB_BUILD || !path) return undefined;
  return {
    onAuxClick: (e) => {
      if (e.button !== 1) return;
      e.preventDefault();
      openInBrowserTab(path);
    },
    onMouseDown: (e) => {
      if (e.button === 1) e.preventDefault();
    },
  };
}

/** `auxOpenProps` of a task's `/t/<KEY-N>`, stable while the key is: for the memo rows and cards. */
export function useTaskAux(key: string | undefined): AuxProps | undefined {
  return useMemo(() => auxOpenProps(key ? taskPath(key) : undefined), [key]);
}
