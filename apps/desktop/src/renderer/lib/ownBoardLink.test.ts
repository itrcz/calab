import { describe, expect, it } from 'vitest';
import { keepsCardWithoutPreview, ownBoardLink } from './ownBoardLink';

describe('keepsCardWithoutPreview (task comments show no OpenGraph card, CBF-238)', () => {
  it('drops web links with a look-alike path or no path', () => {
    expect(keepsCardWithoutPreview(false, 'https://example.com/t/a/b')).toBe(false);
    expect(keepsCardWithoutPreview(false, 'not a url')).toBe(false);
  });
  it('drops the card of a web link', () => {
    expect(keepsCardWithoutPreview(false, 'https://example.com/post')).toBe(false);
  });
  it('keeps the task and board card and the in-app wiki / canvas / Disk cards', () => {
    expect(keepsCardWithoutPreview(false, 'https://app.calab.io/t/FNG-12')).toBe(true);
    expect(keepsCardWithoutPreview(false, 'https://calab.test/b/0190-abc')).toBe(true);
    expect(keepsCardWithoutPreview(true, 'https://app.calab.io/w/page')).toBe(true);
  });
});

describe('ownBoardLink (a /t/ or /b/ link the viewer cannot open: «Задача недоступна»)', () => {
  const server = 'https://app.calab.io';
  it('recognizes this server\'s task and board links', () => {
    expect(ownBoardLink('https://app.calab.io/t/FNG-12', server, '')).toBe('task');
    expect(ownBoardLink('https://app.calab.io/b/0190-abc', server, '')).toBe('board');
    expect(ownBoardLink('http://localhost:5173/t/FNG-1', '', 'http://localhost:5173')).toBe('task');
  });
  it('ignores other hosts, paths and garbage', () => {
    expect(ownBoardLink('https://evil.example/t/FNG-12', server, '')).toBeNull();
    expect(ownBoardLink('https://app.calab.io/t/FNG-12/x', server, '')).toBeNull();
    expect(ownBoardLink('https://app.calab.io/w/abc', server, '')).toBeNull();
    expect(ownBoardLink('not a url', server, '')).toBeNull();
  });
});
