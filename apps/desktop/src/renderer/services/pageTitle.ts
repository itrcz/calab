import { formatPageTitle } from '../lib/pageTitle';

let unread = 0;
let context = '';

/** The only writer of `document.title`: the unread counter (badge.ts) and the page context share it. */
function apply(): void {
  if (typeof document === 'undefined') return;
  const next = formatPageTitle({ unread, context });
  if (document.title !== next) document.title = next;
}

export function setTitleUnread(n: number): void {
  if (n === unread) return;
  unread = n;
  apply();
}

export function setTitleContext(c: string): void {
  if (c === context) return;
  context = c;
  apply();
}
