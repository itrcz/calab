import { expect, it } from 'vitest';
import { formatPageTitle } from './pageTitle';

it('composes the unread prefix, the context and the app name', () => {
  expect(formatPageTitle({ unread: 0, context: '' })).toBe('Calab');
  expect(formatPageTitle({ unread: 3, context: '' })).toBe('(3) Calab');
  expect(formatPageTitle({ unread: 0, context: 'CBF-1 Fix it' })).toBe('CBF-1 Fix it · Calab');
  expect(formatPageTitle({ unread: 120, context: 'CBF-1 Fix it' })).toBe('(99+) CBF-1 Fix it · Calab');
});

it('collapses whitespace and truncates a long context', () => {
  expect(formatPageTitle({ unread: 0, context: 'CBF-1  a\nb ' })).toBe('CBF-1 a b · Calab');
  const t = formatPageTitle({ unread: 0, context: `CBF-1 ${'x'.repeat(200)}` });
  expect(t).toBe(`CBF-1 ${'x'.repeat(73)}… · Calab`);
});
